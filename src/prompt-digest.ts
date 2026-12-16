import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { DEFAULT_ACP_DIGEST_MAX_CHARS } from "./config.js";
import { redactText } from "./redact.js";

/** Extract the latest user message as a flat prompt string. agy maintains its
 *  own conversation history via --conversation, so we collapse pi's structured
 *  message to text. Returns null if the last message isn't a user message. */
export function extractUserPrompt(context: TranscriptContext): string | null {
	const last = context.messages[context.messages.length - 1];
	if (!last || last.role !== "user") return null;
	const content = last.content;
	if (typeof content === "string") return content;
	// Flatten text blocks; images ride separately via extractImages (ACP only).
	return content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim() || null;
}

/** Image blocks of the latest user message (pi-ai ImageContent: base64 data
 *  + mimeType). The ACP engine forwards them as typed content blocks; the
 *  stream-json CLI prompt is text-only, so its driver simply ignores these. */
export function extractImages(context: TranscriptContext): Array<{ data: string; mimeType: string }> {
	const last = context.messages[context.messages.length - 1];
	if (!last || last.role !== "user" || typeof last.content === "string") return [];
	return last.content
		.filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image")
		.map((b) => ({ data: b.data, mimeType: b.mimeType }));
}

/** Flatten one message's text + image blocks (pi-ai ImageContent: base64
 *  data + mimeType). The pre-#24 extraction shape, kept for the untrusted-
 *  boundary fallback and the single-message resume paths. */
export function lastMessageParts(m: Message | undefined): { text: string | null; images: Array<{ data: string; mimeType: string }> } {
	if (!m || m.role !== "user") return { text: null, images: [] };
	if (typeof m.content === "string") return { text: m.content.trim() || null, images: [] };
	const images: Array<{ data: string; mimeType: string }> = [];
	const texts: string[] = [];
	for (const b of m.content) {
		if (b.type === "text") texts.push(b.text);
		else if (b.type === "image") images.push({ data: b.data, mimeType: b.mimeType });
	}
	return { text: texts.join("\n").trim() || null, images };
}
// --- pi-side history shapes (issue #24) -------------------------------------
// pi's convertToLlm maps branch summaries and bash runs to role:"user", so a
// watermark-0 transcript can hold them as backlog inside a trailing user run.
// Neither contains COMPACTION_MARKER, so the run scan (issue #24) needs their
// shapes too (core/messages.js BRANCH_SUMMARY_PREFIX / bashExecutionToText).
export const BRANCH_SUMMARY_PREFIX = "The following is a summary of a branch";
export const BASH_RUN_PREFIX = "Ran `";

/** pi-side history shapes that can sit inside a trailing user run; a run
 *  member matching one truncates the run to the messages after it. */
export function isBacklogUserShape(text: string): boolean {
	return (
		text.includes(COMPACTION_MARKER) ||
		text.startsWith(BRANCH_SUMMARY_PREFIX) ||
		text.startsWith(BASH_RUN_PREFIX)
	);
}

/** The trailing run of role:"user" messages is the active turn: pi stacks
 *  the prompt, queued nextTurn messages, and before_agent_start notes as
 *  consecutive user messages, so reading only the LAST one dropped every
 *  earlier prompt text and image (issue #24, upstream b5e9bd3). The run is
 *  left-bounded by the validated watermark: messages at or before it belong
 *  to turns agy already saw (a failed pass never advances the watermark, so
 *  joining them could re-execute a half-run task; they stay digest/continuity
 *  context). A mismatched boundary fingerprint makes the count untrustworthy,
 *  so the run collapses to the last message - the pre-#24 behavior - instead
 *  of guessing. `texts` feeds the stream-json per-member truncation guard.
 *  A tail whose LAST message is not a user message (toolResult, assistant)
 *  is NOT a plain user run: the empty shape feeds the compaction-resume
 *  machinery unchanged. */
