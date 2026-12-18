// Antigravity Bridge - Pi extension entry point.
//
// Registers the `antigravity` provider and the `/agy` command. A turn reaches
// Google Antigravity through one of two engines, chosen by the model id:
//
//   -acp   Google's official ACP server over JSON-RPC (images, native cards)
//   -cli   the stream-json `agy` CLI
//
// Pi's own tools reach the model over a localhost MCP server
// (src/mcp-server.ts) guarded by a per-session bearer token, so tool calls land
// as real Pi cards instead of prose in the transcript. Long calls escalate to a
// poll handle rather than blocking the turn, and a gated approval can park a
// mutating native `agy` tool as a shadow Pi tool until the human answers.
//
// This file is wiring only: provider registration, the command surface, the
// session hooks and the tool bridge. The engines live in src/driver.ts and
// src/acp/driver.ts; behaviour belongs in src/. Config persists to
// ~/.pi/agent/antigravity-bridge/config.json.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionUIContext,
	createBashToolDefinition,
	createEditToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	entriesFromRaw,
	expandAgyModels,
	FALLBACK_MODELS,
	isAcpCapableModel,
	loadModelCatalogRaw,
	parseModelEngine,
	refreshCatalogRaw,
	toPiModel,
	toRegistrationModel,
	type AgyModelEntry,
} from "./models.js";
import { acpLoginPending, registerAgyCommand } from "./commands.js";
import { hasAntigravityAuthMetadata } from "./auth-state.js";
import { collectNativeFileOps } from "./native-fileops.js";
import { preemptParkedTurnForCompaction } from "./compaction-preempt.js";
import { captureUiSink, notifySafely, setStatusSafely, type UiSink } from "./session-ui.js";
import { AUTH_URL_FILE_HINT, detectAuthEnvironment, tunnelCommand } from "./acp/auth-guide.js";
import {
	APPROVAL_PARK_MS,
	POLL_TOOL_NAME,
	ToolRoundTrips,
	WrapperReplay,
	createStreamSimple,
	defaultEscalateAfterMs,
	formatEscalatedAck,
	formatPollAnswer,
	type NativeDisplayEvent,
} from "./provider.js";
import { PollRunFolder, type PollRunData } from "./poll-fold.js";
import {
	createShadowTool,
	stripMarkerFields,
	type AnyToolDefinition,
	type GatePolicy,
} from "./approval-gate.js";
import { detectPermissionGateExtensions, resolveGateMode } from "./approval-detect.js";
import { hookScriptSource, removeGateHooks, stageGateHooks, sweepWorkspaceGateGroups } from "./approval-hook.js";
import { StreamDriver } from "./driver.js";
import { AcpDriver } from "./acp/driver.js";
import { runAcpAuth } from "./acp/auth.js";
import { setAuthInvalidatedHook } from "./acp/connection.js";
import { setupAuthUrlCapture } from "./acp/browser-capture.js";
import { clearAcpAuthVerified, ensureAcpReady, inspectAcpSetup, resolveInstalledBinary } from "./acp/setup.js";
import { checkAcpUpdate } from "./acp/update.js";
import type { TurnDriver, TurnOutcome } from "./driver-types.js";
import { configWarningsMessage, loadConfig, logsDir, MAX_TURN_CAP_MIN, migrateStaleDigestDefault, parseCapMinutes, saveConfig, type AgyMode, type BridgeTools, type Engine, type ThinkingTier } from "./config.js";
import { agyMissingMessage, isAgyInstalled } from "./engine-picker.js";
import { checkAgyCliVersion, describeAgyVersionCheck, MIN_AGY_VERSION, agyVersionVerdict } from "./agy-version.js";
import { isValidAgyAgentName, listAgyAgents } from "./agents.js";
import { formatSubagentRoster, SubagentRoster } from "./subagent-roster.js";
import { spawn } from "node:child_process";
import { fetchAgyQuota, formatAgyQuotaReport } from "./usage.js";
import { registerAntigravityUsageSource } from "./usage-source.js";
import { artifactOpenCommand, listAgyArtifacts } from "./artifacts.js";
import { showArtifactsBrowser } from "./artifacts-ui.js";
import { listAgyTasks, tailAgyTaskLog } from "./tasks.js";
import { showTasksBrowser } from "./tasks-ui.js";
import { agyConversationDir } from "./agy-paths.js";
import { createDailyLogger, type DailyLogger } from "./daily-log.js";
import { engineSettingsPaths, ensureSendImmediately } from "./engine-settings.js";
import { registerAskAntigravityTool, toolModelsFromRaw } from "./ask-tool.js";
import { registerWebTools } from "./web-tools.js";
import { bridgeMcpConfigDir, TOKEN_HEADER } from "./mcp-server.js";
import {
	registerBridgeServer,
	healBridgeSuppression,
	sweepStaleBridgeServers,
} from "./mcp-registration.js";
import {
	approvalHookScriptPath,
	bridgeRealm,
	liveSessionId,
	type BridgeEndpoint,
	type RealmSession,
} from "./runtime.js";
import {
	ACTIVATE_SKILL_TOOL_NAME,
	activateSkillSchema,
	catalogSummary,
	findSkillByName,
	readSkillBody,
	scanSkills,
	type SkillLite,
} from "./skills.js";
import { mapAgyToolToNative } from "./native-tools.js";
import { bridgedPiTools } from "./bridge-catalog.js";
import { Type } from "typebox";
import { patchStatus, restorePatch } from "./patch-cleanup.js";
import { withDialogLock } from "./dialog-lock.js";
import { installProcessCleanup, signalExitCode } from "./process-cleanup.js";
import { distinctLabels } from "./permission-labels.js";

// The server disowning our verified marker (-32000 anywhere: turn, session
// new/load, cancel) must drop it, or ensureAcpReady keeps reporting a login
// that no longer exists. Wire once at load; the hook is a no-op until set.
setAuthInvalidatedHook(() => clearAcpAuthVerified());

function resolveAgyBinary(): string {
	return process.env.AGY_BIN || "agy";
}

/** Surface parse fallbacks from config.json where they happen: a hand editor
 *  never runs /agy (issue #23). Warn surface mirrors our other startup
 *  warnings: toast through the captured sink, stderr when headless. */
export function notifyConfigWarnings(ui: UiSink): void {
	const warnings = loadConfig().parseWarnings;
	if (!warnings?.length) return;
	const msg = configWarningsMessage(warnings);
	if (!ui.notify(msg, "warning")) console.error(`[antigravity-bridge] ${msg}`);
}

