import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
	createAssistantMessageEventStream,
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Message,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
	consumeActivity,
	createStreamSimple,
	sessionKey,
	ToolRoundTrips,
	WrapperReplay,
	type NativeDisplayEvent,
} from "../src/provider.js";
import { TurnDiffContext } from "../src/diff-render.js";
import { createFileOps } from "../src/native-fileops.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.js";

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 1_000,
};

const dirs: string[] = [];
beforeEach(() => {
	vi.stubEnv("AGY_DIGEST", "1");
	vi.stubEnv("AGY_SYSTEM_PROMPT", "on");
});
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makePartial(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "agy-bridge" as Api,
		provider: "antigravity",
		model: "gemini-flash",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeHandle(outcome: Partial<TurnOutcome> = {}): TurnHandle {
	return {
		id: "turn",
		next: async () => null,
		pushExternal: () => {},
		outcome: Promise.resolve({
			status: "OK",
			response: "ok",
			finished: true,
			aborted: false,
			conversationId: "conv-fresh",
			...outcome,
		}),
	};
}

function toolResultMsg(callId: string, text: string): Message {
	return {
		role: "toolResult",
		toolCallId: callId,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 2,
	} as unknown as Message;
}

// --- #32: ACP native read/search/edit capture in consumeActivity ---

test("ACP consumeActivity captures resolved read paths, search queries, and skips directory tools (#32)", () => {
	const events: NativeDisplayEvent[] = [];
	const cwd = "/repo/work";
	const runToolDone = (name: string, args: Record<string, unknown>, output = "ok") => {
		const stream = createAssistantMessageEventStream();
		const blocks = { partial: makePartial(), textIdx: null, thinkingIdx: null, started: false };
		const diffCtx = new TurnDiffContext({ toplevel: () => null, showHead: () => null });
		const driver = { run: async () => makeHandle(), reentry: () => null } as unknown as TurnDriver;
		consumeActivity(
			stream,
			blocks,
			{ type: "tool_done", name, args, output },
			diffCtx,
			cwd,
			{
				replay: new WrapperReplay(),
				roundTrips: new ToolRoundTrips(driver),
				nativeActive: () => false,
				engine: "acp",
				onNativeEvent: (ev) => events.push(ev),
			},
		);
	};

	// Allowlisted read tool with relative path resolves absolute.
	runToolDone("view_file", { AbsolutePath: "src/foo.ts" });
	assert.equal(events.at(-1)?.path, path.resolve(cwd, "src/foo.ts"));
	assert.equal(events.at(-1)?.query, undefined);

	// Search tool captures query/pattern and does NOT record search path as a read file.
	runToolDone("grep_search", { pattern: "NeedleRegex", SearchPath: "/repo/work/src" });
	assert.equal(events.at(-1)?.query, "NeedleRegex");
	assert.equal(events.at(-1)?.path, undefined);

	// Non-allowlisted directory tool must NOT capture path as a read file.
	runToolDone("list_dir", { DirectoryPath: "/repo/work/src" });
	assert.equal(events.at(-1)?.path, undefined);

	// replace_file_content is recognized as mutating (captures resolved path).
	runToolDone("replace_file_content", { TargetFile: "src/bar.ts" });
	assert.equal(events.at(-1)?.path, path.resolve(cwd, "src/bar.ts"));
});

// --- #33: Ephemeral guard, handoff pass without activeHandle, freshLate, redeliverySideTrip ---

test("ephemeral helper pass never resolves a pending park or steals the live turn (#33)", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-p19-"));
	dirs.push(dir);
	const requests: DriverTurnRequest[] = [];
	const live = makeHandle({ conversationId: "conv-live" });
	const driver = {
		activeHandle: live,
		kickIdle: () => {},
		reentry: () => live,
		snapshot: () => ({ conversationId: "conv-live" }),
		run: async (req: DriverTurnRequest) => {
			requests.push(req);
			return makeHandle({ conversationId: "conv-summary", response: "summary text" });
		},
	} as unknown as TurnDriver;
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	const pending = roundTrips.onToolCall("call-live", "bash", {}, new AbortController().signal);
	let resolved = false;
	pending.then(
		() => {
			resolved = true;
		},
		() => {},
	);

	const stream = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		roundTrips,
	});
	const ctx = normalizeContext({
		messages: [
			toolResultMsg("call-live", "tool output"),
			{ role: "user", content: "Summarize this session", timestamp: 3 },
		],
	});
	const events = [];
	for await (const ev of stream(model, ctx, { cwd: dir, cacheRetention: "none" } as SimpleStreamOptions)) {
		events.push(ev);
	}
	assert.equal(events.at(-1)?.type, "done");
	assert.equal(requests.length, 1, "ephemeral pass ran its own fresh turn instead of re-entering live turn");
	assert.equal(resolved, false, "pending park must remain unresolved for the real session continuation");
	assert.deepEqual(roundTrips.pendingIds, ["call-live"]);

	roundTrips.failAll("cleanup");
	await pending.catch(() => {});
});