export function extractTrailingUserRun(
	messages: Message[],
	watermark: number,
	boundaryTrusted: boolean,
): { prompt: string | null; images: Array<{ data: string; mimeType: string }>; runStart: number; texts: string[] } {
	const last = messages.length - 1;
	const empty = { prompt: null, images: [] as Array<{ data: string; mimeType: string }>, runStart: messages.length, texts: [] as string[] };
	if (last < 0 || messages[last].role !== "user") return empty;
	if (!boundaryTrusted) {
		const only = lastMessageParts(messages[last]);
		return { prompt: only.text, images: only.images, runStart: last, texts: only.text ? [only.text] : [] };
	}
	let start = last;
	while (start > 0 && messages[start - 1].role === "user") start--;
	for (let i = start; i < messages.length; i++) {
		if (isBacklogUserShape(blocksToText(messages[i].content))) start = i + 1;
	}
	if (watermark > start) start = watermark;
	if (start > last) {
		// The stored count reaches past the run (a transcript that shrank
		// under a matching or stale boundary - pi's retry re-emits look
		// exactly like this): the pre-#24 read is the only safe one.
		const only = lastMessageParts(messages[last]);
		return { prompt: only.text, images: only.images, runStart: last, texts: only.text ? [only.text] : [] };
	}
	const texts: string[] = [];
	const images: Array<{ data: string; mimeType: string }> = [];
	for (let i = start; i <= last; i++) {
		const m = messages[i];
		if (typeof m.content === "string") {
			if (m.content.trim()) texts.push(m.content);
			continue;
		}
		for (const b of m.content) {
			if (b.type === "text") {
				if (b.text.trim()) texts.push(b.text);
			} else if (b.type === "image") {
				images.push({ data: b.data, mimeType: b.mimeType });
			}
		}
	}
	const prompt = texts.join("\n\n").trim() || null;
	return { prompt, images, runStart: start, texts };
}

// --- G1: pi-side context digest --------------------------------------------------
//
// agy keeps its OWN conversation history (resumed via --conversation), so it
// already holds every turn it produced. What it lacks is pi-side context it was
// never spawned for: pi's compaction summaries and turns handled by OTHER
// providers (or pi's own tools). pi materializes all of that into
// context.messages every turn (verified: session-manager.js -> convertToLlm),
// so we build a DELTA digest from those messages and prepend it to the prompt.
// No pi patch, no new MCP tool. See docs/PI-BRIDGE-GAPS.md (G1).

const COMPACTION_MARKER = "compacted into the following summary";

export const DIGEST_PREAMBLE =
	"[The following is context from the broader pi session that this Antigravity turn was not directly spawned for: compaction summaries and turns handled by other providers or pi's own tools. Your own prior turns are already in your conversation history. Use this for continuity only.]";

// --- pi system prompt (G10) ----------------------------------------------------
//
// pi normalizes the system prompt into the transcript every turn (read via
// getCurrentSystemPrompt): its own operating instructions
// plus every AGENTS.md/CLAUDE.md it loaded (global agent dir first, then
// ancestors). The provider used to drop it, so agy models never saw the user's
// machine-level or project-level instructions. agy has no system-prompt flag
// (verified against `agy --help`), so the only delivery path is the prompt
// text. We prepend it as a delimited block on the FIRST prompt of a fresh
// conversation only: agy keeps its own history, the block stays byte-identical
// afterwards, and agy's server-side prompt cache keeps hitting.

export const SYSTEM_PROMPT_PREAMBLE =
	"[The following is the system prompt of the pi session that spawned this conversation: operating instructions plus project context (AGENTS.md files). Apply it for this whole conversation.]";

export const SYSTEM_PROMPT_END = "[END SYSTEM PROMPT]";

/** Brief tool-priority note appended inside every system prompt block: agy
 *  runs embedded in pi, so its native interactive tools never reach the
 *  user. Equivalent Pi Bridge tools must win. Concrete clashes observed
 *  live: agy picked its native ask_question over the bridge's
 *  ask_user_question and the question never displayed; on ACP its native
 *  view_file rejects real filesystem paths (artifact sandbox), so reads of
 *  the user's machine must go through the bridge. Rides the systemPrompt
 *  gate: the note ships only when the system prompt ships. */
