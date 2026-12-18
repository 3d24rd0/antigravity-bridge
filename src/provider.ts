// The pi provider: streamSimple(model, context, options) -> AssistantMessageEventStream.
//
// For each turn pi calls streamSimple. We:
//   1. extract the latest user message (agy keeps its own history, so we send
//      only the new prompt, not pi's full transcript)
//   2. resolve the pi model id to the exact agy model string
//   3. look up the stored agy conversation id + last streamed step for this
//      pi session (resume) or start fresh
//   4. spawn agy via runAgyTurn, mapping decoded AgyEvents to pi stream events
//   5. persist the conversation id + final step idx for the next turn
//
// Event mapping (close-on-switch: at most one content block open at a time,
// matching pi-claude-bridge's lifecycle):
//   agy text     -> pi text block  (text_start / text_delta / text_end)
//   agy thinking -> pi thinking block
//   agy tool     -> pi thinking block, labelled "[agy tool: <name>]"
// We do NOT emit toolCall blocks: agy runs its OWN closed tool loop, so there
// is no toolUse stopReason and no tool-result delivery path back to pi.

import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type JsonValue,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ThinkingLevel,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import fs from "node:fs";
import type { Api } from "@earendil-works/pi-ai";
import type { DriverActivity, TurnDriver, TurnHandle, TurnOutcome } from "./driver-types.js";
import { SubagentRoster } from "./subagent-roster.js";
import { clampOverflowUsage, toPiUsage } from "./stream-events.js";
import { mapAgyToolToNative } from "./native-tools.js";
import { ACP_MUTATING_TOOLS } from "./native-fileops.js";
import { isAcpCapableModel, parseModelEngine, toAgyEffort, type AgyModelEntry } from "./models.js";
import { SessionStore } from "./sessions.js";
import { loadConfig } from "./config.js";
import path from "node:path";
import { TurnDiffContext, createExecGitOps, formatInlineDiff, parseEditToolInput } from "./diff-render.js";
import { stageSyspromptAgent } from "./sysprompt-agent.js";
import { estimateTranscriptTokens } from "./acp/usage-estimate.js";
import { buildQuotaHeaders, getLastQuotaReport } from "./usage.js";
import {
	STRICT_SIGNATURE,
	detectQuotaNotice,
	detectStrictQuotaNotice,
	quotaErrorMessage,
	type QuotaNotice,
} from "./quota-notice.js";
import {
	authErrorMessage,
	detectAuthNotice,
	detectStrictAuthNotice,
	isAuthErrorMessage,
} from "./auth-state.js";
import { detectExecutorNotice, executorErrorMessage } from "./executor-notice.js";
import { quotaMemoArm, quotaMemoRemaining } from "./quota-memo.js";

const DEFAULT_TIMEOUT_MIN = 10;

/** Synthetic prompt for resuming into a fresh agy conversation right after pi
 *  compacts mid-tool-loop (the transcript ends in a toolResult or assistant
 *  message after the bound conversation was rotated). S1, upstream 1.13.0. */
export const COMPACTION_RESUME_PROMPT =
	"[The conversation was compacted into a summary and moved to a fresh Antigravity session. Continue the task from the compaction summary and any recent context above without repeating completed actions.]";

/** Warned once per process: config.agent set while the system prompt needs
 *  the staged carrier agent (issue #2 inline-block fallback). */
let warnedUserAgentConflict = false;

/** conversationId -> staged carrier agent name. Gate-closed turns look the
 *  name up here so a conversation's agent field never flips: a change would
 *  recycle the agy process mid-conversation (profile drift), and a respawn
 *  must reload THAT conversation's own staged instructions. Content-addressed
 *  staging (one dir per body) keeps sibling conversations from overwriting
 *  each other's files. */
const stagedAgentByConversation = new Map<string, string>();

/** conversationId -> pending retry after a byte-budget-skipped digest (S4).
 *  "rotation": the forced compaction-rotation handoff (summary + kept
 *  post-cut turns, own turns included) is still undelivered, so the next
 *  bound turn runs the digest in rotation shape again. "fresh": a skipped
 *  NON-rotation fresh handoff (model switch, engine switch, recreation
 *  recovery, first-ever binding) is still undelivered, so the next turn runs
 *  the digest in fresh shape again (own turns included — the conversation has
 *  seen none of them). "hold": a parked skip bound a conversation whose
 *  continuation settles the SAME pending delta; that continuation settle must
 *  not consume it either. The settled record itself keeps the previous
 *  watermark/boundary; this only bridges in-process state that the session
 *  record cannot express. A marker is cleared as soon as the handoff it
 *  describes actually SHIPS — on the park path AND the clean-OK settle
 *  (round-2 R2-S1) — and a gate-closed settle with the digest disabled by
 *  configuration deliberately drops it (round-2 R2-S2). */
const digestSkipPending = new Map<string, "rotation" | "hold" | "fresh">();

/** Zero-usage helper. agy doesn't expose token counts; pi's cost math gets
 *  zeros (we're not billing through this provider). */
function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

import {
	extractUserPrompt,
	extractImages,
	lastMessageParts,
	extractTrailingUserRun,
	isBacklogUserShape,
	BRANCH_SUMMARY_PREFIX,
	BASH_RUN_PREFIX,
	buildFullPrompt,
	buildContextDigest,
	buildContextDigestResult,
	blocksToText,
	boundaryFingerprint,
	compactionFingerprint,
	digestMaxCharsForEngine,
	findLastCompactionIdx,
	ACP_DIGEST_MAX_CHARS,
	DIGEST_MAX_CHARS,
	DIGEST_TRUNCATION_FLOOR_CHARS,
	STREAM_JSON_PROMPT_CAP,
	STREAM_JSON_PROMPT_MARGIN,
	DIGEST_PREAMBLE,
	SYSTEM_PROMPT_PREAMBLE,
	SYSTEM_PROMPT_END,
	TOOL_PRIORITY_NOTE,
	type DigestOptions,
	type DigestResult,
} from "./prompt-digest.js";

export {
	extractUserPrompt,
	extractImages,
	lastMessageParts,
	extractTrailingUserRun,
	isBacklogUserShape,
	BRANCH_SUMMARY_PREFIX,
	BASH_RUN_PREFIX,
	buildFullPrompt,
	buildContextDigest,
	buildContextDigestResult,
	blocksToText,
	boundaryFingerprint,
	compactionFingerprint,
	digestMaxCharsForEngine,
	findLastCompactionIdx,
	ACP_DIGEST_MAX_CHARS,
	DIGEST_MAX_CHARS,
	DIGEST_TRUNCATION_FLOOR_CHARS,
	STREAM_JSON_PROMPT_CAP,
	STREAM_JSON_PROMPT_MARGIN,
	DIGEST_PREAMBLE,
	SYSTEM_PROMPT_PREAMBLE,
	SYSTEM_PROMPT_END,
	TOOL_PRIORITY_NOTE,
	type DigestOptions,
	type DigestResult,
};

/** Build a fresh AssistantMessage shell for this turn. Mutated as blocks
 *  stream; passed as `partial` with every event. */