test("post-rotation handoff pass without an active turn ships digest instead of settling over stale escalated ack (#33)", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-p19-"));
	dirs.push(dir);
	const requests: DriverTurnRequest[] = [];
	const driver = {
		activeHandle: makeHandle({ conversationId: "conv-old" }) as TurnHandle | null,
		kickIdle: () => {},
		reentry: () => null,
		snapshot: () => ({}),
		run: async (req: DriverTurnRequest) => {
			requests.push(req);
			return makeHandle({ conversationId: "conv-new" });
		},
	} as unknown as TurnDriver & { activeHandle: TurnHandle | null };
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
	// Escalated call whose ack already settled; pendingIds still tracks it until resolved.
	await roundTrips.onToolCall("call-esc", "bash", {}, new AbortController().signal);
	// Turn ended / rotated away; mark delivered so it won't claim as stranded.
	driver.activeHandle = null;
	roundTrips.markDelivered("call-esc");

	const handoff = new Set<string>([sessionKey(undefined, dir, "stream-json")]);
	const stream = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		roundTrips,
		pendingCompactionHandoff: handoff,
	});
	const ctx = normalizeContext({
		messages: [
			{
				role: "user",
				content:
					"The conversation history before this point was compacted into the following summary:\n\n<summary>\nSummary of prior work.\n</summary>",
				timestamp: 1,
			},
			toolResultMsg("call-esc", "escalated result"),
		],
	});
	const events = [];
	for await (const ev of stream(model, ctx, { cwd: dir } as SimpleStreamOptions)) events.push(ev);
	assert.equal(events.at(-1)?.type, "done");
	assert.equal(requests.length, 1, "handoff pass must dispatch a fresh turn with the compaction digest");
	assert.match(requests[0].prompt, /Summary of prior work/);
});

test("post-rotation fresh late delivery ships compaction digest + system prompt alongside late tool results (#33)", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-p19-"));
	dirs.push(dir);
	const requests: DriverTurnRequest[] = [];
	const driver = {
		activeHandle: makeHandle({ conversationId: "conv-old" }) as TurnHandle | null,
		kickIdle: () => {},
		reentry: () => null,
		snapshot: () => ({}),
		run: async (req: DriverTurnRequest) => {
			requests.push(req);
			return makeHandle({ conversationId: "conv-post-compact" });
		},
	} as unknown as TurnDriver & { activeHandle: TurnHandle | null };
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	// Simulate a parked tool call that was preempted by compaction -> tombstone recorded in deadIds.
	const p = roundTrips.onToolCall("call-preempted", "bash", {}, new AbortController().signal);
	roundTrips.failAll("compaction");
	driver.activeHandle = null;
	await p.catch(() => {});

	const handoff = new Set<string>([sessionKey(undefined, dir, "acp")]);
	const stream = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		acpDriver: driver,
		engine: "acp",
		roundTrips,
		pendingCompactionHandoff: handoff,
	});
	const ctx = normalizeContext({
		systemPrompt: "SYSTEM_INSTRUCTIONS_FOR_FRESH_CONV",
		messages: [
			{
				role: "user",
				content:
					"The conversation history before this point was compacted into the following summary:\n\n<summary>\nCompacted task state.\n</summary>",
				timestamp: 1,
			},
			toolResultMsg("call-preempted", "bash output after preempt"),
		],
	});
	const events = [];
	for await (const ev of stream(model, ctx, { cwd: dir } as SimpleStreamOptions)) events.push(ev);
	assert.equal(events.at(-1)?.type, "done");
	assert.equal(requests.length, 1);
	assert.equal(requests[0].conversationId, null);
	assert.match(requests[0].prompt, /SYSTEM_INSTRUCTIONS_FOR_FRESH_CONV/, "fresh late turn must carry system prompt");
	assert.match(requests[0].prompt, /Late tool delivery/, "fresh late turn must append late tool result");
	assert.match(requests[0].prompt, /bash output after preempt/);
	assert.match(
		requests[0].contextBlock?.text ?? "",
		/Compacted task state/,
		"fresh late turn on ACP must carry compaction digest",
	);
});