export const TOOL_PRIORITY_NOTE =
	"[Tool priority: this conversation runs inside pi, not as a standalone agy session; the user only sees what surfaces in pi. Native interactive tools, for example ask_question, never reach the user. When a Pi Bridge tool covers the same purpose, always use the Pi Bridge tool; for user questions use ask_user_question. Your native file tools such as view_file only read brain artifacts and reject real filesystem paths; for any path on the user's machine use the Pi Bridge tools (read, ls, grep, find, edit, execute). Delegate subagent work the same way: when pi's tool list includes a delegation tool (for example subagent, Agent, agent_spawn, agent_wait, or subagent_run), always delegate through it and never through the native invoke_subagent, run_subagent, or manage_subagents; use native ones only if no pi delegation tool is listed, because native subagents run inside agy and are invisible to pi and anything watching it. Long-running bridge calls do not fail: after ~20 seconds the bridge answers STILL RUNNING with a callId; fetch the result with bridge_poll_result and poll until it lands. For work you already know is long, prefer exec_command's session-output pattern or background agents so you keep working while it runs. Token conservation: bound tool outputs to protect token budget and avoid quota exhaustion. Always use line ranges (StartLine/EndLine) when viewing files larger than ~100 lines instead of dumping full files, and bound shell commands with head, tail, or --stat rather than printing massive logs or diffs.]";

/** Assemble the full agy prompt: system prompt block, pi-side digest, user
 *  prompt. Empty parts are dropped. Pure; exported for unit testing.
 *  Pass systemPrompt only on a fresh conversation (see runTurnDriver). */
export function buildFullPrompt(
	systemPrompt: string | undefined,
	digest: string,
	prompt: string,
): string {
	const parts: string[] = [];
	if (systemPrompt) {
		parts.push(`${SYSTEM_PROMPT_PREAMBLE}\n\n${systemPrompt}\n\n${TOOL_PRIORITY_NOTE}\n\n${SYSTEM_PROMPT_END}`);
	}
	if (digest) {
		parts.push(`${DIGEST_PREAMBLE}\n\n${digest}`);
	}
	if (prompt) {
		parts.push(prompt);
	}
	return parts.join("\n\n---\n\n");
}

/** Flatten any message content shape (string or content-block array) to text.
 *  Drops images, thinking, and tool-call blocks. */
export function blocksToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: "text"; text: string } =>
				typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
		)
		.map((b) => b.text)
		.join("\n");
}

/** A compaction summary arrives wrapped in pi's boilerplate prefix/suffix.
 *  Return just the summary body. */
function stripCompactionWrapping(t: string): string {
	const open = t.indexOf("<summary>");
	const close = t.lastIndexOf("</summary>");
	if (open >= 0 && close > open) return t.slice(open + "<summary>".length, close).trim();
	return t.trim();
}

/** Per-part body caps so one oversized entry cannot starve the delta budget
 *  (issue #25: a single >8KB tool result used to erase every earlier turn).
 *  Head+tail keeps the result's opening and its final summary/error lines. */
const TOOL_RESULT_HEAD = 800;
const TOOL_RESULT_TAIL = 300;

function capToolResultBody(t: string): string {
	if (!t) return "(no text output)";
	const overflow = t.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL;
	if (overflow <= 0) return t;
	return `${t.slice(0, TOOL_RESULT_HEAD)}\n[${overflow} chars elided]\n${t.slice(-TOOL_RESULT_TAIL)}`;
}

const TOOL_CALL_ARGS_CAP = 200;