export default async function (pi: ExtensionAPI): Promise<void> {
	// Per-factory UI reference so child session_shutdown never clears the
	// parent's UI context. Both session_start/log sinks and registerAgyCommand
	// update this closure-scoped reference.
	let activeUi: ExtensionUIContext | null = null;
	// Claim the AskAntigravity tool for this process. pi-ask-antigravity (if also
	// installed) checks this in-process flag OR the bridge's package.json on disk
	// and defers. See that extension's isBridgeInstalled().
	(globalThis as Record<symbol, unknown>)[Symbol.for("pi-antigravity-bridge:active")] = true;

	const binary = resolveAgyBinary();

	// Discover once at load. Failure is non-fatal: FALLBACK_MODELS keeps the
	// picker populated so the user gets a clear runtime error from agy rather
	// than an empty model list. /reload re-runs this and refreshes after an
	// `agy update`.
	// loadModelCatalogRaw serves a short-TTL cache (~/.pi/agent/antigravity-bridge/
	// models-cache.json) so reloads are instant and only re-spawn in the
	// background when stale. Derive both catalogs from the same raw text
	// (provider's slugified Gemini entries + the tool's family/version/tier
	// entries).
	const raw = await loadModelCatalogRaw(binary);
	const discovered = entriesFromRaw(raw);
	const toolModels = toolModelsFromRaw(raw);
	const usingFallback = discovered.length === 0;
	const entries: AgyModelEntry[] = usingFallback ? FALLBACK_MODELS : discovered;
	// Engine latched at load: /agy engine takes effect on the next pi start
	// (documented). Everything below resolves from THIS value - per-call
	// config reads would let a mid-session flip leave ToolRoundTrips,
	// kickIdle, and reentry pointing at the other engine (round-7 finding).
	const engine: Engine = loadConfig().engine;
	// Register models with explicit engine variants:
	// - ACP-capable models (Gemini) appear as both -acp and -cli variants
	// - Non-ACP models (Claude, GPT) appear as -cli variants
	const models = expandAgyModels(entries);

	// failAll reasons the bridge treats as routine (turn end / shutdown
	// sweep), not faults. Shared by the emitters below and the mcpLog
	// classifier so the substring match cannot drift from the text.
	const FAIL_REASON_TURN_END = "antigravity turn ended with an unresolved pi tool call";
	const FAIL_REASON_SHUTDOWN = "antigravity session shut down";

	// Daily file log: every sink below feeds ~/.pi/agent/
	// antigravity-bridge/logs/<YYYY-MM-DD>.ndjson (see
	// src/daily-log.ts). Fire-and-forget, secrets redacted, old days pruned.
	// Support flow: "attach the last days' files from that dir".
	const fileLog = createDailyLogger({ dir: logsDir() });
	// Warn tier = user-facing: the default file log keeps ONLY errors (zero
	// routine disk traffic), so a warn that never reaches the UI is lost.
	// Every warn toasts here instead; AGY_DEBUG=1 restores the full file
	// trail. Silent exceptions: deliberate aborts (pi already shows
	// "Operation aborted") and connection exits (the turn's own error block
	// carries real crashes). call-tool-fail needs no exclusion here: its tier
	// is debug or error, never warn. No UI (headless): warn text falls back
	// to stderr.
	const rawFileLog = fileLog.log.bind(fileLog);
	fileLog.log = (event, data, level) => {
		rawFileLog(event, data, level);
		if (level !== "warn") return;
		if (event.startsWith("abort:") || event === "connection-exited" || event === "turn-end") return;
		const d = (data ?? {}) as Record<string, unknown>;
		let text: string;
		if (event === "round-trip-fail") {
			text = `Bridge tool call failed: ${String(d.name ?? "tool")} (${String(d.reason ?? "unknown")})`;
		} else if (event.startsWith("stall:")) {
			text = "Antigravity stalled with no output; the turn was stopped";
		} else if (event.startsWith("timeout:")) {
			text = "Antigravity turn timed out";
		} else if (event.startsWith("exit:") && event !== "exit:0") {
			text = "Antigravity process exited unexpectedly";
		} else if (event === "turn-error") {
			text = `Antigravity turn issue: ${String(d.reason ?? "unknown")}`;
		} else {
			text = `Antigravity warning: ${event}`;
		}
		if (!activeUi) console.error(`[antigravity-bridge] ${text}`);
		else notifySafely(activeUi, text, "warning");
	};
	fileLog.log(
		"extension-load",
		{ engine, models: models.length, fallback: usingFallback, bridge: loadConfig().bridgeTools, askTool: loadConfig().askTool, webTools: loadConfig().webTools },
		"info",
	);

	const realm = bridgeRealm();
	const store = realm.store;
	// Antigravity buffers user input until the turn ends unless its own settings
	// say otherwise, and Pi sends interactive input mid-turn. Additive and atomic:
	// an explicit user value, or a file we cannot parse, is left alone.
	for (const settingsPath of engineSettingsPaths()) {
		const outcome = ensureSendImmediately(settingsPath);
		if (outcome !== "already-set") fileLog.log("engine-settings", { path: settingsPath, outcome }, "debug");
	}
	// MCP bridge handle, declared early: the ACP engine reads the bridge port
	// at session/new / session/load time.
	let mcpHandle: BridgeEndpoint | null = null;
	let currentSessionManager: unknown;
	let lastConversationId: string | undefined;
	let realmSession: RealmSession | null = null;
	// Session-only visibility overrides; never change either application's MCP config.
	const hiddenBridgeTools = new Set<string>();
	const getBridgeTools = () => bridgedPiTools(pi.getAllTools(), pi.getActiveTools(), loadConfig().bridgeTools, hiddenBridgeTools);
	// ACP self-heal runs once per process (session_start re-fires on /reload;
	// a ready setup is two file stats, so re-running is harmless anyway).
	let acpSelfHealRan = false;
	// One registry check per process, only for users who already run ACP: the
	// notice is worth a line, never a background download.
	let acpUpdateNoticeChecked = false;
	// Warn-once-per-process flags for the missing-agy-CLI toast, the
	// too-old-agy version gate (both stream-json), and the soft login hint.
	let agyMissingWarned = false;
	let agyVersionWarned = false;
	let agyAuthHintWarned = false;
	// One-time digest-default migration guard (issue #25): runs once per factory.
	let digestMigrationRan = false;
	// OAuth URL capture: the server hands the login URL only to the
	// browser-open call (nothing on stdio), so a BROWSER wrapper records it
	// and the driver logs it as "auth-url". Local users keep the automatic
	// browser open; over SSH the URL surfaces for copy-paste with the
	// port-forward command.
	const authCapture = setupAuthUrlCapture();
	if (!authCapture && process.platform !== "win32") {
		// Rare (unwritable data dir). Surfacing the diagnostic: without it,
		// login URLs would silently stop appearing on headless boxes.
		console.error("[antigravity-bridge] OAuth URL capture unavailable; login URL surfacing is off (setup failed).");
	}
	// Two turn engines behind one contract (plan §9): the official ACP
	// server (default for new installs) and the stream-json `agy` CLI
	// (fallback). Neither spawns anything until its first turn.
	// ACP log routing: only genuine failures reach stderr. Routine lifecycle
	// (driver-created, spawn, session-new, ...) stays in the driver's
	// #lifecycle ring buffer, visible via /agy doctor. An unfiltered sink fired
	// console.error at extension load ("driver-created"), before any UI exists,
	// and leaked raw driver lines into the terminal on every startup.
	const acpFailures = new Set([
		"start-failed", "spawn-error", "parse-error", "write-failed",
		"mode-apply-failed", "timeout", "stall", "auth-required",
		"session-load-failed-creating-fresh", "connection-exited", "cancel-failed",
		"unsupported-server-request",
	]);
	const streamDriver = new StreamDriver();
	// Mirror the stream driver's lifecycle ring into the daily file log
	// (spawn/exit/abort/stall/recycle). The ACP driver reaches the same file
	// through acpLog below.
	streamDriver.log = (msg, data) => {
		// Level classification mirrors acpLog's failure set: stalls, aborts,
		// timeouts and nonzero exits are the "what broke" greps (warn);
		// turn-start is the per-turn skeleton (info); everything else is
		// verbose-only (debug, needs AGY_DEBUG).
		const failed =
			msg.startsWith("timeout:") ||
			msg.startsWith("stall:") ||
			msg.startsWith("abort:") ||
			(msg.startsWith("exit:") && msg !== "exit:0");
		const level = failed ? "warn" : msg === "turn-start" ? "info" : "debug";
		fileLog.log(msg, data, level);
	};
	// Shared ACP log sink (driver turns AND /agy auth): the login URL event
	// toasts so SSH users can copy it; genuine failures reach stderr.
	const acpLog = (msg: string, data?: unknown): void => {
		// The daily file log gets EVERY driver event (auth-url stripped of its
		// query string - it carries one-time login state); the filters below
		// only decide what reaches the user.
		const fileData =
			msg === "auth-url"
				? { port: (data as { port?: number | null } | undefined)?.port ?? null, url: String((data as { url?: string } | undefined)?.url ?? "").split("?")[0] }
				: data;
		// Failures warn; turn-start + auth-url are the always-on skeleton;
		// routine per-event lifecycle (spawn, session-load, unparked, ...) is
		// verbose-only. Deliberate teardown exits (Esc abort kill, shutdown,
		// idle recycle) demote to debug: routine, and the warn tier stays the
		// "what broke" grep.
		const expectedExit =
			msg === "connection-exited" &&
			(data as { expected?: boolean } | undefined)?.expected === true;
		const level = expectedExit
			? "debug"
			: acpFailures.has(msg)
				? "warn"
				: msg === "turn-start" || msg === "auth-url"
					? "info"
					: "debug";
		fileLog.log(msg, fileData, level);
		if (msg === "auth-url") {
			const { url, port } = (data ?? {}) as { url?: string; port?: number | null };
			if (!url) return;
			// Blank lines fence the URL off from the rest of the text: it is long
			// and wraps, so separation keeps it readable and copyable.
			const parts = ["Google sign-in URL for the ACP engine:", "", url];
			if (port) {
				parts.push(
					"",
					"On another machine? Forward the loopback port before the page redirects:",
					`  ${tunnelCommand(port, detectAuthEnvironment())}`,
					"",
					`Lost this message? The URL is also saved in ${AUTH_URL_FILE_HINT} (rerun /agy auth for a fresh one).`,
				);
			}
			const text = parts.join("\n");
			if (!activeUi) console.error(`[antigravity-bridge acp] ${text}`);
			else notifySafely(activeUi, text, "warning");
			return;
		}
		if (!acpFailures.has(msg)) return;
		// Console noise is gone: warns toast through the fileLog wrapper (with
		// a stderr fallback when no UI exists), and raw tails stay in the file
		// log behind AGY_DEBUG.
	};
	const acpDriver = new AcpDriver({
		// Resolved per connection: the setup flow can install the binary and
		// update acp.bin mid-session; the next turn picks it up (no restart).
		bin: () => loadConfig().acp.bin,
		// Resolved per turn: /agy and AGY_USAGE_ESTIMATE changes apply without
		// a restart. Without this the driver defaults to "estimate" and the
		// config knob (incl. "off") is dead.
		usageEstimate: () => loadConfig().acp.usageEstimate,
		// ACP request_permission parity with the approval gate: skipPermissions
		// turns auto-allow in the driver; approvals.mode allow short-circuits
		// to the same synchronous allow; everything else opens a dialog (esc
		// and headless deny fail-closed) under the shared dialog lock.
		permissionPolicy: () => (loadConfig().approvals.mode === "allow" ? "auto" : "deny"),
		gateActive: () => resolveGateMode(loadConfig().approvals.gateMode, detectPermissionGateExtensions()) !== "off",
		onPermissionRequest: async (req, ctx) => {
			if (loadConfig().approvals.mode === "allow") return req.options.find((o) => o.kind?.startsWith("allow"))?.optionId;
			const ui = activeUi;
			if (loadConfig().approvals.mode === "deny" || !ui) return undefined;
			return await withDialogLock(async () => {
				const labels = distinctLabels(req.options.map((o, i) => o.name ?? o.kind ?? o.optionId ?? `option ${i + 1}`));
				const title = req.toolCall?.title ? `agy requests: ${req.toolCall.title}` : "agy requests permission";
				// signal/timeout mirror the park budget: when the JSON-RPC reply is
				// already settled the dialog must close instead of lingering as a
				// zombie that still holds the cross-extension dialog lock (S8).
				const picked = await ui.select(title, labels, {
					signal: ctx?.signal,
					timeout: ctx?.timeoutMs,
				});
				if (picked === undefined) return undefined;
				const idx = labels.indexOf(picked);
				return idx >= 0 ? (req.options[idx]?.optionId ?? undefined) : undefined;
			});
		},
		...(authCapture ? { extraEnv: authCapture.browserEnv, authUrlFile: authCapture.file } : {}),
		log: acpLog,
		mcpServers: () => {
			const handle = mcpHandle;
			if (!handle) return [];
			// The bridge 403s any request without the shared-secret header; the
			// stream engine carries it via mcp_config.json, ACP via headers[].
			return [
				{
					name: "pi-bridge",
					type: "http",
					url: `http://127.0.0.1:${handle.port}/mcp`,
					headers: [{ name: TOKEN_HEADER, value: handle.token }],
				},
			];
		},
	});
	// The active engine driver is resolved dynamically: whichever driver currently has
	// an active turn handle owns tool round-trips (crucial when Claude turns run on
	// streamDriver while global engine is acp). Falls back to the latched engine driver.
	const activeDriver = (): TurnDriver =>
		streamDriver.activeHandle ? streamDriver : acpDriver.activeHandle ? acpDriver : engine === "acp" ? acpDriver : streamDriver;
	// The provider's stream-json slot gets the STREAM driver explicitly - never
	// activeDriver(), or a load-time acp engine would make deps.driver and
	// deps.acpDriver the same object and break the engine identity check.
	const driver = streamDriver;
	// The no-patch pi-tool round-trip store: the MCP bridge parks calls here;
	// the provider emits them as real pi toolUse turns and completes them from
	// the next call's toolResult.
	const roundTrips = new ToolRoundTrips(
		activeDriver,
		(s, d, level) =>
			fileLog.log(
				s,
				d,
				level ?? (s === "round-trip-fail" ? "warn" : "debug"),
			),
		// Delegation tools hold the sync window 120s (issue #6); config adds
		// extra long-running names, re-read per call so edits apply live.
		{ escalateAfterMs: (name) => defaultEscalateAfterMs(name, loadConfig().escalateLongTools) },
	);
	const replay = new WrapperReplay();
	// Subagent roster: folded from every driver activity (both engines) via
	// the provider; /agy subagents renders it. In-memory, process-lifetime.
	const roster = new SubagentRoster();
	// ACP tool activity is display-only: durable Pi entries with native-looking
	// titles and optional diffs. Registered unconditionally so ACP model turns can render.
	pi.registerEntryRenderer<NativeDisplayEvent>("agy-native-event", (entry, { expanded }, theme) => {
			const event = entry.data;
			// Collapsed detail: most-specific signal wins (path, command, agy's own
			// display text). The name is NOT a fallback here - it rendered "ls ls"
			// duplication whenever the event carried neither path nor command.
			const firstLine = (value: string | undefined): string | undefined => value?.split(/\r?\n/, 1)[0].trim() || undefined;
			const detail = event?.path ? path.basename(event.path) : firstLine(event?.query) ?? firstLine(event?.command) ?? firstLine(event?.output);
			const status = event?.status === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
			const lines = [`${status} ${theme.fg("toolTitle", event?.name ?? "Antigravity")}${detail ? ` ${theme.fg("muted", detail.slice(0, 160))}` : ""}`];
			if (expanded) {
				if (event?.path) lines.push(theme.fg("dim", event.path));
				if (event?.diff) {
					for (const line of event.diff.split("\n")) {
						const color = line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext";
						lines.push(theme.fg(color, line));
					}
				}
				if (event?.output && (!event.diff || event.status === "failed")) lines.push(theme.fg("toolOutput", event.output));
			}
			return new Text(lines.join("\n"), 0, 0);
		});
		// Collapsed poll runs: one ♊︎-marked counted line per consecutive poll
		// burst instead of one entry per poll.
		pi.registerEntryRenderer<PollRunData>("agy-poll-run", (entry, { expanded }, theme) => {
			const run = entry.data;
			const count = run?.count ?? 0;
			const label = `Poll ${run?.target ?? "bridge call"} (x${count}${run?.state === "failed" ? ", failed" : ""})`;
			const lines = [`♊︎ ${theme.fg("toolTitle", POLL_TOOL_NAME)} ${theme.fg("muted", label)}`];
			if (expanded && run) {
				const time = (iso: string): string => new Date(iso).toLocaleTimeString();
				lines.push(theme.fg("dim", `${count} ${count === 1 ? "poll" : "polls"}, ${time(run.firstAt)} → ${time(run.lastAt)}`));
			}
			return new Text(lines.join("\n"), 0, 0);
	});
	let pendingNativeTools = 0;
	const pollRuns = new PollRunFolder();
	const closePollRun = (): void => {
		const settled = pollRuns.flush();
		if (settled) pi.appendEntry<PollRunData>("agy-poll-run", settled);
		setDimStatus("agy-poll", undefined);
	};
	// Footer statuses render muted, matching pi-hostname's dim treatment.
	const setDimStatus = (key: string, text: string | undefined): void => {
		const ui = activeUi;
		if (!ui) return;
		ui.setStatus(key, text === undefined ? undefined : ui.theme.fg("dim", text));
	};
	const onNativeEvent = (event: NativeDisplayEvent): void => {
		// Polls are bridge-local (never get a genuine Pi card); the mcpServer
		// tag is unreliable on these frames, so the tool name discriminates.
		if (event.name === POLL_TOOL_NAME) {
			const view = event.callId ? roundTrips.poll(event.callId) : undefined;
			const switched = pollRuns.add(view?.name ?? "unknown call", view?.state ?? "running", new Date());
			if (switched) pi.appendEntry<PollRunData>("agy-poll-run", switched);
			const open = pollRuns.open;
			setDimStatus("agy-poll", open ? `♊︎ bridge_poll_result → ${open.target} (x${open.count})` : undefined);
			return;
		}
		closePollRun();
		if (event.mcpServer === "pi-bridge") return;
		// MCP calls through our own pi-bridge already have genuine Pi tool cards;
		// only native Antigravity / other MCP events need display-only entries.
		if (event.status === "started") {
			pendingNativeTools++;
			setDimStatus("agy-native", `agy ${event.name}… (${pendingNativeTools})`);
			return;
		}
		pendingNativeTools = Math.max(0, pendingNativeTools - 1);
		if (pendingNativeTools === 0) setStatusSafely(activeUi, "agy-native", undefined);
		// Bound persisted session size; the ACP result and diff may be megabytes.
		// path stays whole: the compaction fileOps (#32) fold it verbatim.
		pi.appendEntry<NativeDisplayEvent>("agy-native-event", {
			...event,
			output: event.output?.slice(0, 4000),
			diff: event.diff?.slice(0, 12000),
			command: event.command?.slice(0, 500),
			query: event.query?.slice(0, 500),
		});
	};
	// Native re-exec only emits for builtins actually active in the session;
	// anything else (or an unknown name) falls back to the wrapper card.
	const nativeActive = (name: string): boolean => {
		try {
			return pi.getActiveTools().includes(name);
		} catch {
			return false;
		}
	};
	// A settled turn cannot answer its parked calls; the driver never sees
	// ToolRoundTrips, so the provider bridges the two here (both engines).
	// The file log records the outcome first: ERROR/aborted turns are the
	// single most useful support signal.
	const onTurnEnd = (outcome: TurnOutcome) => {
		fileLog.log(
			"turn-end",
			// Error text can embed the child's stderr tail; cap it in line with
			// the ACP driver's 200-char stderr slices.
			{ status: outcome.status, error: outcome.error?.slice(0, 500), aborted: outcome.aborted },
			outcome.status === "OK" ? "info" : "warn",
		);
		roundTrips.failAll(FAIL_REASON_TURN_END);
		// Closes a poll run that no display event flushed.
		closePollRun();
		// Stamp live escalations with the ended turn's conversation: the park
		// pass returns before the provider's store.set, so a first-turn park
		// has no other record of where its result must be re-delivered.
		if (outcome.conversationId) {
			lastConversationId = outcome.conversationId;
			roundTrips.stampConversation(outcome.conversationId);
		}
	};
	streamDriver.onTurnEnd = onTurnEnd;
	acpDriver.onTurnEnd = onTurnEnd;
	// Pi's normal footer receives the incremental usage above. Mark the
	// numbers as estimates in the status area too; ACP currently drops the
	// SDK's exact usage metadata before it reaches the client.
	{
		let lastUsageStatus = "";
		pi.on("message_update", (event, ctx) => {
			if (!ctx.hasUI || event.message.role !== "assistant" || event.message.provider !== "antigravity" || loadConfig().acp.usageEstimate === "off") return;
			const { input, output } = event.message.usage;
			const { forcedEngine } = parseModelEngine(event.message.model);
			const isAcp = forcedEngine === "acp" || (!forcedEngine && isAcpCapableModel(event.message.model));
			const label = isAcp ? "ACP ≈" : "agy ≈";
			const status = ctx.ui.theme.fg("dim", `${label} ${input} in / ${output} out`);
			if (status !== lastUsageStatus) {
				lastUsageStatus = status;
				ctx.ui.setStatus("agy-usage", status);
			}
		});
		const clearUsageStatus = (_event: unknown, ctx: { hasUI: boolean; ui: ExtensionUIContext }) => {
			lastUsageStatus = "";
			if (ctx.hasUI) ctx.ui.setStatus("agy-usage", undefined);
		};
		pi.on("agent_end", (event, ctx) => {
			clearUsageStatus(event, ctx);
			pendingNativeTools = 0;
			closePollRun();
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});
		pi.on("session_shutdown", (event, ctx) => {
			clearUsageStatus(event, ctx);
			pendingNativeTools = 0;
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});
	}
	const streamSimple = createStreamSimple({
		entries,
		store,
		driver,
		acpDriver,
		roundTrips,
		replay,
		nativeActive,
		onNativeEvent,
		roster,
		engine,
		log: fileLog.log.bind(fileLog),
	});

	const joinRealm = () =>
		realm.join({
			sessionId: () => liveSessionId(currentSessionManager),
			streamSimple,
			hasActiveTurn: () => streamDriver.activeHandle !== null || acpDriver.activeHandle !== null,
			conversationId: () =>
				(streamDriver.activeHandle
					? streamDriver.snapshot().conversationId
					: acpDriver.activeHandle
						? acpDriver.snapshot().conversationId
						: engine === "acp"
							? acpDriver.snapshot().conversationId
							: streamDriver.snapshot().conversationId)
				?? lastConversationId,
			onEmergencyCleanup: () => {
				void streamDriver.close("recycle", "process exit", true);
				void acpDriver.close("recycle", "process exit", true);
			},
		});

	pi.registerProvider("antigravity", {
		name: "Antigravity (agy)",
		baseUrl: "agy-bridge://antigravity",
		apiKey: "not-used",
		api: "agy-bridge",
		models: models.map(toRegistrationModel),
		// agy's catalog changes under a running session: `agy update` ships new
		// families (gemini-4-argon, gemini-4-hydrogen) and new effort tiers
		// (xhigh). The static list above is a session-start snapshot, and the
		// load-time cache has a TTL, so on its own it can lag one restart behind
		// the CLI. pi calls this during a model refresh: read agy's current
		// catalog, persist it, and hand back the freshly derived models so the
		// picker converges without a second `/reload`. A failed agy keeps the
		// current list instead of emptying the picker; a fresh cache costs no
		// spawn, and the spawn itself is bounded by the discovery watchdog and
		// output cap, so an aborted or stalled refresh cannot hang the picker.
		async refreshModels(context) {
			if (context.signal.aborted) return models.map(toRegistrationModel);
			const raw = await refreshCatalogRaw(binary);
			if (!raw) return models.map(toRegistrationModel);
			return expandAgyModels(entriesFromRaw(raw)).map(toRegistrationModel);
		},
		// pi-ai's provider registry is process-global and every session's factory
		// call registers again: register the realm's stable dispatcher so each
		// call routes to its own session's streamSimple.
		streamSimple: realm.streamSimple,
	});

	registerAgyCommand(pi, {
		entries,
		store,
		usingFallback,
		driver,
		acpDriver,
		engine,
		getMcpPort: () => mcpHandle?.port ?? null,
		bridgeTools: getBridgeTools,
		hiddenBridgeTools,
		acpLog,
		fileLog,
		roster,
		authCapture: authCapture ?? null,
		runAcpPickSetup,
		setActiveUi: (ui) => {
			activeUi = ui;
		},
	});

	registerAntigravityUsageSource(pi, {
		getBinary: resolveAgyBinary,
		getPlanName: () => acpDriver.snapshot().acp?.planTier?.name,
	});

	// AskAntigravity tool: one-shot delegation to agy (ported from
	// pi-ask-antigravity). When both extensions are installed, the bridge wins
	// and pi-ask-antigravity registers nothing (its load-time defer guard
	// detects this package via import.meta.resolve). Opt-out: askTool=false
	// (config file, AGY_ASK_TOOL, /agy ask, or the picker) skips registration
	// entirely - users who want only the provider keep a clean tool list.
	// Note: the active flag below is set regardless of askTool, so
	// pi-ask-antigravity keeps deferring even then: off means NO delegation
	// tool from either package, not a fallback to pi-ask-antigravity.
	if (loadConfig().askTool) await registerAskAntigravityTool(pi, toolModels, fileLog.log.bind(fileLog));
	// Web tools are opt-in (config.webTools, default off): Antigravity sessions
	// already have native web tools; these serve NON-Antigravity providers.
	if (loadConfig().webTools) registerWebTools(pi, { log: fileLog.log.bind(fileLog) });

	// Display-only wrapper tool: the provider emits mutating agy steps as
	// toolCalls against it (never re-executed - execute() replays the output
	// agy already recorded). Empty description on purpose: no model should
	// call it, it exists so pi renders proper toolCall/toolResult cards.
	// It must stay active, since pi executes only active tools and the
	// provider's emitted calls would otherwise fail "not found", but
	// prepareLoadout leaves its declaration out of every model request and
	// model-only exposure keeps it out of codemode's callable catalog.
	pi.registerTool({
		name: "antigravity",
		label: "Antigravity",
		description: "",
		exposure: "model-only",
		prepareLoadout: () => ({ hiddenDeclarations: ["antigravity"] }),
		parameters: Type.Object({
			tool: Type.String({ description: "agy tool name that produced this step." }),
			key: Type.String({ description: "Internal replay key. Do not fabricate." }),
		}),
		execute: async (_toolCallId, params) => {
			const key = (params as { key?: string }).key ?? "";
			const output = replay.take(key) ?? `(no recorded output for ${key})`;
			return { content: [{ type: "text", text: output }], details: { replay: true } };
		},
	});

	/** ACP pick follow-through (first-run wizard): the same self-service
	 *  setup the /agy engine acp command runs, but immediately - the 1.5 GB
	 *  download starts while the toast is still on screen, progress rides the
	 *  footer status, and the Google sign-in opens when the install lands.
	 *  Restart still applies the engine (drivers wire at load); this only
	 *  removes the wait. Fire-and-forget: the caller already toasted the
	 *  promise, failures land in the daily log + a warning toast. */
	// eslint-disable-next-line @typescript-eslint/no-inner-declarations -- hoisted: registerAgyCommand below injects it
	async function runAcpPickSetup(sink: UiSink): Promise<void> {
		acpSelfHealRan = true;
		let lastPhase = "";
		sink.setStatus("agy-acp", "downloading ACP server…");
		try {
			const status = await ensureAcpReady({
				configBin: loadConfig().acp.bin,
				onProgress: (m) => {
					// Dual surface: the status bar carries the live percent (cleared
					// on completion, zero footprint); the chat window gets phase
					// milestones only (download start, unpacking, installed) - same
					// line-in-chat feel as other extensions' notify() notices. The
					// percent variant updates every chunk and would spam the chat.
					sink.setStatus("agy-acp", m);
					if (m !== lastPhase && !/\d+%/.test(m)) {
						sink.notify(m, "info");
						lastPhase = m;
					}
				},
			});
			sink.setStatus("agy-acp", undefined);
			fileLog.log(
				"acp-setup",
				status.ok
					? { ok: true, binarySource: status.binarySource, needsLogin: status.needsLogin }
					: { ok: false, error: status.error },
				status.ok ? "info" : "warn",
			);
			if (!status.ok) {
				sink.notify(`ACP auto-setup failed (${status.error}).\n${status.manual}`, "warning");
				return;
			}
			// Spread, not a bare acp patch: a bare {bin} patch would drop
			// sibling keys (usageEstimate) from the file.
			saveConfig({ acp: { ...loadConfig().acp, bin: status.bin } });
			if (!status.needsLogin) {
				sink.notify(`ACP server ready (auth: ${status.auth}). Restart applies the engine.`, "info");
				return;
			}
			sink.notify(
				"ACP server ready. Signing in: the Google sign-in opens in your browser and completes when you finish it.",
				"info",
			);
			const r = await runAcpAuth({
				bin: status.bin,
				...(authCapture ? { extraEnv: authCapture.browserEnv, authUrlFile: authCapture.file } : {}),
				log: acpLog,
			});
			fileLog.log("acp-auth", r.ok ? { ok: true } : { ok: false, error: r.error }, r.ok ? "info" : "warn");
			if (r.ok) {
				sink.notify(
					r.note ? `Signed in (${r.note}). The ACP engine is ready; restart applies it.` : "Signed in. The ACP engine is ready; restart applies it.",
					"info",
				);
			} else sink.notify(`ACP sign-in failed (${r.error}).\nRun /agy auth to retry; /agy auth-manual has manual steps.`, "warning");
		} catch (err) {
			sink.setStatus("agy-acp", undefined);
			fileLog.log("acp-setup", { error: String(err) }, "warn");
			sink.notify(`ACP setup failed (${String(err)}). /agy auth retries; /agy doctor inspects.`, "warning");
		}
	}

	// MCP tool bridge: expose pi's tools to agy over localhost Streamable HTTP.
	// Calls park in the provider's round-trip store and complete through pi's
	// normal toolUse loop (native cards, permissions, hooks) - no patch, no
	// privileged API. Started on session_start, torn down on session_shutdown.
	pi.on("session_start", async (event, ctx) => {
		currentSessionManager = ctx.sessionManager;
		realmSession ??= joinRealm();
		// Capture the UI before the first await. pi invalidates this ctx on
		// reload or session replacement, and every later read of it throws
		// ("This extension ctx is stale..."), which a fire-and-forget promise
		// cannot survive. See src/session-ui.ts.
		const ui = captureUiSink(ctx);
		if (ui.available) activeUi = ctx.ui;
		// agy presence check: warn if agy CLI binary is missing, since CLI variants require it.
		if (!agyMissingWarned && !isAgyInstalled(binary)) {
			agyMissingWarned = true;
			const msg = agyMissingMessage();
			if (!ui.notify(msg, "warning")) console.error(`[antigravity-bridge] ${msg}`);
		}
		// Unparseable config.json booleans: warn once per session start so a hand
		// editor sees the fallbacks without ever running /agy (issue #23).
		notifyConfigWarnings(ui);
		// One-time digest-default migration (issue #25): a config saved before
		// the default flip carries digest:false as a bare default, silently
		// keeping mid-session context handoffs off. Best-effort: a failure must
		// never block session_start.
		if (!digestMigrationRan) {
			digestMigrationRan = true;
			try {
				const migrated = migrateStaleDigestDefault().migrated;
				fileLog.log("digest-default-migration", { migrated }, migrated ? "info" : "debug");
				if (migrated) {
					ui.notify(
						"digest was still off from an older default; enabled it (keeps context visible on model switches). Keep it off with /agy digest off.",
						"info",
					);
				}
			} catch (err) {
				fileLog.log("digest-default-migration", { error: String(err) }, "warn");
			}
		}
		// Soft, once-per-process login hint: newer agy keeps tokens in the OS
		// credential store, so marker-file absence is a hint, not proof.
		if (!agyAuthHintWarned && isAgyInstalled(binary) && !hasAntigravityAuthMetadata()) {
			agyAuthHintWarned = true;
			const authHint =
				"No Antigravity credentials found on this machine. Run `agy acp --login` before selecting an antigravity model (a keyring-only login may leave no credential files, in which case ignore this).";
			rawFileLog("auth-metadata", { found: false }, "warn");
			if (!ui.notify(authHint, "warning")) console.error(`[antigravity-bridge] ${authHint}`);
		}
		// Version gate: an agy older than MIN_AGY_VERSION fails turns with raw stream errors.
		if (!agyVersionWarned && isAgyInstalled(binary)) {
			void checkAgyCliVersion(binary).then((check) => {
				if (agyVersionWarned || check.status !== "unsupported") return;
				agyVersionWarned = true;
				const msg = `agy ${check.version} is too old; install ${MIN_AGY_VERSION} or newer. Stream-json turns may fail in confusing ways until then (/agy doctor inspects).`;
				if (!ui.notify(msg, "warning")) console.error(`[antigravity-bridge] ${msg}`);
			})
			.catch((err: unknown) => fileLog.log("agy-version-check-failed", { error: String(err) }, "warn"));
		}
		// Legacy cleanup: users who ran the old consent-gated patcher still
		// carry pi.invokeTool in their installed pi. Inert, but tell them once
		// and offer /agy patch-cleanup. Never auto-edits the install.
		try {
			if (!loadConfig().patchCleanupNotified && patchStatus().present) {
				// Flag after surfacing, not before: headless sessions log to
				// stderr (ctx.ui.notify is a no-op without a UI), so the notice
				// is never silently dropped.
				const msg =
					"Your pi install still carries the old pi.invokeTool patch. It is unused and harmless; a pi update also removes it. To restore the original files from the backup now: /agy patch-cleanup";
				if (!ui.notify(msg, "info")) console.error(`[antigravity-bridge] ${msg}`);
				saveConfig({ patchCleanupNotified: true });
			}
		} catch {
			/* detection is best-effort */
		}
		// ACP self-heal: checks ACP server binary + auth if available.
		if (!acpSelfHealRan) {
			acpSelfHealRan = true;
			void ensureAcpReady({ configBin: loadConfig().acp.bin }).then((status) => {
				fileLog.log(
					"acp-self-heal",
					status.ok
						? { ok: true, binarySource: status.binarySource, needsLogin: status.needsLogin }
						: { ok: false, error: status.error },
					status.ok ? "info" : "warn",
				);
				if (status.ok) {
					if (status.binarySource === "installed" || status.binarySource === "existing") {
						saveConfig({ acp: { ...loadConfig().acp, bin: status.bin } });
					}
					// setup repairs a settings.json that the server's own update rewrote
					// to a credential method this machine cannot satisfy. Say it once,
					// here, where the cause is visible, instead of letting the first turn
					// fail with the server's API-key message.
					if (status.actions.some((a) => a.includes("restored oauth-personal"))) {
						const msg =
							"ACP auth settings had been rewritten to ask for an API key that is not set; your Google login was restored. /agy doctor shows the current state.";
						if (!ui.notify(msg, "warning")) console.error(`[antigravity-bridge] ${msg}`);
					}
					if (status.needsLogin) {
						const msg = acpLoginPending();
						if (!ui.notify(msg, "warning")) console.error(`[antigravity-bridge] ${msg}`);
					}
					return;
				}
				const msg = `ACP auto-setup failed (${status.error}).\n${status.manual}`;
				if (!ui.notify(msg, "warning")) console.error(`[antigravity-bridge] ${msg}`);
			})
			.catch((err: unknown) => fileLog.log("acp-self-heal-failed", { error: String(err) }, "warn"));
		}
		// Newer ACP build? One cached registry fetch, one line, and the update
		// itself stays a command the user runs. Offline or registry down is
		// silence, not a warning.
		if (!acpUpdateNoticeChecked) {
			acpUpdateNoticeChecked = true;
			const pin = loadConfig().acp.bin;
			const installed = pin || resolveInstalledBinary().bin || null;
			if (installed) {
				void checkAcpUpdate(installed)
					.then((check) => {
						if (!check.updateAvailable) return;
						ui.notify(
							`ACP server update available: ${check.current} -> ${check.latest}. Run /agy acp-update; the current build keeps working.`,
							"info",
						);
					})
					.catch(() => {
						/* never nag: this is a courtesy check */
					});
			}
		}
		// Bridge failure logger. Routine lifecycle (listening,
		// bridge-config-written/removed, closed) is normal startup/teardown
		// traffic: toasting it every session, or pinning it via stderr in
		// headless mode, was noise. Only genuine failures surface - as a
		// warning toast (ctx.ui.notify, ephemeral) or stderr when headless.
		// Per-turn success events (list-tools / call-tool) stay silent.
		const mcpLog = (s: string, d?: unknown) => {
			const failures = new Set([
				"http-error", "bridge-config-write-failed", "call-tool-fail",
				"transport-error", "handleRequest-error", "request-error",
				"request-handler-error", "unauthorized",
			]);
			// Daily file log gets every bridge event (call-tool/list-tools
			// traffic included - it is how a parked round-trip is traced); the
			// filters below only decide what reaches the user. Bridge calls
			// start/end at info (one record per tool call, the fragile-path
			// skeleton); list-tools and startup chatter stay verbose.
			// Routine abort traffic (failAll on turn end / session shutdown
			// answers every parked call with an error) is not a fault: debug
			// only. Any other call-tool-fail is a real rejection (e.g. "no
			// active antigravity turn" from a client that should not see the
			// bridge) and lands at error tier - default mode records errors
			// only, so this is the sole durable trace of the incident.
			const detail = (d as { msg?: string } | undefined)?.msg ?? "";
			const routineAbort =
				s === "call-tool-fail" &&
				(detail.includes(FAIL_REASON_TURN_END) || detail.includes(FAIL_REASON_SHUTDOWN));
			const level = !failures.has(s)
				? s === "call-tool" || s === "call-tool-ok"
					? "info"
					: "debug"
				: routineAbort
					? "debug"
					: s === "call-tool-fail"
						? "error"
						: "warn";
			fileLog.log(s, d, level);
			if (routineAbort) return;
			if (!failures.has(s)) return;
			const msg = `[antigravity-bridge mcp] ${s}${d !== undefined ? " " + JSON.stringify(d) : ""}`;
			if (!ui.notify(msg, "warning")) console.error(msg);
		};
		// Start the bridge unless the user turned it off. No patch gate, no
		// consent flow: calls route through pi's normal toolUse loop.
		const bridgeMode: BridgeTools = loadConfig().bridgeTools;
		if (bridgeMode === "none") return; // user opted out
		if (mcpHandle) return; // already running (reload re-fires session_start)
		// pi loads project skill locations only after the project is trusted;
		// mirror that gate. Global skill dirs are always scanned.
		const skills: SkillLite[] = scanSkills(ctx.isProjectTrusted() ? { projectDir: process.cwd() } : {});
		const listTools = () => {
			// /mcp and pi.setActiveTools() update the same live catalog. ACP gets
			// this endpoint through session/new or session/load; no global config write.
			const tools = getBridgeTools().map((t) => {
					let inputSchema: object = { type: "object", properties: {}, additionalProperties: true };
					try {
						if (t.parameters) inputSchema = JSON.parse(JSON.stringify(t.parameters)) as object;
					} catch {
						/* keep default schema */
					}
					return { name: t.name, description: t.description ?? t.name, inputSchema };
				});
			if (skills.length > 0 && loadConfig().bridgeTools !== "none") {
				tools.push({
					name: ACTIVATE_SKILL_TOOL_NAME,
					description: `Activate a pi Agent Skill by name. Available: ${catalogSummary(skills)}`,
					inputSchema: activateSkillSchema(skills) as object,
				});
			}
			// Bridge-local, like activate_skill: answered from the escalation
			// registry without a pi round-trip. Pairs with the STILL RUNNING
			// early-ack that keeps slow calls under agy's ~180s request deadline.
			tools.push({
				name: POLL_TOOL_NAME,
				description:
					"Fetch the result of a long-running bridge tool call that answered STILL RUNNING with a callId. Poll again if it still reports running; the result or an error arrives here.",
				inputSchema: {
					type: "object",
					properties: { callId: { type: "string", description: "callId from the STILL RUNNING answer" } },
					required: ["callId"],
				},
			});
			return tools;
		};
		// activate_skill never round-trips through pi: the bridge answers it
		// directly by reading the SKILL.md (pi has no skill tool to execute).
		const bridgeOnToolCall = (
			callId: string,
			name: string,
			args: Record<string, unknown>,
			signal: AbortSignal,
		) => {
			// Bridge-local, like activate_skill: answered from the escalation
			// registry, never parked into pi.
			if (name === POLL_TOOL_NAME) {
				const wanted = typeof args.callId === "string" ? args.callId : "";
				mcpLog("poll-tool", { callId: wanted });
				const view = roundTrips.poll(wanted);
				// A terminal answer means the model RECEIVED the result; mark it
				// so the redelivery path never double-delivers. poll() itself
				// stays pure (internal peeks must not mark). Accepted gap: the
				// mark fires when the poll ANSWERS, not when the HTTP response
				// lands; a drop inside that one-write window would mark a result
				// the model never saw.
				if (view && view.state !== "running") roundTrips.markDelivered(wanted);
				return Promise.resolve(formatPollAnswer(wanted, view));
			}
			if (name !== ACTIVATE_SKILL_TOOL_NAME) {
				// A cached MCP catalog is not authorization. An inactive/hidden tool
				// must not get parked into Pi, even if agy retained its old schema.
				if (!getBridgeTools().some((tool) => tool.name === name)) {
					return Promise.resolve({ content: [{ type: "text", text: `Pi tool ${name} is not active or not exposed to Antigravity` }], isError: true });
				}
				return roundTrips.onToolCall(callId, name, args, signal).then((r) => {
					// Early-ack: answer the HTTP request before agy's ~180s client
					// deadline with a poll handle; pi keeps executing meanwhile.
					if (!("escalated" in r)) return r;
					mcpLog("call-tool-escalated", { name, callId: r.callId });
					return formatEscalatedAck(r);
				});
			}
			const wanted = typeof args.name === "string" ? args.name : "";
			const skill = loadConfig().bridgeTools !== "none" ? findSkillByName(skills, wanted) : undefined;
			const body = skill ? readSkillBody(skill) : `unknown skill: ${wanted || "(none given)"}`;
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: skill ? `${body}\n\n[skill resources dir: ${skill.dir}]` : `Error: ${body}`,
					},
				],
				isError: !skill,
			});
		};
		const r = await realmSession.attachBridge(
			{
				listTools,
				onToolCall: bridgeOnToolCall,
				onApproval: (ticket, payload) => roundTrips.onApproval(ticket, payload),
			},
			mcpLog,
		);
		if (r.ok && r.handle) {
			mcpHandle = r.handle;
			// Stale entries swept at start; entries a crashed delegation left
			// suppressed are healed here - but only when no live delegation is in
			// flight anywhere (marker-aware heal). A blind re-enable used to
			// un-hide the bridge during another session's active delegation.
			// Global-config hygiene runs on BOTH engines once per realm listener:
			// a crashed stream-json session must not leave dead-pid entries or
			// stuck suppression flags for the next one.
			if (r.first) {
				sweepStaleBridgeServers();
				healBridgeSuppression();
				// ACP supplies the bridge per-session (session/new | session/load)
				// using each session's own route token; stream-json CLI reads the
				// global MCP config with realmToken. Since models can run on CLI
				// even when default engine is ACP, we register the realm listener once.
				registerBridgeServer({
					pid: process.pid,
					port: r.handle.port,
					token: r.handle.realmToken,
					tokenHeader: TOKEN_HEADER,
				});
			}
			// --- Approval gate ------------------------------
			// agy native tool calls pass through a pi-side approval: a PreToolUse
			// hook parks in the bridge, the provider emits a shadow toolUse, and
			// pi's permission extensions gate it like any native call. Off until
			// enabled (auto = on only when a third-party gate extension exists).
			{
				const cfg = loadConfig();
				const mode = resolveGateMode(cfg.approvals.gateMode, detectPermissionGateExtensions());
				if (mode !== "off" && engine === "acp") {
					// Staged-channel hook delivery is probed live on agy 1.5.12
					// only (issue #18); older builds may not honor it. Warn so a
					// silently inert gate is at least visible in the log.
					const cli = await checkAgyCliVersion(resolveAgyBinary());
					if (cli.status === "ok" && agyVersionVerdict(cli.raw, "1.5.12").status === "unsupported") {
						fileLog.log("approval-gate-agy-version-unverified", { version: cli.raw }, "warn");
					}
				}
				if (mode === "dedicated") {
					// The explicit antigravity_approve variant is planned; until it
					// ships, dedicated stages the same shadow tools. Say so, so the
					// config value never lies silently.
					fileLog.log("approval-dedicated-as-shadow", {}, "warn");
				}
				// Legacy cleanup (issue #5): 1.6.x staged the gate into the shared
				// workspace hooks.json, where standalone IDE/CLI sessions load it.
				// Staging now lives in the session-private add-dir; sweep groups left
				// behind by dead sessions from the old scheme. Live sessions' and
				// foreign groups are never touched.
				if (r.first) {
					const sweptLegacy = sweepWorkspaceGateGroups(process.cwd());
					if (sweptLegacy > 0) fileLog.log("approval-workspace-swept", { swept: sweptLegacy }, "info");
				}
				if (mode === "off") {
					// Gate off: drop this realm's private hooks file.
					const unstaged = removeGateHooks();
					if (unstaged.wrote) fileLog.log("approval-unstaged", unstaged, "info");
				} else {
					// Script: per-realm file; 0600 because the realm token is
					// embedded (peer review 2026-09-07). Re-stage idempotently so
					// a partial failure on an earlier session never leaves the
					// gate un-staged while active.
					const scriptPath = approvalHookScriptPath();
					fs.mkdirSync(path.dirname(scriptPath), { recursive: true, mode: 0o700 });
					fs.writeFileSync(
						scriptPath,
						hookScriptSource({
							port: r.handle.port,
							token: r.handle.realmToken,
							deadlineMs: APPROVAL_PARK_MS,
						}),
						{ mode: 0o600 },
					);
					// Private per-realm staging (issue #5 isolation): the gate group goes
					// into the bridge add-dir that ONLY this process's agy receives.
					// Standalone sessions in the workspace never load it.
					const staged = stageGateHooks(bridgeMcpConfigDir(), {
						port: r.handle.port,
						token: r.handle.realmToken,
						scriptPath,
						parkBudgetMs: APPROVAL_PARK_MS,
					});
					fileLog.log("approval-staged", { mode, script: scriptPath, ...staged }, staged.wrote ? "info" : "debug");

					// Shadow bases: factory twins of pi's own builtins (public API).
					// pi.getAllTools() is unusable here: it returns ToolInfo, which
					// strips execute. Marker calls never execute; non-marker calls
					// delegate to the twins, so behavior matches the standard
					// builtins (session-level bash-operations overrides are not
					// inherited; documented in README).
					const gateCwd = process.cwd();
					const bases: Record<string, AnyToolDefinition> = {
						bash: createBashToolDefinition(gateCwd) as unknown as AnyToolDefinition,
						write: createWriteToolDefinition(gateCwd) as unknown as AnyToolDefinition,
						edit: createEditToolDefinition(gateCwd) as unknown as AnyToolDefinition,
					};
					const askMode = cfg.approvals.mode;
					const policy: GatePolicy = async ({ tool, params, ctx }) => {
						if (askMode === "allow") return { allow: true };
						if (askMode === "deny") {
							return { allow: false, reason: `blocked by approval gate (mode: deny): ${tool}` };
						}
						const extCtx = ctx as { hasUI?: boolean; ui?: Pick<ExtensionUIContext, "confirm"> } | undefined;
						if (!extCtx?.hasUI || typeof extCtx.ui?.confirm !== "function") {
							return { allow: false, reason: `approval gate: no UI to approve ${tool} (headless)` };
						}
						const what =
							typeof params.command === "string"
								? params.command
								: typeof params.path === "string"
									? params.path
									: JSON.stringify(stripMarkerFields(params)).slice(0, 200);
						// Dialog lock: parallel agy tool approvals queue up instead of
						// clobbering the live dialog (which silently loses the approval).
						// Capture the narrowed method: TS drops the guard's narrowing
						// inside the deferred closure.
						const uiConfirm = extCtx.ui.confirm.bind(extCtx.ui);
						const ok = await withDialogLock(() =>
							uiConfirm(`agy ${tool}?`, what, { timeout: APPROVAL_PARK_MS }),
						);
						return ok ? { allow: true } : { allow: false, reason: `declined in pi (agy ${tool})` };
					};
					const handle = r.handle;
					for (const [name, base] of Object.entries(bases)) {
						pi.registerTool(
							createShadowTool(base, policy, { verifyTicket: (t) => handle.approvals.has(t) }),
						);
					}
					// The park is wired ONLY after the shadows are registered: an
					// approval toolUse must never dispatch to the REAL builtin and
					// execute locally.
					roundTrips.approvalPark = handle.approvals;
				}
			}
		} else {
			console.error(`[antigravity-bridge] MCP tool bridge disabled: ${r.reason}`);
		}
	});
	pi.on("session_before_compact", async (event) => {
		// pi passes a synthetic routing id into the summary call; without the
		// claim the realm router would refuse it whenever several sessions are
		// live (issue #60). Claim synchronously before any await.
		if (event.signal) realmSession?.claim(event.signal);
		try {
			// Native ACP activity lives only in display entries the summarizer
			// never sees; fileOps is what carries it into the summary (#32).
			// Older peer builds or minimal harnesses may omit preparation/branchEntries.
			if (event.preparation?.fileOps) {
				collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
			}
		} catch (err) {
			fileLog.log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
		try {
			// A parked turn can only be unparked by the continuation the
			// summarizer itself blocks, so close it before the summary runs (#33).
			const preempted = await preemptParkedTurnForCompaction(activeDriver(), roundTrips, {
				log: (msg, data, level) => fileLog.log(msg, data, level ?? "info"),
			});
			if (preempted && activeUi) {
				notifySafely(
					activeUi,
					"Compaction interrupted a parked agy turn; its tool results will be re-sent to the next agy conversation.",
					"warning",
				);
			}
		} catch (err) {
			fileLog.log(
				"compaction-preempt-error",
				{ error: err instanceof Error ? err.message : String(err) },
				"warn",
			);
		}
	});
	pi.on("session_before_tree", (event) => {
		if (event.signal) realmSession?.claim(event.signal);
	});
	pi.on("session_shutdown", async () => {
		// The UI is going away; a later auth-url must fall back to stderr
		// instead of toasting into a dead UI (where it would be lost).
		activeUi = null;
		const h = mcpHandle;
		mcpHandle = null;
		try {
			await h?.close();
			roundTrips.failAll(FAIL_REASON_SHUTDOWN);
			// "recycle", NOT "shutdown": pi fires session_shutdown on /new, /resume
			// and /fork (docs/extensions.md session lifecycle), not only on process
			// exit. The drivers are process-lifetime singletons; closing them with
			// "shutdown" latched them permanently and every later turn failed with
			// "ACP driver is shut down." (regression 2026-09-07). Recycle kills the
			// connection now; the next turn respawns it. event.reason is
			// deliberately ignored: recycle is correct even on real process exit
			// ("quit") - the connection kill is identical and nothing runs after.
			await streamDriver.close("recycle", "session shutdown");
			await acpDriver.close("recycle", "session shutdown");
			hiddenBridgeTools.clear();
		} finally {
			// Leaving the realm revokes this session's route; only the last session
			// to leave tears down the shared listener and per-realm artifacts.
			try {
				await realmSession?.leave();
			} finally {
				realmSession = null;
				await store.flush();
			}
		}
	});

	// Process-level termination handling: ensure child process groups (e.g. agy_acp_server
	// or agy stream-json) and temporary gate files are synchronously cleaned up when
	// pi is terminated via Ctrl+C (SIGINT), SIGTERM, or normal process exit.
	// Coordinated through the realm so multiple sessions in one process never
	// overwrite each other's driver teardown.
	const emergencyCleanup = () => realm.emergencyCleanup();

	// Host-aware: pi keeps ownership of its own signals (S6). The exit handler is
	// always installed; each signal only when nothing else listens for it.
	installProcessCleanup("pi-antigravity-bridge:extension", {
		exit: emergencyCleanup,
		signals: {
			SIGINT: () => {
				emergencyCleanup();
				process.exit(signalExitCode("SIGINT"));
			},
			SIGTERM: () => {
				emergencyCleanup();
				process.exit(signalExitCode("SIGTERM"));
			},
			SIGHUP: () => {
				emergencyCleanup();
				process.exit(signalExitCode("SIGHUP"));
			},
		},
	});
}