function newAssistant(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Session key: prefer pi's sessionId (stable per conversation), fall back to
 *  cwd so a single pi process still resumes correctly when sessionId is absent. */
export function sessionKey(
	options: SimpleStreamOptions | undefined,
	cwd: string,
	engine: "stream-json" | "acp",
): string {
	const sid = (options as { sessionId?: string } | undefined)?.sessionId;
	const base = sid && sid.length > 0 ? `sid:${sid}` : `cwd:${cwd}`;
	// Engine-scoped keys (plan 9.4): one ACP turn must never touch the stream
	// binding and vice versa. Un-suffixed keys = stream-json, byte-compatible with
	// every store that predates the ACP engine.
	return base + (engine === "acp" ? "@acp" : "");
}

/** Rotate the bound agy conversation after pi compacts the session (S1,
 *  upstream 1.13.0). Deleting the binding forces the next turn onto a fresh
 *  agy conversation so server-side context is freed alongside pi's
 *  transcript, and recording the key in `pendingCompactionHandoff` guarantees
 *  a one-shot compaction handoff even when config.digest is disabled. The
 *  latch arms from the provider's turn-start shrink-gated rotation detection
 *  (a post-compaction messageCount that is not a real shrink never rotates):
 *  the extension-level session_compact hook upstream adds stays out of this
 *  fork by decision; this helper is the shared rotation primitive.
 *  Returns the rotated conversation id, or null when the session had no
 *  binding. */
export function rotateSessionOnCompaction(
	store: SessionStore,
	key: string,
	pendingCompactionHandoff?: Set<string>,
): string | null {
	const existing = store.get(key);
	if (!existing) return null;
	store.delete(key);
	stagedAgentByConversation.delete(existing.conversationId);
	pendingCompactionHandoff?.add(key);
	return existing.conversationId;
}

/** Track which content block is currently open so we close-on-switch.
 *  At most one of textIdx / thinkingIdx is non-null at a time. */
export interface BlockState {
	partial: AssistantMessage;
	textIdx: number | null;
	thinkingIdx: number | null;
	started: boolean;
}

export interface NativeDisplayEvent {
	name: string;
	mcpServer?: string;
	status: "started" | "completed" | "failed";
	/** Bridge callId from the tool args (poll calls carry one); lets the
	 *  extension resolve the polled pi tool via the escalation registry. */
	callId?: string;
	path?: string;
	/** Search target of a search-class native call (grep pattern, web
	 *  query); read and command calls leave it undefined. */
	query?: string;
	command?: string;
	output?: string;
	diff?: string;
}

export interface StreamSimpleDeps {
	entries: AgyModelEntry[];
	store: SessionStore;
	/** Stream-json driver (the tested default engine). Turns run on the
	 *  driver and bridge calls park as toolUse round-trips. Required with
	 *  roundTrips. */
	driver?: TurnDriver;
	/** Official-server ACP engine (the default engine). Selected via
	 *  config.engine = "acp"; when absent the config switch falls back to
	 *  the stream driver. */
	acpDriver?: TurnDriver;
	roundTrips?: ToolRoundTrips;
	/** Replay store for the display-only antigravity wrapper tool. Required
	 *  for native re-exec and wrapper cards; without it tool steps render as
	 *  thinking labels only. */
	replay?: WrapperReplay;
	/** Whether a pi tool is active in the session; native re-exec toolCalls
	 *  are only emitted for active builtins (else the wrapper). */
	nativeActive?: (name: string) => boolean;
	/** Engine latched at extension load. When omitted, the per-call config
	 *  read decides (tests); production wiring always passes it so a
	 *  mid-session config flip cannot move one side of a parked turn. */
	engine?: "stream-json" | "acp";
	/** Output-only ACP tool events; persisted as TUI entries, never sent to
	 *  Antigravity or dispatched through Pi's executable tools. */
	onNativeEvent?: (event: NativeDisplayEvent) => void;
	/** Subagent roster (both engines); folded from every activity. */
	roster?: SubagentRoster;
	/** Session keys whose bound agy conversation was rotated after a pi
	 *  compaction, awaiting a one-shot compaction handoff into a fresh agy
	 *  conversation (S1, upstream 1.13.0). */
	pendingCompactionHandoff?: Set<string>;
	/** Daily file log sink (src/daily-log.ts). Records pre-dispatch turn
	 *  errors that never create a driver turn (and so never reach onTurnEnd). */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

// --- G9: no-patch pi-tool round-trips -----------------------------------------
import {
	ToolRoundTrips,
	WrapperReplay,
	EscalationRegistry,
	collectToolResults,
	buildLateResultPrompt,
	extractResultImages,
	formatEscalatedAck,
	formatPollAnswer,
	defaultEscalateAfterMs,
	BRIDGE_TIMEOUT_MS,
	MAX_PARK_TOMBSTONES,
	POLL_TOOL_NAME,
	ESCALATE_AFTER_MS,
	DELEGATION_ESCALATE_MS,
	ESCALATED_TIMEOUT_MS,
	APPROVAL_PARK_MS,
	MAX_TOOL_OUTPUT_CHARS,
	clampToolOutput,
	type BridgeContentBlock,
	type BridgeCallResultShape,
	type BridgeEscalation,
	type PollView,
	type LateToolResult,
	type ToolRoundTripsOptions,
	type PendingRoundTrip,
} from "./tool-roundtrips.js";

export {
	ToolRoundTrips,
	WrapperReplay,
	EscalationRegistry,
	collectToolResults,
	buildLateResultPrompt,
	extractResultImages,
	formatEscalatedAck,
	formatPollAnswer,
	defaultEscalateAfterMs,
	BRIDGE_TIMEOUT_MS,
	MAX_PARK_TOMBSTONES,
	POLL_TOOL_NAME,
	ESCALATE_AFTER_MS,
	DELEGATION_ESCALATE_MS,
	ESCALATED_TIMEOUT_MS,
	APPROVAL_PARK_MS,
	MAX_TOOL_OUTPUT_CHARS,
	clampToolOutput,
	type BridgeContentBlock,
	type BridgeCallResultShape,
	type BridgeEscalation,
	type PollView,
	type LateToolResult,
	type ToolRoundTripsOptions,
	type PendingRoundTrip,
};

// --- stream-json engine -------------------------------------------------------

export interface DriverDeps {
	driver: TurnDriver;
	roundTrips: ToolRoundTrips;
	replay?: WrapperReplay;
	nativeActive?: (name: string) => boolean;
	onNativeEvent?: (event: NativeDisplayEvent) => void;
	/** Subagent roster fold target (both engines; best-effort telemetry). */
	roster?: SubagentRoster;
	/** Session keys rotated after a pi compaction awaiting the one-shot
	 *  handoff (see StreamSimpleDeps.pendingCompactionHandoff). */
	pendingCompactionHandoff?: Set<string>;
	/** Active engine (config), for engine-scoped session keys. */
	engine: "stream-json" | "acp";
	/** Daily file log sink for pre-dispatch errors (see StreamSimpleDeps). */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

/** Map one DriverActivity onto the open pi stream. Returns "parked" when the
 *  activity ended the pi call with a toolUse round-trip. */
export interface ActivityFeatures {
	replay?: WrapperReplay;
	nativeActive?: (name: string) => boolean;
	roundTrips?: ToolRoundTrips;
	engine?: "stream-json" | "acp";
	onNativeEvent?: (event: NativeDisplayEvent) => void;
	roster?: SubagentRoster;
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
	/** Model context window used for usage sanity checks (0/undefined = no
	 *  check). Pi derives context occupancy, auto-compaction and
	 *  "Compacted from N tokens" from usage.totalTokens. */
	contextWindow?: number;
	/** Estimated input tokens of the whole pi transcript reaching this turn. */
	contextInputTokens?: number;
}

/** Process-wide counter: round-trip ids must never repeat across turns in
 *  one session transcript. */
let RT_SEQ = 0;
function nextRtId(kind: "nat" | "wrap"): string {
	return `${kind}-${++RT_SEQ}`;
}

/** Emit a complete toolCall block and end the pi call with toolUse.
 *  pi 0.86 restricts ToolCall.arguments to JSON-compatible values. */
function emitToolUse(
	stream: AssistantMessageEventStream,
	blocks: BlockState,
	id: string,
	name: string,
	args: Record<string, JsonValue>,
): void {
	const partial = blocks.partial;
	closeThinking(stream, blocks);
	closeText(stream, blocks);
	const toolCall = { type: "toolCall" as const, id, name, arguments: args };
	partial.content.push(toolCall);
	const contentIndex = partial.content.length - 1;
	stream.push({ type: "toolcall_start", contentIndex, partial });
	stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
	partial.stopReason = "toolUse";
	stream.push({ type: "done", reason: "toolUse", message: partial });
	stream.end();
}

/** ACP tool names that carry a file-path arg and land the file on disk.
 *  Shared with the compaction fileOps classification (native-fileops.ts),
 *  so the diff gate and the <modified-files> list agree on what an edit is. */
const ACP_EDIT_TOOLS = ACP_MUTATING_TOOLS;

/** agy ACP tools that read a file's content; the only native calls whose
 *  path belongs in the compaction read list (#32). */
const ACP_READ_TOOLS = new Set(["read_file", "view_file"]);

export function consumeActivity(
	stream: AssistantMessageEventStream,
	blocks: BlockState,
	activity: DriverActivity,
	diffCtx: TurnDiffContext,
	cwd: string,
	feats: ActivityFeatures,
): "parked" | "continue" {
	const partial = blocks.partial;
	// Subagent roster folds BEFORE any rendering branch: pure in-memory
	// telemetry over the same activities both engines emit, and it must see
	// spawn/message/manage steps regardless of how they render.
	feats.roster?.fold(activity);
	switch (activity.type) {
		case "text":
			appendText(stream, blocks, activity.delta);
			return "continue";
		case "thought":
			// Stream-json: token count only (no body). ACP: thought TEXT deltas —
			// rendered through the same thinking block pipeline (9.2).
			if (typeof activity.delta === "string" && activity.delta.length > 0) {
				appendThinking(stream, blocks, activity.delta);
			}
			return "continue";
		case "usage": {
			// Apply onto a CLONE first: a rejected candidate must leave the last
			// valid step usage untouched. agy mixes per-step usage (step_update)
			// with cumulative multi-turn/multi-step billing totals; a total over
			// the model window while the transcript is nowhere near it is billing
			// metadata, and writing it into pi made context occupancy read 3570%
			// and triggered false overflow compaction.
			const candidate = { ...partial.usage, cost: { ...partial.usage.cost } };
			toPiUsage(activity.usage, candidate);
			const contextWindow = feats.contextWindow ?? 0;
			if (
				contextWindow > 0 &&
				candidate.totalTokens > contextWindow &&
				(feats.contextInputTokens ?? 0) < contextWindow
			) {
				feats.log?.(
					"usage-clamped",
					{
						reportedTotal: candidate.totalTokens,
						contextWindow,
						keptTotal: partial.usage.totalTokens,
					},
					"debug",
				);
				return "continue";
			}
			Object.assign(partial.usage, candidate);
			return "continue";
		}
		case "tool_start":
			// Transient status while Antigravity executes; no Pi tool call or
			// model-facing result is produced. Persist a card only on completion.
			if (feats.engine === "acp" && feats.onNativeEvent) {
				try {
					feats.onNativeEvent({ name: activity.name, mcpServer: activity.mcpServer, status: "started", callId: callIdArg(activity.args) });
				} catch { /* UI failure must not fail the generation. */ }
			}
			return "continue";
/** Bridge callId arg of an MCP tool call (bridge_poll_result requires it). */
function callIdArg(args: Record<string, unknown>): string | undefined {
	const v = args.callId;
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** File-path argument of an ACP tool call (observed: `file_path` on edits,
 *  `AbsolutePath` on view_file). Returns undefined when no path-like arg
 *  exists. */
function acpFileArg(args: Record<string, unknown>): string | undefined {
	for (const [k, v] of Object.entries(args)) {
		if (typeof v === "string" && v.trim() && /file|path/i.test(k)) return v;
	}
	return undefined;
}

/** Search-target argument of an ACP search call (observed: grep_search's
 *  `pattern`, search-family `query`). Returns undefined for other calls. */
function acpQueryArg(args: Record<string, unknown>): string | undefined {
	for (const [k, v] of Object.entries(args)) {
		if (typeof v === "string" && v.trim() && /query|pattern/i.test(k)) return v;
	}
	return undefined;
}

		case "tool_done": {
			// Gate C (ACP): the server already executed the tool; nothing parks.
			// Edit display has TWO paths on ACP:
			//   a) native diff in tool_call content[] (future builds / the
			//      permission-request flow carries it; phase-2 probe shape);
			//   b) RC01 with the auto policy sends NO content: the file simply
			//      lands on disk. Read it and diff against git HEAD - the same
			//      output the stream-json engine produces, one readFileSync.
			if (feats.engine === "acp") {
				const d = activity.diff;
				const editFile = ACP_EDIT_TOOLS.has(activity.name) ? acpFileArg(activity.args) : undefined;
				const file = d?.path ?? (editFile ? (path.isAbsolute(editFile) ? editFile : path.resolve(cwd, editFile)) : undefined);
				let diffText = d ? formatInlineDiff(d.oldText ?? "", d.newText) : undefined;
				if (!d && file) {
					let disk = "";
					try {
						disk = fs.readFileSync(file, "utf8");
					} catch {
						/* deleted or unreadable: diffEdit degrades to a summary */
					}
					diffText = diffCtx.diffEdit(file, disk).text;
				}
				const command = ["CommandLine", "command_line", "command"].map((k) => activity.args[k]).find((v): v is string => typeof v === "string" && v.length > 0);
				// Read/search calls carry no diff; capture their target so the
				// entry keeps the path/query and the compaction fileOps (#32)
				// can list what agy read. Allowlist beats arg shape: a rename
				// degrades to no capture, while shape-matching would list
				// directories and command working dirs as read files.
				const query = !d && !editFile && !command ? acpQueryArg(activity.args) : undefined;
				const readArg = !d && !editFile && !command && !query && ACP_READ_TOOLS.has(activity.name) ? acpFileArg(activity.args) : undefined;
				const readPath = readArg ? (path.isAbsolute(readArg) ? readArg : path.resolve(cwd, readArg)) : undefined;
				let displayed = false;
				try {
					if (feats.onNativeEvent) {
						feats.onNativeEvent({ name: activity.name, mcpServer: activity.mcpServer, status: "completed", path: file ?? readPath, query, command, output: activity.output, diff: diffText, callId: callIdArg(activity.args) });
						displayed = true;
					}
				} catch { /* A stale renderer must never fail the model turn. */ }
				if (displayed) return "continue";
				if (file) {
					appendThinking(stream, blocks, `[agy edit: ${path.basename(file)}]\n`);
					if (diffText) appendThinking(stream, blocks, `${diffText}\n`);
				} else {
					appendThinking(stream, blocks, `[agy tool: ${activity.name}]\n`);
				}
				return "continue";
			}
			// G8 (stream-json): agy file edits surface a git-sourced diff in a
			// thinking block. The server sends no diff here, so OLD comes from git.
			let inputJson: string | undefined;
			try {
				inputJson = JSON.stringify(activity.args);
			} catch {
				inputJson = undefined;
			}
			const edit = inputJson ? parseEditToolInput(inputJson) : null;
			if (edit) {
				const absFile = path.isAbsolute(edit.file) ? edit.file : path.resolve(cwd, edit.file);
				const outcome = diffCtx.diffEdit(absFile, edit.content);
				const label = edit.description ?? path.basename(absFile);
				appendThinking(stream, blocks, `[agy edit: ${label}]\n`);
				if (outcome.text) appendThinking(stream, blocks, `${outcome.text}\n`);
			} else {
				appendThinking(stream, blocks, `[agy tool: ${activity.name}]\n`);
			}
			// Native re-exec: read-only agy tools re-run as REAL pi builtins so
			// their cards render natively. Everything else replays through the
			// display-only wrapper tool. Both end the pi call with toolUse and
			// resume on the toolResult continuation. Without a replay store
			// (feature off) keep the label-only behavior.
			if (!feats.replay || !feats.roundTrips) return "continue";
			if (activity.name === "call_mcp_tool") return "continue";
			const mapped = mapAgyToolToNative(activity.name, activity.args);
			if (mapped && (!feats.nativeActive || feats.nativeActive(mapped.tool))) {
				const id = nextRtId("nat");
				feats.roundTrips.track(id, mapped.tool);
				// pi requires a reasoning argument on read/edit-class builtin calls
				// (validated against the wrapped schema); harmless where absent.
				emitToolUse(stream, blocks, id, mapped.tool, {
					reasoning: `re-exec of agy ${activity.name} for display`,
					...mapped.args,
				} as Record<string, JsonValue>);
				return "parked";
			}
			if (feats.nativeActive && !feats.nativeActive("antigravity")) {
				// Subagent sessions whitelist tools and drop the display wrapper;
				// emitting here would fail every card with "not found".
				feats.log?.("wrap-skip", { tool: activity.name }, "debug");
				return "continue";
			}
			{
				const id = nextRtId("wrap");
				feats.replay.set(id, activity.output ?? "(agy recorded no output)");
				feats.roundTrips.track(id, activity.name);
				emitToolUse(stream, blocks, id, "antigravity", { tool: activity.name, key: id });
				return "parked";
			}
		}
		case "tool_error":
			if (feats.engine === "acp" && feats.onNativeEvent) {
				try {
					feats.onNativeEvent({ name: activity.name, mcpServer: activity.mcpServer, status: "failed", output: activity.message });
					return "continue";
				} catch { /* Fall back to a thinking label. */ }
			}
			appendThinking(stream, blocks, `[agy tool: ${activity.name} failed: ${activity.message}]\n`);
			return "continue";
		case "bridge_call": {
			// Park the pi call: real tool name + args, toolUse stopReason. pi
			// executes; the toolResult returns on the next stream call.
			// Driver args are JSON-decoded off the agy wire, so the JsonValue
			// cast is sound.
			emitToolUse(stream, blocks, activity.callId, activity.name, activity.args as Record<string, JsonValue>);
			return "parked";
		}
	}
}

/** The stream-json engine: persistent driver + toolUse round-trips. */
async function runTurnDriver(
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	entries: AgyModelEntry[],
	store: SessionStore,
	deps: DriverDeps,
): Promise<void> {
	const partial = newAssistant(model);
	const contextInputTokens = estimateTranscriptTokens(context.messages);
	if (contextInputTokens > 0) {
		partial.usage.input = contextInputTokens;
		partial.usage.totalTokens = contextInputTokens;
	}
	const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false };

	const isEphemeral = options?.cacheRetention === "none" || options?.disableContinuation === true;
	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
	const key = sessionKey(options, cwd, deps.engine);
	let existing = isEphemeral ? null : store.get(key);
	const messageCount = context.messages.length;
	const config = loadConfig();
	// Digest settle values, written back WITH the binding: the boundary message
	// this turn saw (validated next turn before the stored count is trusted) and
	// the compaction summary identity this turn delivered (never re-injected).
	const settleBoundary = boundaryFingerprint(context.messages[messageCount - 1]);
	let settleSummaryId = existing?.digestSummaryId;
	// S1 (upstream 1.13.0): fresh-pass run extraction, below, relies on the
	// validated watermark computed after the rotation handling (see below).

	// Continuation: resolve parked round-trips from pi's toolResult messages,
	// then re-attach to the still-running agy turn. No new user event is sent:
	// agy receives the result via the bridge's MCP HTTP response.
	// Ephemeral passes (summaries, cache warming) and post-rotation handoff
	// passes with no live turn to reattach to never continue (#33): a stale
	// pending toolResult would let a throwaway caller consume the live turn,
	// or let the digest dispatch settle quietly over a stale escalated ack
	// instead of shipping the handoff.
	const handoffPending =
		!isEphemeral && !existing?.conversationId && deps.pendingCompactionHandoff?.has(key) === true;
	const collectibleIds =
		isEphemeral || (handoffPending && !deps.driver.activeHandle)
			? []
			: deps.roundTrips.pendingIds;
	const results = collectToolResults(context.messages, collectibleIds);
	const isContinuation = results.length > 0;
	// Escalated calls answer through bridge_poll_result, not through an agy
	// turn waiting on the park, so note them before resolving.
	const escalatedNames = results
		.map((r) => deps.roundTrips.poll(r.toolCallId)?.name)
		.filter((n): n is string => Boolean(n));
	// Images ride tool results on BOTH engines (ACP probe 2026-09-05;
	// stream-json probe 2026-09-07: the CLI's MCP client delivers tool-result
	// image content to the model — two-tone PNG named from the result alone,
	// no decoders in the frame trail). The late-delivery prompt and the
	// stream-json prompt attachments stay text-only by design.
	for (const r of results)
		deps.roundTrips.resolve(r.toolCallId, r.text, r.isError, r.images);

	// Late delivery: a toolResult whose park already failed (the abort/timeout
	// path failed the park while the pi tool kept running). The work is done,
	// so re-route the result to agy as a new prompt in the same conversation
	// instead of dropping it. Both drivers serialize run(), so delivery queues
	// behind agy's own salvaged turn when one is still active.
	// A pass that anchors a still-pending park (isContinuation) has nowhere to
	// put a late result: it can neither ride the pending call's HTTP response
	// nor start a new prompt. Leave the tombstone for the next fresh pass
	// instead of consuming it blind.
	const late: LateToolResult[] = [];
	// S1 (upstream 1.13.0): ephemeral helper calls (pi compaction / branch
	// summarization, replay-style callers) never claim dead/stranded tool
	// results: the work belongs to the live session's next real pass.
	if (!isEphemeral && !isContinuation) {
		for (const r of collectToolResults(context.messages, deps.roundTrips.deadIds)) {
			const dead = deps.roundTrips.consumeDead(r.toolCallId);
			if (dead) late.push({ name: dead.name, reason: dead.reason, text: r.text, isError: r.isError, images: r.images });
		}
		if (late.length > 0) {
			deps.log?.("late-result", { tools: late.map((l) => l.name), freshConversation: !existing?.conversationId }, "info");
		}
	} else if (!isEphemeral && deps.roundTrips.deadIds.length > 0) {
		deps.log?.("late-result-deferred", { count: deps.roundTrips.deadIds.length }, "info");
	}

	// Stranded escalated results: done but never delivered — the model ended
	// its turn instead of polling bridge_poll_result (observed live 2026-10:
	// the model stopped after the STILL RUNNING ack on an ask_user_question
	// and the user's answer stranded in the registry). The sweep is
	// registry-wide: a toolResult is consumed by its own pass, so a strand
	// that survives its first pass is only findable here. Claims are
	// single-use; entries stay pollable for a late model poll.
	let redeliveryConversation: string | undefined;
	// A strand redelivery into a conversation other than the current binding
	// is a side trip: the answer belongs where the question was asked. The
	// settle must keep the fresh record - the recreate check below must not
	// read this as a mid-turn conversation recreation (#33).
	let redeliverySideTrip = false;
	const collectStranded = (): LateToolResult[] =>
		deps.roundTrips.claimAllUndelivered().map((view) => {
			redeliveryConversation ??= view.conversationId;
			deps.log?.("escalated-redelivery", { tool: view.name, callId: view.callId }, "info");
			return {
				callId: view.callId,
				name: view.name,
				reason: "you never received this result: you ended your turn without calling bridge_poll_result",
				text: view.text ?? "(no output)",
				isError: view.isError ?? false,
				images: view.images,
			};
		});

	// S2/S3 (upstream 1.13.0): a rotation that lands mid-turn must win over
	// any bind of a PRE-ROTATION conversation. Continuations and strand
	// redeliveries both target the old conversation id, so binding their
	// outcomes would restore the rotated-away binding and swallow the
	// handoff. Evaluated at bind time: the latch may arm after turn start.
	const rotationGuardArmed = (): boolean =>
		(isContinuation || redeliveryConversation !== undefined) &&
		deps.pendingCompactionHandoff?.has(key) === true;
	const { baseId } = parseModelEngine(model.id);
	const entry = entries.find((e) => e.id === baseId || e.id === model.id) ?? null;
	const agyModel = entry?.full ?? baseId;
	const effort = entry?.efforts?.length ? toAgyEffort(options?.reasoning, entry.efforts) : undefined;

	let compactedRotation = false;
	if (!isContinuation && existing) {
		const modelChanged = existing.modelId !== undefined && existing.modelId !== agyModel;
		const sessionCompacted =
			existing.lastMessageCount !== undefined &&
			existing.lastMessageCount > 0 &&
			messageCount < existing.lastMessageCount;
		if (modelChanged || sessionCompacted) {
			deps.log?.(
				"session-rotated",
				{
					reason: modelChanged ? "model-changed" : "session-compacted",
					previousModel: existing.modelId,
					currentModel: agyModel,
					previousMessageCount: existing.lastMessageCount,
					currentMessageCount: messageCount,
					conversationId: existing.conversationId,
				},
				"info",
			);
			// S1 (upstream 1.13.0): the shared rotation primitive. The one-shot
			// compaction handoff latch arms ONLY on a real shrink
			// (sessionCompacted) — never on a model switch, whose fresh
			// conversation needs no compaction summary.
			rotateSessionOnCompaction(store, key, sessionCompacted ? deps.pendingCompactionHandoff : undefined);
			existing = null;
			// The rotated conversation has seen NOTHING, so whatever summary the old
			// record delivered is irrelevant to it: ship the current one.
			settleSummaryId = undefined;
			// The fresh conversation has seen NOTHING, and pi's compaction summary
			// plus the turns kept after the cut exist only on the pi side. Flag the
			// rotation so the digest ships once even with config.digest off.
			if (sessionCompacted) compactedRotation = true;
		}
	}

	// S1 (upstream 1.13.0): a one-shot compaction handoff pending for this
	// session key — armed by the rotation above (or by an earlier rotation
	// whose handoff has not shipped), consumed by the next SUCCESSFUL bind.
	// Evaluated after the rotation block so a rotation detected on THIS turn
	// counts for this turn too. A post-compaction messageCount that is not a
	// real shrink never arms it (the shrink gate is above).
	const compactionHandoff =
		!isEphemeral && !existing?.conversationId && deps.pendingCompactionHandoff?.has(key) === true;
	// Digest window. The stored count is trusted only when the transcript
	// still carries the same boundary message it had when the count was
	// taken: a rewrite under the count (/tree, /fork, a context hook) moves
	// or replaces it, and a stale count would silently skip the rewritten
	// turns. Legacy records without a fingerprint keep their count (no
	// one-time full-history dump on upgrade); a mismatch falls back to the
	// full delta. Hoisted because the settle paths below (park binding, clean
	// OK) must know the previous watermark, not just this turn's digest.
	// boundaryTrusted (upstream b5e9bd3 / issue #24): an untrusted count also
	// collapses the trailing user run to the last message - joining across an
	// unknown boundary could re-execute a half-run task.
	const rawWatermark = existing?.lastMessageCount ?? 0;
	const storedBoundary = existing?.digestBoundary;
	const boundaryTrusted =
		rawWatermark === 0 ||
		storedBoundary === undefined ||
		storedBoundary === boundaryFingerprint(context.messages[rawWatermark - 1]);
	const watermark = rawWatermark > 0 && boundaryTrusted ? rawWatermark : 0;
	// S4 settle values for a byte-budget skip: the PREVIOUS watermark and its
	// boundary (0/undefined when there was no trusted prior watermark), so the
	// pending delta is not consumed and a later, smaller turn re-delivers it.
	const skipBoundary = watermark > 0 ? storedBoundary : undefined;
	// A skipped forced rotation must re-run in rotation shape (own turns
	// included) on the next bound turn. A skipped NON-rotation fresh handoff
	// (model switch, engine switch, recreation recovery, first-ever binding)
	// must ALSO re-run in fresh shape: the retried conversation has seen NONE
	// of its own prior turns, so `ownProvider` stays cleared for as many
	// retries as the handoff needs. A bound steady-state skip ("hold") keeps
	// them — agy's own DB already holds those turns.
	const retryRotation = Boolean(
		existing?.conversationId && digestSkipPending.get(existing.conversationId) === "rotation",
	);
	const retryFresh = Boolean(
		existing?.conversationId && digestSkipPending.get(existing.conversationId) === "fresh",
	);
	let digestSkipped = false;
	let digestShipped = false;
	// Why the digest gate was closed on this fresh pass, when it was (round-2
	// judgment R2-S2/R2-S3). "late": a late-result reattachment turn
	// transiently suppressed the digest — a settle carrying a pending skip
	// must NOT consume the window and the marker must survive. "config": the
	// digest is disabled by configuration for this turn — the pending handoff
	// is deliberately dropped (settle normally, clear the marker).
	let gateClosedBy: "config" | "late" | undefined;

	let handle: TurnHandle | undefined;
	// Name of the carrier agent staged for THIS turn's fresh conversation, if
	// any. Recorded into stagedAgentByConversation once the outcome binds the
	// conversation id, so later gate-closed turns pass the same agent.
	let stagedAgentName: string | undefined;
	const active = isContinuation ? deps.driver.reentry() : null;
	if (active) {
		handle = active;
	} else {
		// Dead turn: claim NOW (single-use). A live turn claims after outcome
		// instead — claiming here would eat the post-outcome recovery.
		// Ephemeral turns never claim: see the S1 note on the late path above.
		if (!isEphemeral) late.push(...collectStranded());
		redeliverySideTrip =
			redeliveryConversation !== undefined && redeliveryConversation !== existing?.conversationId;
		if (isContinuation && late.length === 0) {
			if (escalatedNames.length === 0) {
				deps.log?.("turn-error", { reason: "tool-result-no-active-turn" }, "warn");
				finalize(stream, blocks, "error", "tool result arrived but no antigravity turn is running");
				return;
			}
			// Escalated results, all already delivered through polls: the model
			// has them in context. Settle quietly instead of erroring.
			appendText(stream, blocks, `[bridge] ${escalatedNames.join(", ")} finished; the result is available via ${POLL_TOOL_NAME}.`);
			finalize(stream, blocks, "stop");
			return;
		}
		if (isContinuation && late.length > 0 && redeliveryConversation === undefined && !existing?.conversationId) {
			// The owning turn ended before binding a conversation (no stamp, no
			// store record): a context-free late prompt would hit a brand-new
			// agy conversation that never asked the question. Release the
			// claims and settle quietly; the result stays pollable and a later
			// pass with a bound conversation can still sweep it.
			for (const l of late) if (l.callId) deps.roundTrips.unclaim(l.callId);
			appendText(stream, blocks, `[bridge] ${escalatedNames.join(", ")} finished, but no conversation is bound to re-deliver into; the result stays available via ${POLL_TOOL_NAME}.`);
			finalize(stream, blocks, "stop");
			return;
		}
		// Fresh pass, or a stranded escalated result being re-delivered.
		// Watermark first: the trailing user run is left-bounded by it, so
		// failed-turn backlog never joins the prompt (issue #24 / issue #1).
		// The hoisted watermark above is already the validated count.
		const run = extractTrailingUserRun(context.messages, watermark, boundaryTrusted);
		const foundPrompt = run.prompt;
		const images = run.images;
		// S1 (upstream 1.13.0): post-compaction mid-tool-loop resume — the old
		// agy conversation was rotated (no binding) and pi's compacted
		// transcript ends in a toolResult or assistant message with no user
		// prompt. Seed a fresh agy conversation with the compaction summary +
		// trailing messages (includeLast digest) instead of failing with the
		// unretryable "No user message" error. Non-compaction unbound tails
		// keep the old hard error.
		const lastRole = context.messages[context.messages.length - 1]?.role;
		const hasCompactionSummary = findLastCompactionIdx(context.messages) >= 0;
		const compactionResume =
			!isEphemeral &&
			!foundPrompt &&
			images.length === 0 &&
			late.length === 0 &&
			!existing?.conversationId &&
			(compactionHandoff || hasCompactionSummary) &&
			(lastRole === "toolResult" || lastRole === "assistant");
		const prompt = compactionResume ? COMPACTION_RESUME_PROMPT : foundPrompt;
		if (compactionResume) deps.log?.("compaction-resume-turn", { key, handoff: compactionHandoff }, "info");
		// An image-only message (no text) is valid on the ACP engine; only fail
		// when there is nothing at all to send (no text, no images, no late
		// tool results to deliver).
		if (!prompt && images.length === 0 && late.length === 0) {
			deps.log?.("turn-error", { reason: "no-user-message" }, "error");
			finalize(stream, blocks, "error", "No user message to send to agy.");
			return;
		}
		// G10, fresh conversations only (bound conversations ride agy's own
		// history; re-sending would bloat every prompt and bust the cache).
		// stream-json delivery is a staged agent file, NOT prompt text: agy's
		// stream-json path silently drops any turn past a ~25KB input cap and
		// the dropped turn leaves the conversation permanently unresponsive
		// (issue #2, probed 2026-09-30), and the block routinely crossed it.
		// ACP keeps the inline block (JSON-RPC transport; --agent is a CLI
		// feature). A user-configured agent always wins: never clobber it.
		// Ephemeral turns (pi's /compact summarization sends cacheRetention
		// "none") are throwaway: they must not carry the pi system prompt, which
		// otherwise wraps the summarization instructions in pi's operating block
		// and the tool-priority note.
		// Decided BEFORE the digest budget below: whether the pi system prompt
		// will ride INLINE in the composed prompt decides that budget (I2).
		const gateOpen = config.systemPrompt && !existing?.conversationId && !isEphemeral;
		const rawSysPrompt = gateOpen ? getCurrentSystemPrompt(context.messages) || undefined : undefined;
		let sysPrompt = rawSysPrompt;
		let agent = config.agent;
		if (deps.engine !== "acp") {
			if (rawSysPrompt && !config.agent) {
				const stagedName = stageSyspromptAgent(
					[SYSTEM_PROMPT_PREAMBLE, rawSysPrompt, TOOL_PRIORITY_NOTE].join("\n\n"),
				);
				if (stagedName) {
					agent = stagedName;
					sysPrompt = undefined;
					stagedAgentName = stagedName;
				}
				// Staging failed: inline fallback. The byte guard below now counts
				// the inline block, so the resulting cap risk skips the digest
				// instead of surfacing as a dropped turn.
			} else if (rawSysPrompt && config.agent && !warnedUserAgentConflict) {
				warnedUserAgentConflict = true;
				deps.log?.(
					"sysprompt-agent-conflict",
					{ agent: config.agent, effect: "system prompt ships inline in the prompt (over-cap drop risk)" },
					"warn",
				);
			} else if (!rawSysPrompt && !config.agent && existing?.conversationId) {
				// Gate closed (bound conversation): pass the carrier staged for
				// THIS conversation, if any, so the driver profile never drifts on
				// "agent" and a respawned process reloads its own instructions.
				agent = stagedAgentByConversation.get(existing.conversationId);
			}
		}
		// stream-json rides the digest inline in the prompt, under agy's ~25KB
		// silent-drop cap, so budget in BYTES over what will REALLY be composed:
		// multibyte content (CJK summaries, accented prose) can fit a character
		// cap and still overflow the cap, and an INLINE system-prompt block (a
		// user-configured AGY_AGENT, or a staging failure falling back to the
		// legacy block) shares that same budget (I2). ACP ships the digest as a
		// resource block (the 8000-char cap stands), so only the inline engines
		// are budgeted. The joiner is the one the composed prompt will use; the
		// margin covers the digest's own framing plus the second joiner.
		const inlineSysPromptBytes =
			deps.engine !== "acp" && sysPrompt
				? Buffer.byteLength(buildFullPrompt(sysPrompt, "", "") + "\n\n---\n\n", "utf8")
				: 0;
		// A joined run can outgrow the stream-json silent-drop cap on its own
		// (upstream b5e9bd3 / issue #24): the digest budget used to absorb these
		// bytes. Truncate oldest-first, keeping the newest run members; the
		// inline system-prompt fallback shares the same budget (I2). Synthetic
		// resume prompts have no run behind them and keep their existing
		// behavior.
		let deliveredPrompt = prompt ?? "";
		let runTruncated = false;
		if (deps.engine !== "acp" && run.texts.length > 0) {
			const budget = STREAM_JSON_PROMPT_CAP - STREAM_JSON_PROMPT_MARGIN - inlineSysPromptBytes;
			if (Buffer.byteLength(deliveredPrompt, "utf8") > budget) {
				const kept: string[] = [];
				let used = 0;
				for (let i = run.texts.length - 1; i >= 0; i--) {
					const cost = Buffer.byteLength(run.texts[i], "utf8") + 2;
					if (used + cost > budget - 16) break;
					kept.unshift(run.texts[i]);
					used += cost;
				}
				runTruncated = true;
				if (kept.length > 0) {
					deliveredPrompt = `[truncated]\n${kept.join("\n\n")}`;
				} else {
					// A single member bigger than the whole budget: hard-slice it
					// (visible truncation) rather than ship a silently dropped
					// turn (issue #2) or an empty prompt.
					const head = Buffer.from(run.texts[run.texts.length - 1], "utf8").subarray(0, Math.max(0, budget - 32));
					deliveredPrompt = `[truncated]\n${head.toString("utf8")}`;
				}
			}
		}
		const promptBytes = Buffer.byteLength(deliveredPrompt, "utf8") + inlineSysPromptBytes;
		const maxChars = digestMaxCharsForEngine(deps.engine, promptBytes, config.acp.digestMaxChars);
		// Late turns re-open the conversation with a synthetic prompt; the digest
		// would re-send context agy already holds, so skip it. A compaction
		// rotation is the opposite case: the rotated conversation holds nothing,
		// so the pi-side summary + kept post-cut turns ship even when digest is
		// off (it would otherwise silently drop the user's compacted history).
		// A fresh conversation (no binding) ships its own prior turns too
		// (bound: false), since agy's DB holds none of them. A still-pending
		// rotation handoff (S4 retry after a byte-budget skip) forces the gate
		// for the same reason.
		// The compaction handoff (S1) and the compaction resume turn ship the
		// digest once even with config.digest off: the rotated-away
		// conversation never saw it, and a tail-seeded fresh conversation holds
		// nothing.
		// A late delivery into a conversation agy already holds stays digest-less
		// (the digest would re-send context agy has); into a fresh conversation
		// (post-preempt rotation, #33) the late prompt is the FIRST thing agy
		// sees, so the digest must ship with it.
		const digestSkipsLate = late.length > 0 && Boolean(existing?.conversationId);
		const digestGate =
			!digestSkipsLate &&
			(config.digest || compactedRotation || retryRotation || compactionHandoff || compactionResume);
		if (!digestGate) {
			gateClosedBy = digestSkipsLate ? "late" : "config";
		}
		let digestRes: DigestResult | undefined;
		if (digestGate && !runTruncated) {
			digestRes = buildContextDigestResult(context.messages, watermark, {
				bound: Boolean(existing?.conversationId),
				seenSummaryId: existing?.digestSummaryId,
				// An exhausted budget (maxChars null) is decided by the byte guard
				// below against the composed prompt; the digest is still built so
				// an empty delta stays distinguishable from a pending one.
				maxChars: maxChars ?? DIGEST_MAX_CHARS,
				// ownProvider is cleared on a compaction rotation: every turn still
				// in pi's window was produced before the rotation, so none of it is
				// in the new conversation. The S4 rotation retry keeps that shape,
				// and so does the retry of a skipped NON-rotation fresh handoff
				// (the fresh conversation holds none of those turns either).
				...(compactedRotation || retryRotation || retryFresh ? { ownProvider: "" } : {}),
				// The trailing user run joins the prompt (issue #24), so its members
				// must not reappear as digest continuity context: the window stops
				// at the run's start. A compaction-resume tail has no run behind it
				// (runStart = length), which is exactly the old includeLast window.
				end: run.runStart,
				includeLast: compactionResume,
			});
		}
		const digest = digestRes?.text ?? "";
		// Byte guard under the char cap: an over-cap prompt is silently dropped by
		// agy and leaves the conversation permanently unresponsive, so an
		// over-budget digest is skipped. The skip must NOT consume the pending
		// delta (S4): the settle keeps the previous watermark and boundary so a
		// later, smaller turn re-delivers the handoff.
		let digestFinal = digest;
		if (
			deps.engine !== "acp" &&
			digestFinal &&
			promptBytes + STREAM_JSON_PROMPT_MARGIN + Buffer.byteLength(digestFinal, "utf8") >
				STREAM_JSON_PROMPT_CAP
		) {
			digestFinal = "";
			digestSkipped = true;
		} else if (
			// A cap too tight to even express truncation (marker + separator) can
			// squeeze the builder to "" while parts are pending: skip the same way,
			// probing the UNCLAMPED window to separate that from an empty one.
			// Only a digest-bearing turn can skip; digest-off turns advance
			// the watermark exactly as before.
			deps.engine !== "acp" &&
			digestGate &&
			digest === "" &&
			maxChars !== null &&
			maxChars < DIGEST_TRUNCATION_FLOOR_CHARS
		) {
			digestSkipped =
				buildContextDigest(context.messages, watermark, {
					bound: Boolean(existing?.conversationId),
					seenSummaryId: existing?.digestSummaryId,
					maxChars: DIGEST_MAX_CHARS,
					...(compactedRotation || retryRotation || retryFresh ? { ownProvider: "" } : {}),
					end: run.runStart,
					includeLast: compactionResume,
				}) !== "";
		}
		if (deps.engine !== "acp" && digestGate && runTruncated) {
			// The truncated joined run spent the byte budget on its own (upstream
			// b5e9bd3): the digest would never fit beside it. Our S4 semantics
			// apply unchanged (upstream lacks them): the pending delta is NOT
			// consumed - a later, smaller turn re-delivers it. Probing the
			// UNCLAMPED window separates a genuinely empty delta from a real one.
			digestSkipped =
				buildContextDigest(context.messages, watermark, {
					bound: Boolean(existing?.conversationId),
					seenSummaryId: existing?.digestSummaryId,
					maxChars: DIGEST_MAX_CHARS,
					...(compactedRotation || retryRotation || retryFresh ? { ownProvider: "" } : {}),
					end: run.runStart,
					includeLast: compactionResume,
				}) !== "";
		}
		digestShipped = digestFinal !== "";
		deps.log?.(
			"digest",
			{
				engine: deps.engine,
				bound: Boolean(existing?.conversationId),
				maxChars,
				bytes: digestFinal ? Buffer.byteLength(digestFinal, "utf8") : 0,
				windowStart: digestRes?.windowStart,
				windowEnd: digestRes?.windowEnd,
				deliveredFrom: digestRes?.deliveredFrom,
				shipped: digestShipped,
			},
			digestSkipped ? "warn" : "info",
		);
		// Nothing shipped => keep the stored identity; the same summary must not
		// come back on the next turn.
		if (digestFinal) {
			const deliveredIdx = findLastCompactionIdx(context.messages);
			settleSummaryId =
				deliveredIdx >= 0 ? compactionFingerprint(context.messages[deliveredIdx]) : undefined;
		}
		// G1 delivery per engine. stream-json: digest rides inline in the prompt
		// (the CLI has no context channel). ACP: the server advertises
		// `embeddedContext`, so the digest ships as a native resource block
		// instead of prompt text (plan phase 3). The preamble framing goes INTO
		// the block: an unlabeled blob of other-agent turns is a mild injection
		// surface, and the model needs the use-for-continuity-only instruction.
		// The uri is suffixed per turn so a deduping server cannot serve stale
		// content on turn 2+.
		const embeddedDigest = deps.engine === "acp" && digestFinal ? digestFinal : undefined;
		// The CURRENT binding always wins: a stranded result from an older
		// conversation must not move this turn there (and then delete the
		// binding it replaced). The strand's conversation is only a fallback
		// when this session has no binding at all, so a late result still
		// lands in the conversation that asked for it.
		const requestConversation = existing?.conversationId ?? redeliveryConversation ?? null;
		// Issue #25: an ACP session/load failure silently creates a fresh agy
		// conversation mid-turn, and the bound-mode prompt (G10 gate closed by
		// the binding, bound:true digest skipping own turns) would ship blind.
		// This variant is built as-if-fresh (honoring digest & systemPrompt
		// opt-outs); AcpDriver swaps it in only when session/load actually
		// fails. stream-json cannot detect that drop, so it is ACP-only.
		const acpFallback =
			deps.engine === "acp" && requestConversation && late.length === 0
				? (() => {
						const fbSys =
							config.systemPrompt && !isEphemeral
								? getCurrentSystemPrompt(context.messages) || undefined
								: undefined;
						const freshDigest =
							digestGate && !runTruncated
								? buildContextDigestResult(context.messages, 0, {
										bound: false,
										maxChars: config.acp.digestMaxChars,
										end: run.runStart,
										includeLast: compactionResume,
									})
								: null;
						// Both features off (or nothing to add): the variant would equal the plain prompt.
						if (!fbSys && !freshDigest?.text) return undefined;
						return {
							prompt: buildFullPrompt(fbSys, "", deliveredPrompt),
							contextBlock: freshDigest?.text
								? {
										uri: `urn:pi-bridge:context-digest/fresh/${messageCount}`,
										text: `${DIGEST_PREAMBLE}\n\n${freshDigest.text}`,
									}
								: undefined,
						};
					})()
				: undefined;
		// Late delivery keeps the context-free framing only when agy already
		// holds the conversation; a fresh conversation gets the full composition
		// (system prompt + digest) with the late results appended (#33).
		const freshLate = late.length > 0 && !existing?.conversationId;
		const composedPrompt = buildFullPrompt(sysPrompt, embeddedDigest ? "" : digestFinal, deliveredPrompt);
		const fullPrompt =
			late.length > 0 && !freshLate
				? buildLateResultPrompt(late, deliveredPrompt || undefined)
				: freshLate
					? composedPrompt
						? `${composedPrompt}\n\n${buildLateResultPrompt(late)}`
						: buildLateResultPrompt(late)
					: composedPrompt;
		try {
			handle = await deps.driver.run({
				cwd,
				model: agyModel,
				effort,
				mode: config.mode,
				skipPermissions: config.skipPermissions,
				timeoutMin: config.turnTimeoutMin,
				inactivityMin: config.inactivityTimeoutMin,
				conversationId: requestConversation,
				prompt: fullPrompt,
				images: images.length > 0 || late.length > 0 ? [...images, ...late.flatMap((l) => l.images ?? [])] : undefined,
				agent,
				fallback: acpFallback,
				contextBlock: embeddedDigest
					? {
							uri: `urn:pi-bridge:context-digest/${messageCount}`,
							text: `${DIGEST_PREAMBLE}\n\n${embeddedDigest}`,
						}
					: undefined,
				signal: options?.signal,
				contextInputTokens,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// Release stranded claims: the delivery never started, so the next
			// pass must find them undelivered (tombstone-borne items have no
			// callId and stay consumed, as before).
			for (const l of late) if (l.callId) deps.roundTrips.unclaim(l.callId);
			deps.log?.("turn-error", { reason: "driver-start-failed", error: msg }, "error");
			finalize(stream, blocks, "error", isAuthErrorMessage(msg) ? authErrorMessage() : `agy failed to start: ${msg}`);
			return;
		}
	}

	if (options?.onResponse) {
		try {
			const quotaHeaders = buildQuotaHeaders(getLastQuotaReport());
			await options.onResponse(
				{
					status: 200,
					headers: {
						"x-provider": "antigravity",
						"x-antigravity-engine": deps.engine,
						"x-antigravity-model": agyModel,
						...quotaHeaders,
					},
				},
				model,
			);
		} catch {
			// Best-effort telemetry callback; listener errors must not fail the generation.
		}
	}

	ensureStarted(stream, blocks);
	const diffCtx = new TurnDiffContext(createExecGitOps());
	const feats: ActivityFeatures = {
		replay: deps.replay,
		nativeActive: deps.nativeActive,
		roundTrips: deps.roundTrips,
		engine: deps.engine,
		onNativeEvent: deps.onNativeEvent,
		roster: deps.roster,
		log: deps.log,
		contextWindow: model.contextWindow,
		contextInputTokens,
	};

	// After thought/tool activity (or a parked tool continuation), only the
	// strict agy notice signatures reclassify, checked against the text emitted
	// after the last non-text activity (tailText); text-only turns keep loose
	// detection.
	let sawToolOrThought = isContinuation;
	let tailText = "";
	const drainTurn = async (h: TurnHandle): Promise<"parked" | undefined> => {
		for (;;) {
			const activity = await h.next();
			if (!activity) break;
			if (activity.type === "text") {
				tailText += activity.delta;
			} else if (activity.type !== "usage") {
				sawToolOrThought = true;
				tailText = "";
			}
			if (consumeActivity(stream, blocks, activity, diffCtx, cwd, feats) === "parked") return "parked";
		}
	};
	if ((await drainTurn(handle)) === "parked") {
		// A park is positive evidence that agy received the prompt, so bind the
		// conversation now: a first-ever turn that parks and then dies (failed
		// continuation, process restart) otherwise left no record to resume from.
		// First binding only - an existing conversation is never moved.
		if (!isEphemeral && !existing?.conversationId && !rotationGuardArmed()) {
			const parkedConversation = deps.driver.snapshot().conversationId;
			if (parkedConversation) {
				store.set(key, {
					conversationId: parkedConversation,
					lastStepIdx: -1,
					// S4: a byte-budget skip keeps the previous watermark and
					// boundary (0/undefined without a trusted prior one) so the
					// pending delta survives for a later, smaller turn.
					lastMessageCount: digestSkipped ? watermark : messageCount,
					modelId: agyModel,
					digestBoundary: digestSkipped ? skipBoundary : settleBoundary,
					digestSummaryId: settleSummaryId,
				});
				if (stagedAgentName) stagedAgentByConversation.set(parkedConversation, stagedAgentName);
				// The continuation of THIS turn settles the same pending delta; it
				// must not consume it either. See digestSkipPending.
				if (digestSkipped) {
					digestSkipPending.set(
						parkedConversation,
						compactedRotation || retryRotation
							? "rotation"
							: retryFresh || !existing?.conversationId
								? "fresh"
								: "hold",
					);
				} else if (digestShipped) {
					// R2-S1: the handoff shipped on this turn; a pending marker for
					// it is consumed here, symmetric with the clean-OK settle below.
					digestSkipPending.delete(parkedConversation);
				}
				// S1: a successful bind consumes the one-shot compaction handoff.
				deps.pendingCompactionHandoff?.delete(key);
				deps.log?.("park-binding", { conversation: parkedConversation }, "info");
			}
		} else if (digestShipped && existing?.conversationId) {
			// R2-S1: a shipped handoff on a turn that parks in an already-bound
			// conversation must clear its pending marker HERE: the clean-OK
			// settle never runs for a parked turn, and a surviving "fresh" or
			// "rotation" marker would re-ship the identical handoff on the next
			// turn into a conversation that already received it.
			digestSkipPending.delete(existing.conversationId);
		}
		return;
	}

	let outcome = await handle.outcome;
	// Issue #2 recovery paths. agy's stream-json prompt path silently drops an
	// over-cap turn (SUCCESS, empty response, zero usage, NO model step) and a
	// dropped turn leaves the conversation permanently unresponsive, so both
	// failures clear the binding instead of settling a quiet empty reply —
	// settling OK here would persist a dead conversation for every later turn
	// (probe 2026-09-30: resume of a dropped-turn conversation never returns
	// a result frame). stream-json only: the ACP driver leaves the evidence
	// fields undefined.
	/** Issue #2 recovery paths: agy's stream-json prompt path silently drops an
	 *  over-cap turn (SUCCESS, empty response, zero usage, NO model step) and a
	 *  dropped turn leaves the conversation permanently unresponsive, so both
	 *  failures clear the binding instead of settling a quiet empty reply.
	 *  Applied to the late redelivery outcome too: a redelivered late result can
	 *  cross the same cap. */
	const droppedTurnError = (o: TurnOutcome): string | undefined => {
		const silentDrop = o.status === "OK" && o.modelOutputSeen === false;
		const poisonedResume =
			o.status === "ERROR" &&
			o.deadline !== undefined &&
			o.sawResult === false &&
			Boolean(existing?.conversationId);
		if (!silentDrop && !poisonedResume) return undefined;
		if (!isEphemeral && (existing?.conversationId || o.conversationId)) {
			store.delete(key);
			if (o.conversationId) stagedAgentByConversation.delete(o.conversationId);
		}
		deps.log?.(
			"turn-error",
			{
				reason: silentDrop ? "silent-overcap-drop" : "poisoned-conversation",
				conversation: o.conversationId ?? null,
			},
			"error",
		);
		// A deadline with no model output is a stall/timeout, not the over-cap
		// signature: label it by its real cause (the deadline guard's recovered-
		// answer probe can settle OK with an empty response after the kill).
		const dropCause = o.deadline
			? "the turn hit its time limit and produced no model output"
			: "the prompt was silently dropped (agy discards prompts past ~25KB with no error)";
		return silentDrop
			? `agy returned success but produced no model output: ${dropCause}. Common cause: a very large pasted prompt. The conversation binding was cleared; retry with a smaller prompt.`
			: "agy stopped responding on the resumed conversation (no response frame before the deadline; the conversation is dead). The binding was cleared, so the next antigravity turn starts a fresh conversation.";
	};
	const dropped = droppedTurnError(outcome);
	if (dropped) {
		finalize(stream, blocks, "error", dropped);
		return;
	}
	type ReclassifiedNotice =
		| { kind: "quota"; notice: QuotaNotice; message: string; armMemo: boolean }
		| { kind: "auth"; message: string }
		| { kind: "executor"; message: string; raw: string };
	// Reclassify settled upstream quota/auth/executor notices instead of letting
	// them land as successful replies. Loose detection on text-only turns,
	// strict signatures after thought/tool activity (tailText backed up by
	// outcome.response). Priority order: Quota -> Auth -> Executor so a
	// text-only "⚠ UNAUTHENTICATED (code 401): ..." stays fail-fast auth.
	const classifyNotice = (o: TurnOutcome): ReclassifiedNotice | undefined => {
		if (o.status !== "OK" || o.aborted) return undefined;
		const streamedText = partial.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("");
		// Only reconcile a result that extends the visible stream; divergent text
		// would otherwise misclassify an ordinary answer containing the notice.
		const settledText = !o.response
			? streamedText
			: o.response.startsWith(streamedText)
				? o.response
				: "";
		const quota = sawToolOrThought
			? detectStrictQuotaNotice(tailText) || detectStrictQuotaNotice(o.response)
			: detectQuotaNotice(settledText);
		if (quota) {
			// Arming requires the agy signature (shared by every known agy copy):
			// a loose shape match that is really quoted prose must settle as the
			// old one-turn error, not block the model for the quoted window.
			const sigSource = sawToolOrThought ? `${tailText}\n${o.response}` : settledText;
			return {
				kind: "quota",
				notice: quota,
				message: quotaErrorMessage(quota),
				armMemo: Boolean(quota.resetsIn && STRICT_SIGNATURE.test(sigSource)),
			};
		}
		const auth = sawToolOrThought
			? detectStrictAuthNotice(tailText) || detectStrictAuthNotice(o.response)
			: detectAuthNotice(settledText);
		if (auth) {
			return { kind: "auth", message: authErrorMessage() };
		}
		const executorTarget = sawToolOrThought ? o.response : settledText;
		if (detectExecutorNotice(tailText) || detectExecutorNotice(executorTarget)) {
			return {
				kind: "executor",
				message: executorErrorMessage(),
				raw: (o.response || tailText || streamedText).trim().slice(0, 200),
			};
		}
		return undefined;
	};
	let notice = classifyNotice(outcome);
	// Gap closer: the result landed while the turn was still live (reentry
	// above), the turn ended, and the model never polled. Same strand, same
	// fix: sweep and deliver as a late run in the same conversation. Single
	// shot: claims are single-use, so a re-delivered strand cannot reappear
	// here; a late run that parks hands recovery to the next pi pass.
	if (!isEphemeral && isContinuation && outcome.status === "OK" && !outcome.aborted && !notice) {
		const more = collectStranded();
		if (more.length > 0) {
			const conv = outcome.conversationId ?? existing?.conversationId ?? redeliveryConversation ?? null;
			deps.log?.("escalated-redelivery-turn", { tools: more.map((s) => s.name), conversation: conv }, "info");
			try {
				const lateHandle = await deps.driver.run({
					cwd,
					model: agyModel,
					effort,
					mode: config.mode,
					skipPermissions: config.skipPermissions,
					timeoutMin: config.turnTimeoutMin,
					inactivityMin: config.inactivityTimeoutMin,
					conversationId: conv,
					prompt: buildLateResultPrompt(more),
					images: more.flatMap((m) => m.images ?? []).length > 0 ? more.flatMap((m) => m.images ?? []) : undefined,
					agent: config.agent ?? (conv ? stagedAgentByConversation.get(conv) : undefined),
					signal: options?.signal,
					contextInputTokens,
				});
				tailText = "";
				if ((await drainTurn(lateHandle)) === "parked") return;
				outcome = await lateHandle.outcome;
				const lateDropped = droppedTurnError(outcome);
				if (lateDropped) {
					finalize(stream, blocks, "error", lateDropped);
					return;
				}
				notice = classifyNotice(outcome);
			} catch (err) {
				// Release the claims so the next pass can retry the delivery.
				for (const l of more) if (l.callId) deps.roundTrips.unclaim(l.callId);
				deps.log?.(
					"turn-error",
					{ reason: "redelivery-start-failed", error: err instanceof Error ? err.message : String(err) },
					"error",
				);
			}
		}
	}
	if (outcome.conversationId && !isEphemeral) {
		// A different id than the stored one means the driver recreated the
		// conversation under us (ACP session-load fallback, stream-json CLI
		// dropping a stale --conversation). The recreated conversation has seen
		// NOTHING, so the record's watermark would starve the digest forever and
		// its bound id would keep the sysPrompt gate closed. Drop the record:
		// the next turn resumes from watermark 0 with the gate re-armed (issue
		// #1). The recreation turn itself is past the gate, so it is the
		// documented residual; recovery starts on the next turn.
		if (existing?.conversationId && outcome.conversationId !== existing.conversationId) {
			if (redeliverySideTrip && outcome.conversationId === redeliveryConversation) {
				deps.log?.("redelivery-side-trip", { conversation: outcome.conversationId, key }, "info");
			} else {
				store.delete(key);
				stagedAgentByConversation.delete(existing.conversationId);
			}
		} else if (outcome.status === "OK" && !outcome.aborted && !notice) {
			if (rotationGuardArmed()) {
				// S2/S3 (upstream 1.13.0): a session rotation landed while this
				// pass was parked in (or redelivering into) the OLD conversation.
				// Rebiding would restore the rotated-away binding and swallow the
				// one-shot handoff; leave the binding deleted and the latch (and
				// any point-7 skip marker) untouched so the next pass takes the
				// compaction-resume path and delivers the summary into a fresh
				// conversation.
				deps.log?.("rotation-binding-deferred", { conversation: outcome.conversationId, key }, "info");
			} else {
			// A parked skip bound the conversation pending this same delta: the
			// continuation must not consume it. "hold" clears after this settle;
			// a pending "rotation" or "fresh" handoff stays until it ships.
			const pendingMode = digestSkipPending.get(outcome.conversationId);
			// R2-S2/R2-S3: a gate-closed NON-continuation settle reconciles the
			// pending marker by WHY the gate was closed. A late-result turn is a
			// transient suppression: the pending window is NOT consumed — the
			// previous watermark/boundary and the marker survive, so the handoff
			// is retried later. A config-disabled digest drops the pending
			// handoff deliberately: settle normally and clear the marker below.
			const lateHold =
				!isContinuation && pendingMode !== undefined && gateClosedBy === "late";
			const holdSkip =
				pendingMode !== undefined &&
				(isContinuation || lateHold) &&
				(isContinuation && pendingMode === "hold"
					? digestSkipPending.delete(outcome.conversationId)
					: true);
			store.set(key, {
				conversationId: outcome.conversationId,
				lastStepIdx: -1,
				// S4: a byte-budget skip settles the PREVIOUS watermark and
				// boundary (0/undefined without a trusted prior one) so the
				// pending delta is re-delivered by a later, smaller turn. The
				// binding and digestSummaryId persist exactly as before.
				lastMessageCount: digestSkipped
					? watermark
					: holdSkip
						? (existing?.lastMessageCount ?? messageCount)
						: messageCount,
				modelId: agyModel,
				digestBoundary: digestSkipped
					? skipBoundary
					: holdSkip
						? existing?.digestBoundary
						: settleBoundary,
				digestSummaryId: settleSummaryId,
			});
			if (stagedAgentName) stagedAgentByConversation.set(outcome.conversationId, stagedAgentName);
			// The skipped delta stays marked pending on the conversation it will
			// be retried against; a shipped digest clears any stale marker.
			if (digestSkipped) {
				digestSkipPending.set(
					outcome.conversationId,
					compactedRotation || retryRotation
						? "rotation"
						: retryFresh || !existing?.conversationId
							? "fresh"
							: "hold",
				);
			} else if (digestShipped) {
				digestSkipPending.delete(outcome.conversationId);
			} else if (!isContinuation && gateClosedBy === "config") {
				// R2-S2: the digest is disabled by configuration for this turn: the
				// pending handoff is deliberately dropped together with the normally
				// settled window (no stale marker, no later duplicate re-ship).
				digestSkipPending.delete(outcome.conversationId);
			}
			// S1: a successful bind consumes the one-shot compaction handoff.
			deps.pendingCompactionHandoff?.delete(key);
			}
		}
		// A failed or aborted turn on the SAME conversation keeps the pre-turn
		// record: whether the prompt actually landed in agy's DB is not
		// observable from here. Keeping the watermark re-delivers the missed
		// turn in the next digest (bounded by the digest cap); advancing it
		// would starve the conversation of context it may never have received.
	}
	if (outcome.aborted) {
		finalize(stream, blocks, "aborted", "Operation aborted");
		return;
	}
	if (outcome.status === "ERROR") {
		finalize(
			stream,
			blocks,
			"error",
			outcome.error && isAuthErrorMessage(outcome.error) ? authErrorMessage() : outcome.error ?? "agy turn failed",
		);
		return;
	}
	if (notice) {
		if (notice.kind === "quota") {
			if (notice.armMemo && notice.notice.resetsIn) {
				quotaMemoArm(model.id, notice.notice.resetsIn);
			}
			deps.log?.("turn-error", { reason: "quota-exhausted", resetsIn: notice.notice.resetsIn ?? null }, "error");
		} else if (notice.kind === "auth") {
			deps.log?.("turn-error", { reason: "auth-expired" }, "error");
		} else {
			deps.log?.("turn-error", { reason: "backend-notice", notice: notice.raw }, "error");
		}
		finalize(stream, blocks, "error", notice.message);
		return;
	}
	// A parked-turn recovery settles OK with the full answer in outcome.response
	// even when the stream stalled mid-text. Emitting only when nothing had been
	// streamed discarded the recovered answer in its commonest case.
	if (outcome.response) {
		// Sum EVERY text block, not just the open one: a thought block closes the
		// text block (textIdx -> null) while its text stays on screen, so reading
		// only the open block would treat an already-streamed fragment as
		// "nothing streamed" and emit the recovered answer a second time.
		const streamed = blocks.partial.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("");
		if (outcome.response !== streamed) {
			if (outcome.response.startsWith(streamed)) {
				const missing = outcome.response.slice(streamed.length);
				if (missing) appendText(stream, blocks, missing);
			} else if (streamed === "") {
				appendText(stream, blocks, outcome.response);
			} else {
				// The recovered answer diverges from the fragment already on screen.
				// Deltas cannot be retracted, so keep the fragment and emit the
				// recovered answer as its own block instead of truncating it.
				closeText(stream, blocks);
				appendText(stream, blocks, outcome.response);
			}
		}
	}
	if (blocks.textIdx === null && blocks.thinkingIdx === null) {
		ensureTextOpen(stream, blocks);
	}
	// Context occupancy bookkeeping. The estimated transcript size is the only
	// input count that includes pi-side context agy never billed, so raise the
	// input to it — but never on top of cache reads (they are already input the
	// model saw; adding them double-counts and can push the total over the
	// window on its own).
	if (
		blocks.partial.usage.input + blocks.partial.usage.cacheRead <
		contextInputTokens
	) {
		blocks.partial.usage.input = Math.max(
			blocks.partial.usage.input,
			contextInputTokens - blocks.partial.usage.cacheRead,
		);
	}
	if (blocks.partial.usage.totalTokens < blocks.partial.usage.input + blocks.partial.usage.output) {
		blocks.partial.usage.totalTokens = blocks.partial.usage.input + blocks.partial.usage.output;
	}
	// Last line of defense: a cumulative billing total that slipped through (an
	// engine path that reports usage without the activity guard) must not reach
	// pi as occupancy. The transcript is demonstrably smaller than the window.
	const windowSize = model.contextWindow ?? 0;
	if (windowSize > 0 && blocks.partial.usage.totalTokens > windowSize && contextInputTokens < windowSize) {
		blocks.partial.usage.cacheRead = 0;
		blocks.partial.usage.input = contextInputTokens;
		blocks.partial.usage.totalTokens = contextInputTokens + blocks.partial.usage.output;
	}
	// S1 (upstream 1.13.0): multi-inference billing sums in usage.input +
	// usage.cacheRead can exceed model.contextWindow even when live occupancy
	// (totalTokens) is well under the window. Clamp before emitting stop so
	// pi-ai's isContextOverflow() Case 2 does not trigger a phantom overflow
	// compaction on a healthy turn.
	clampOverflowUsage(blocks.partial.usage, model.contextWindow);
	finalize(stream, blocks, "stop");
}

/** Build the streamSimple closure. Captures the model catalog + session store
 *  resolved at extension load. When a driver is provided, turns run on the
 *  persistent stream-json engine (config.engine selects; stream remains as
 *  fallback). */
export function createStreamSimple(
	deps: StreamSimpleDeps,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
	const { entries, store, roundTrips } = deps;

	return function streamSimple(model, context, options) {
		const stream = createAssistantMessageEventStream();
		// Fire the async turn; return the stream synchronously per pi's contract.
		// Engine selection: the latched load-time engine when the extension
		// provides one, else the per-call config read (tests). One loadConfig()
		// read per turn, shared with the session key below.
		const config = loadConfig();
		const configuredEngine = deps.engine ?? config.engine;
		const { baseId, forcedEngine } = parseModelEngine(model.id);
		const entry = entries.find((e) => e.id === baseId || e.id === model.id) ?? null;
		const agyModel = entry?.full ?? baseId;
		const supportsAcp = isAcpCapableModel(entry ?? agyModel);
		const engine = forcedEngine
			? (forcedEngine === "acp" && supportsAcp ? "acp" : "stream-json")
			: (configuredEngine === "acp" && supportsAcp ? "acp" : "stream-json");
		const selected = engine === "acp" && deps.acpDriver ? deps.acpDriver : deps.driver;
		// Plan-shaped provider turns are fail-closed on BOTH engines. ACP has
		// no plan mode at all (RC01). Stream-json is worse and probed
		// 2026-10-07: the engine WARNS that --mode plan is a no-op while
		// --disable-slash-commands is set, executes file writes even with
		// slash expansion left on (it stages a plan.md and still writes in the
		// same turn), ignores --agent toolset restrictions, and file writes
		// bypass the permission system entirely. A plan-labeled turn here is
		// write-capable, so refuse visibly instead of running false safety.
		if (config.readOnly || config.mode === "plan") {
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false };
			if (config.readOnly) {
				deps.log?.("turn-error", { reason: "readonly-refused" }, "warn");
				finalize(
					stream,
					blocks,
					"error",
					"readOnly cannot be enforced on provider turns: the agy CLI has no review-only enforcement on any path. Plan mode stages a plan and executes the write in the same turn (probed 2026-10-07, google-antigravity/antigravity-cli#1181). Enforce read-only in the host (pi tool restrictions or the approval gate), then /agy readonly off.",
				);
				return stream;
			}
			deps.log?.("turn-error", { reason: "plan-refused" }, "warn");
			finalize(
				stream,
				blocks,
				"error",
				"Plan mode cannot be enforced on provider turns: the agy CLI stages a plan and executes writes in the same turn (probed 2026-10-07, google-antigravity/antigravity-cli#1181), and the ACP engine has no plan mode (RC01). /agy mode accept-edits, and enforce review-only in the host.",
			);
			return stream;
		}
		if (selected && roundTrips) {
			// Issue #61: a live quota-reset memo fails the attempt before any agy
			// spawn, with the identical retryable wording so pi's retry
			// classification and provider failover are unchanged. Pending parks
			// bypass the memo: their toolResult continuations must reach agy to
			// resolve, or the park strands until its timeout.
			const memoReset = roundTrips.pendingIds.length === 0 ? quotaMemoRemaining(model.id) : undefined;
			if (memoReset) {
				deps.log?.("turn-error", { reason: "quota-exhausted", resetsIn: memoReset }, "error");
				const partial = newAssistant(model);
				const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false };
				finalize(
					stream,
					blocks,
					"error",
					`${quotaErrorMessage({ resetsIn: memoReset })}; restart pi to force a fresh attempt`,
				);
				return stream;
			}
			void runTurnDriver(stream, model, context, options, entries, store, {
				driver: selected,
				roundTrips,
				replay: deps.replay,
				nativeActive: deps.nativeActive,
				onNativeEvent: deps.onNativeEvent,
				roster: deps.roster,
				pendingCompactionHandoff: deps.pendingCompactionHandoff,
				// Record the engine of the driver that will ACTUALLY run: if the
				// ACP driver is absent, the config switch falls back to stream,
				// and keying the session as @acp would store a stream
				// conversationId under the wrong engine scope.
				engine: selected === deps.acpDriver ? "acp" : "stream-json",
				log: deps.log,
			});
		} else {
			// Miswired extension: no driver means no engine. Fail the turn visibly
			// instead of silently producing an empty assistant message.
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false };
			deps.log?.("turn-error", { reason: "driver-not-configured" }, "warn");
			finalize(stream, blocks, "error", "antigravity driver not configured");
		}
		return stream;
	};
}

/** Signal the start of the assistant turn exactly once. `start` is
 *  turn-level (analogous to Anthropic's message_start), not per-block  -  the
 *  per-block signals are text_start / thinking_start. */
function ensureStarted(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.started) return;
	b.started = true;
	stream.push({ type: "start", partial: b.partial });
}

/** Append a text delta (opens the block on first use). Module-level so both
 *  engines share it. */
function appendText(stream: AssistantMessageEventStream, b: BlockState, delta: string): void {
	ensureTextOpen(stream, b);
	textAt(b.partial, b.textIdx!).text += delta;
	stream.push({ type: "text_delta", contentIndex: b.textIdx!, delta, partial: b.partial });
}

/** Append a thinking delta (opens the block on first use). */
function appendThinking(stream: AssistantMessageEventStream, b: BlockState, delta: string): void {
	ensureThinkingOpen(stream, b);
	thinkingAt(b.partial, b.thinkingIdx!).thinking += delta;
	stream.push({ type: "thinking_delta", contentIndex: b.thinkingIdx!, delta, partial: b.partial });
}

/** Open the text block, closing the thinking block first if it's open. */
function ensureTextOpen(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.textIdx !== null) return;
	closeThinking(stream, b);
	ensureStarted(stream, b);
	b.partial.content.push({ type: "text", text: "" });
	b.textIdx = b.partial.content.length - 1;
	stream.push({ type: "text_start", contentIndex: b.textIdx, partial: b.partial });
}