function renderToolCalls(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const lines: string[] = [];
	for (const b of content) {
		if (typeof b !== "object" || b === null || (b as { type?: string }).type !== "toolCall") continue;
		const { name, arguments: args } = b as { name?: string; arguments?: unknown };
		let rawArgs: string;
		try {
			rawArgs = JSON.stringify(args ?? {});
		} catch {
			rawArgs = "(unserializable args)";
		}
		// Redact BEFORE capping so a secret straddling the 200-char boundary
		// cannot lose its pattern length and leak a prefix into the digest.
		let argsText = redactText(rawArgs);
		if (argsText.length > TOOL_CALL_ARGS_CAP) argsText = `${argsText.slice(0, TOOL_CALL_ARGS_CAP)}…`;
		lines.push(`[tool call: ${name ?? "?"}(${argsText})]`);
	}
	return lines.join("\n");
}

export interface DigestOptions {
	/** Provider id whose assistant turns are already in agy's own DB and so
	 *  must be skipped to avoid double-counting. Default "antigravity". */
	ownProvider?: string;
	/** Soft cap on the digest body (0 = unbounded). Default 8000. */
	maxChars?: number;
	/** Conversation binding state. bound=true (default): own-provider turns
	 *  are already in agy's resumed DB and are skipped. bound=false: the agy
	 *  conversation holds NOTHING (fresh conversation from a mid-session
	 *  model switch, an engine switch, or recreation recovery), so
	 *  own-provider turns and their tool results ship too. */
	bound?: boolean;
	/** Compaction summary identity already delivered in a previous digest
	 *  (compactionFingerprint of the stripped summary text). Index identity
	 *  is wrong: pi rebuilds post-compaction transcripts with the summary at
	 *  the front, so every compaction lands at the same index; content
	 *  identity ships a NEW summary exactly once. */
	seenSummaryId?: string;
	/** Include the trailing message in the delta window instead of reserving
	 *  it as the current user prompt. Used when resuming into a fresh
	 *  post-compaction conversation whose transcript ends in a toolResult or
	 *  assistant message. Default false. Ignored when `end` is set. */
	includeLast?: boolean;
	/** Exclusive window end. The trailing user run (issue #24) joins the
	 *  prompt, so its members must not reappear as digest continuity
	 *  context; the provider passes the run's start index here. Default:
	 *  length-1 (reserve the last message as the prompt), or length when
	 *  includeLast is set. */
	end?: number;
}

/** Soft cap on the digest body when no tighter budget applies (stream-json). */
export const DIGEST_MAX_CHARS = 8000;

/** Default cap on the ACP digest body (embeddedContext resource block).
 *  Raised from 8k to 24k after live probing showed 120k blocks ship and
 *  persist server-side cleanly; configurable via acp.digestMaxChars (#41). */
export const ACP_DIGEST_MAX_CHARS = DEFAULT_ACP_DIGEST_MAX_CHARS;

/** stream-json single-prompt silent-drop cap (issue #2, probed 2026-09-30):
 *  the CLI drops any prompt past ~25KB with SUCCESS and an empty response,
 *  and the dropped turn leaves the conversation permanently unresponsive. */
export const STREAM_JSON_PROMPT_CAP = 25_000;
/** Headroom under the cap for prompt framing. */
export const STREAM_JSON_PROMPT_MARGIN = 4_096;

/** Smallest digest budget under which the delta truncator can still mark a
 *  cut ("[truncated]" + separator + one kept byte). Below it
 *  buildContextDigest returns "" even when delta parts are pending; the
 *  provider uses this floor to tell a squeezed byte-budget skip apart from a
 *  genuinely empty delta window (S4: a skip must not consume the delta). */
export const DIGEST_TRUNCATION_FLOOR_CHARS = 13;

/** Per-engine digest cap. ACP ships the digest as an embeddedContext
 *  resource block: no prompt cap applies, so acpMaxChars (default 24k,
 *  configurable via acp.digestMaxChars) stands. On stream-json the digest
 *  rides inline in the prompt, so it must fit under the silent-drop budget
 *  alongside the user's own prompt bytes. Returns null when the budget is
 *  already exhausted (ship nothing rather than a digest that would push the
 *  turn over the drop cap). */