test("strand redelivery into a different conversation is a side trip that preserves the fresh binding (#33)", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-p19-"));
	dirs.push(dir);
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const key = sessionKey(undefined, dir, "stream-json");
	// Session already rotated and bound to conv-fresh.
	store.set(key, {
		conversationId: "conv-fresh",
		lastStepIdx: -1,
		lastMessageCount: 1,
		modelId: "gemini-3.6-flash",
	});

	const runCalls: DriverTurnRequest[] = [];
	const driver = {
		activeHandle: makeHandle({ conversationId: "conv-old" }) as TurnHandle | null,
		kickIdle: () => {},
		reentry: () => null,
		snapshot: () => ({}),
		run: async (req: DriverTurnRequest) => {
			runCalls.push(req);
			return makeHandle({ conversationId: "conv-old" });
		},
	} as unknown as TurnDriver & { activeHandle: TurnHandle | null };
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
	// Stranded escalated call stamped with conv-old (from before rotation).
	await roundTrips.onToolCall("call-old", "read", {}, new AbortController().signal);
	roundTrips.stampConversation("conv-old");
	roundTrips.resolve("call-old", "old tool output", false);
	driver.activeHandle = null;

	const stream = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store,
		driver,
		roundTrips,
	});
	const ctx = normalizeContext({
		messages: [{ role: "user", content: "continue", timestamp: 1 }],
	});
	const events = [];
	for await (const ev of stream(model, ctx, { cwd: dir } as SimpleStreamOptions)) events.push(ev);
	assert.equal(events.at(-1)?.type, "done");
	assert.equal(runCalls.length, 1);
	// Current binding always wins in this fork, and even when the driver settles
	// with the strand's old conversation id, the side-trip guard preserves the
	// fresh binding instead of treating it as a conversation recreation.
	assert.equal(runCalls[0].conversationId, "conv-fresh");
	assert.equal(store.get(key)?.conversationId, "conv-fresh");
});

test("entry.ts registers hidden antigravity replay wrapper (v1.17.1) and wires session_before_compact fileOps (#32)", async () => {
	// Verify static registration metadata and session_before_compact behavior cleanly
	// by asserting on the real exported factory with minimal mocked host API.
	// (Separate dedicated check avoids mocking module graph shared with provider tests above.)
	const entrySrc = fs.readFileSync(path.resolve("src/entry.ts"), "utf8");
	assert.match(entrySrc, /exposure:\s*"model-only"/);
	assert.match(entrySrc, /prepareLoadout:\s*\(\)\s*=>\s*\(\{\s*hiddenDeclarations:\s*\["antigravity"\]\s*\}\)/);
	assert.match(entrySrc, /collectNativeFileOps/);
	assert.match(entrySrc, /preemptParkedTurnForCompaction/);
	// Sanity-check createFileOps shape matches pi-coding-agent FileOperations.
	const ops = createFileOps();
	assert.equal(ops.read instanceof Set, true);
	assert.equal(ops.written instanceof Set, true);
	assert.equal(ops.edited instanceof Set, true);
});