/** Open the thinking block, closing the text block first if it's open. */
function ensureThinkingOpen(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.thinkingIdx !== null) return;
	closeText(stream, b);
	ensureStarted(stream, b);
	b.partial.content.push({ type: "thinking", thinking: "" });
	b.thinkingIdx = b.partial.content.length - 1;
	stream.push({ type: "thinking_start", contentIndex: b.thinkingIdx, partial: b.partial });
}

function closeText(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.textIdx === null) return;
	const idx = b.textIdx;
	b.textIdx = null;
	stream.push({ type: "text_end", contentIndex: idx, content: textAt(b.partial, idx).text, partial: b.partial });
}

function closeThinking(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.thinkingIdx === null) return;
	const idx = b.thinkingIdx;
	b.thinkingIdx = null;
	stream.push({ type: "thinking_end", contentIndex: idx, content: thinkingAt(b.partial, idx).thinking, partial: b.partial });
}

// Typed accessors: AssistantMessage.content is a discriminated union, but we
// always know which slot holds which block (we just pushed it). The cast is
// sound and keeps every mutation site free of scattered `as` expressions.
function textAt(p: AssistantMessage, idx: number): { type: "text"; text: string } {
	return p.content[idx] as { type: "text"; text: string };
}

function thinkingAt(p: AssistantMessage, idx: number): { type: "thinking"; thinking: string } {
	return p.content[idx] as { type: "thinking"; thinking: string };
}

/** Close any open block and push the terminal event. */
function finalize(
	stream: AssistantMessageEventStream,
	b: BlockState,
	reason: "stop" | "error" | "aborted",
	message?: string,
): void {
	closeText(stream, b);
	closeThinking(stream, b);
	if (reason === "stop") {
		b.partial.stopReason = "stop";
		stream.push({ type: "done", reason: "stop", message: b.partial });
	} else {
		b.partial.stopReason = reason;
		if (message) b.partial.errorMessage = message;
		stream.push({ type: "error", reason, error: b.partial });
	}
	stream.end();
}