export function digestMaxCharsForEngine(
	engine: string,
	promptBytes: number,
	acpMaxChars: number = ACP_DIGEST_MAX_CHARS,
): number | null {
	if (engine === "acp") return acpMaxChars;
	const budget = STREAM_JSON_PROMPT_CAP - promptBytes - STREAM_JSON_PROMPT_MARGIN;
	return budget > 0 ? Math.min(DIGEST_MAX_CHARS, budget) : null;
}

/** role:timestamp fingerprint of the message a watermark points at (the
 *  digest boundary). A transcript mutated under the stored count (/tree,
 *  /fork, per-call context-hook rewrites) changes the boundary message, so a
 *  stored fingerprint that no longer matches invalidates the delta window
 *  and the digest falls back to the full delta. */
export function boundaryFingerprint(m: Message | undefined): string | undefined {
	return m ? `${m.role}:${m.timestamp}` : undefined;
}

/** Index of the most recent compaction summary in the transcript, -1 if none. */
export function findLastCompactionIdx(messages: Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "user") continue;
		if (blocksToText(m.content).includes(COMPACTION_MARKER)) return i;
	}
	return -1;
}

/** Content identity of a compaction summary message (length + FNV-1a of the
 *  stripped text). pi puts every post-compaction summary at the transcript
 *  front, so index identity would swallow the second compaction; this id
 *  ships a new summary exactly once. */
export function compactionFingerprint(m: Message): string {
	const text = stripCompactionWrapping(blocksToText(m.content));
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** Structured result of building a context digest, exposing the delta window
 *  span and oldest delivered message index for telemetry and diagnostics. */
export interface DigestResult {
	/** Digest body, "" when nothing rendered. */
	text: string;
	/** First index of the delta window (after clamp adjustments). */
	windowStart: number;
	/** Exclusive window end (run extraction boundary). */
	windowEnd: number;
	/** Oldest message index whose content is actually in the digest.
	 *  == windowStart when the whole window rendered; == windowEnd when
	 *  nothing fit; in between when the budget cut old turns. */
	deliveredFrom: number;
}

/** Build a delta digest of pi-side context agy was not spawned for: the most
 *  recent undelivered compaction summary plus turns since the watermark that
 *  were not produced by this provider (in bound mode). Pure: no I/O.
 *  Exported for unit testing.
 *
 *  Delta, not replay: in bound mode skip our own assistant turns
 *  (provider === ownProvider) - they are already in agy's resumed DB. In
 *  fresh mode (bound: false) the conversation holds nothing, so own turns
 *  ship too.
 *
 *  Compaction-aware reset: a compaction can shrink the transcript below the
 *  stored watermark, which would empty the delta window and silently drop
 *  every post-compaction turn. The window instead restarts after the
 *  compaction, and the summary itself ships exactly once (tracked by
 *  seenSummaryId, content-keyed) to keep steady-state prompts byte-stable.
 *
 *  Fidelity note: assistant turns render their text blocks plus tool-call
 *  summaries (`[tool call: name(args)]`, args redacted and capped); thinking
 *  blocks are dropped. Tool results are capped per part (head+tail with
 *  elision marker) so one large output cannot starve earlier turns. */
export function buildContextDigestResult(
	messages: Message[],
	watermark: number,
	opts: DigestOptions = {},
): DigestResult {
	const own = opts.ownProvider ?? "antigravity";
	const maxChars = opts.maxChars ?? DIGEST_MAX_CHARS;
	if (messages.length === 0) {
		return { text: "", windowStart: 0, windowEnd: 0, deliveredFrom: 0 };
	}

	const deltaParts: string[] = [];
	// Message index each delta part was rendered from: the budget cut has to
	// report which messages actually shipped, not just how many parts.
	const partIdx: number[] = [];

	// 1. Compaction summary (never in agy's DB, so always high-value), but
	//    only when THIS summary has not shipped in a previous digest.
	const compactionIdx = findLastCompactionIdx(messages);
	let summaryPart: string | null = null;
	if (compactionIdx >= 0) {
		const summaryMessage = messages[compactionIdx];
		if (compactionFingerprint(summaryMessage) !== opts.seenSummaryId) {
			summaryPart = `[pi compaction summary]\n${stripCompactionWrapping(blocksToText(summaryMessage.content))}`;
		}
	}

	// 2. Delta window. Two stale-watermark shapes both clamp to after the
	//    compaction: a watermark below it (pre-compaction history is dropped
	//    or summarized) and a watermark above the transcript (the compaction
	//    shrank the list under the stored count; without the clamp the window
	//    would be empty and every post-compaction turn silently dropped).
	//    Without a compaction, a watermark above the transcript (branch/prune
	//    without a marker) falls back to the full delta.
	let start = Math.max(0, Math.floor(watermark));
	if (compactionIdx >= 0) {
		if (start < compactionIdx + 1 || watermark > messages.length) start = compactionIdx + 1;
	} else if (watermark > messages.length) {
		start = 0;
	}
	const end =
		opts.end !== undefined
			? opts.end
			: opts.includeLast
				? messages.length
				: Math.max(0, messages.length - 1);
	for (let i = start; i < end; i++) {
		const m = messages[i];
		if (m.role === "assistant") {
			if (opts.bound !== false && m.provider === own) continue; // our own turn: already in agy's DB
			const t = [blocksToText(m.content).trim(), renderToolCalls(m.content)].filter(Boolean).join("\n");
			if (!t) continue;
			deltaParts.push(`[assistant turn from ${m.provider}]\n${t}`);
			partIdx.push(i);
		} else if (m.role === "user") {
			const t = blocksToText(m.content);
			if (t.includes(COMPACTION_MARKER)) continue; // delivered as the summary part
			if (!t.trim()) continue;
			deltaParts.push(`[earlier user message]\n${t}`);
			partIdx.push(i);
		} else if (m.role === "toolResult") {
			const t = blocksToText(m.content).trim();
			deltaParts.push(
				`[tool result: ${m.toolName}${m.isError ? " (error)" : ""}]\n${capToolResultBody(t)}`,
			);
			partIdx.push(i);
		}
	}

	// Assemble. The compaction summary is clamped to the budget (head kept:
	// a summary reads top-down, and an oversized one must not push a
	// stream-json turn over the silent-drop cap). The DELTA is truncated from
	// the newest end backward when over budget: recent context matters more
	// for continuity than older detail, so drop the oldest delta first. If
	// even the newest single item exceeds the budget, keep its tail slice.
	const SEP = "\n\n";
	const MARKER = "[truncated]";
	if (summaryPart && maxChars > 0 && summaryPart.length > maxChars) {
		const room = Math.max(0, maxChars - MARKER.length - 1);
		summaryPart = `${summaryPart.slice(0, room)}\n${MARKER}`;
	}
	let delta = deltaParts.join(SEP);
	let oldestKept = partIdx.length > 0 ? partIdx[0] : end;
	if (maxChars > 0) {
		const budget = Math.max(0, maxChars - (summaryPart ? summaryPart.length + SEP.length : 0));
		if (delta.length > budget) {
			const kept: string[] = [];
			let used = 0;
			oldestKept = end;
			for (let i = deltaParts.length - 1; i >= 0; i--) {
				const cost = deltaParts[i].length + (kept.length > 0 ? SEP.length : 0);
				if (used + cost > budget) break;
				kept.unshift(deltaParts[i]);
				oldestKept = partIdx[i];
				used += cost;
			}
			if (kept.length > 0) {
				delta = `${MARKER}\n${kept.join(SEP)}`;
			} else {
				const room = Math.max(0, budget - MARKER.length - 1);
				delta = room > 0 ? `${MARKER}\n${deltaParts[deltaParts.length - 1].slice(-room)}` : "";
			}
		}
	}

	const text = [summaryPart, delta]
		.filter((s): s is string => typeof s === "string" && s.length > 0)
		.join(SEP);
	return { text, windowStart: start, windowEnd: end, deliveredFrom: text ? oldestKept : end };
}

export function buildContextDigest(
	messages: Message[],
	watermark: number,
	opts: DigestOptions = {},
): string {
	return buildContextDigestResult(messages, watermark, opts).text;
}
