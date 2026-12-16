// Issue #25 & #41 provider tests:
//   1. Bound ACP turns prebuild an as-if-fresh fallback variant (system prompt
//      + bound:false digest) for AcpDriver to swap in if session/load fails.
//   2. The fallback honors /agy digest off and /agy system-prompt off opt-outs.
//   3. ACP digest and fallback both honor configurable acp.digestMaxChars (#41).
//   4. Provider emits structured "digest" telemetry events ("info" normally,
//      "warn" when stream-json byte-budget skips a digest).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import {
	normalizeContext,
	type Api,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple, SYSTEM_PROMPT_PREAMBLE } from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverActivity, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.js";

const SYS = "You are pi. Follow AGENTS.md.";

// Isolate loadConfig() from any live agent dir on the machine.
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fallback-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

const acpModel: Model<Api> = {
	id: "gemini-3.8-flash-acp",
	name: "Gemini 3.8 Flash",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

const cliModel: Model<Api> = {
	...acpModel,
	id: "gemini-3.8-flash-cli",
};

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

function user(content: string, ts = 1000): Message {
	return { role: "user", content, timestamp: ts };
}

function ownTurn(text: string, ts = 2000): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "agy-bridge" as never,
		provider: "antigravity" as never,
		model: acpModel.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: ts,
	};
}

function otherTurn(text: string, ts = 2500): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages" as never,
		provider: "claude" as never,
		model: "claude",
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: ts,
	};
}

function compaction(summary: string, ts = 500): Message {
	return user(
		`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`,
		ts,
	);
}

function makeFakeDriver(outcomes: string[], requests: DriverTurnRequest[]): TurnDriver {
	let idx = 0;
	const driver = {
		get state() {
			return "ready" as const;
		},
		get activeHandle() {
			return null;
		},
		kickIdle: () => {},
		reentry: () => null,
		set onTurnEnd(_fn: ((o: TurnOutcome) => void) | undefined) {},
		close: async () => {},
		snapshot: () => ({ state: "ready" as const, conversationId: undefined, stats: { spawns: 1, turns: idx, reused: 0, recycles: 0, recycleReasons: {} }, lifecycle: [] }),
		run: async (opts: DriverTurnRequest): Promise<TurnHandle> => {
			requests.push(opts);
			const conv = outcomes[Math.min(idx, outcomes.length - 1)]!;
			idx += 1;
			const activities: DriverActivity[] = [{ type: "text", delta: "ok" }];
			const outcome: TurnOutcome = {
				status: "OK",
				response: "ok",
				finished: true,
				aborted: false,
				conversationId: conv,
				modelOutputSeen: true,
				sawResult: true,
			};
			return {
				id: `fake-turn-${idx}`,
				outcome: Promise.resolve(outcome),
				next: async () => activities.shift() ?? null,
				pushExternal: () => {},
			};
		},
	};
	return driver as TurnDriver;
}

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(values)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

interface Harness {
	requests: DriverTurnRequest[];
	logs: Array<{ event: string; data?: Record<string, unknown>; level?: string }>;
	store: SessionStore;
	dir: string;
	engine: "acp" | "stream-json";
	streamSimple: ReturnType<typeof createStreamSimple>;
}

function harness(outcomes: string[], engine: "acp" | "stream-json" = "acp"): Harness {
	const requests: DriverTurnRequest[] = [];
	const logs: Array<{ event: string; data?: Record<string, unknown>; level?: string }> = [];
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fb-store-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const fakeDriver = makeFakeDriver(outcomes, requests);
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-3.8-flash", full: "gemini-3.8-flash", efforts: ["low"] }],
		store,
		engine,
		...(engine === "acp" ? { acpDriver: fakeDriver } : { driver: fakeDriver }),
		roundTrips: new ToolRoundTrips(fakeDriver),
		log: (event, data, level) => logs.push({ event, data: data as Record<string, unknown> | undefined, level }),
	});
	return { requests, logs, store, dir, engine, streamSimple };
}

async function runTurn(h: Harness, messages: Message[], systemPrompt: string | null = SYS): Promise<void> {
	const ctx: TranscriptContext = normalizeContext({ systemPrompt: systemPrompt ?? undefined, messages });
	const m = h.engine === "acp" ? acpModel : cliModel;
	const stream = h.streamSimple(m, ctx, { sessionId: "sess-1" } as SimpleStreamOptions);
	for await (const _ev of stream) {
		// drain
	}
}

test("bound ACP turn carries as-if-fresh fallback (system prompt + full bound:false digest); fresh turn does not", async () => {
	await withEnv({ AGY_DIGEST: "1", AGY_SYSTEM_PROMPT: "on", AGY_ACP_DIGEST_MAX_CHARS: undefined }, async () => {
		const h = harness(["conv-a", "conv-a"], "acp");
		try {
			await runTurn(h, [user("first task", 1)]);
			assert.equal(h.requests[0]!.conversationId, null);
			assert.equal(h.requests[0]!.fallback, undefined, "fresh turn needs no fallback");

			await runTurn(h, [user("first task", 1), ownTurn("own turn words", 2), user("second", 3)]);
			const req = h.requests[1]!;
			assert.equal(req.conversationId, "conv-a");
			assert.ok(!req.prompt.includes(SYSTEM_PROMPT_PREAMBLE), "bound primary prompt skips system prompt");
			assert.equal(req.contextBlock, undefined, "bound primary skips own-only delta");

			const fb = req.fallback;
			assert.ok(fb, "bound ACP turn must prebuild fallback");
			assert.ok(fb.prompt.includes(SYSTEM_PROMPT_PREAMBLE), "fallback carries system prompt");
			assert.ok(fb.prompt.includes(SYS));
			assert.ok(fb.prompt.includes("second"), "fallback carries user prompt");
			assert.ok(fb.contextBlock, "fallback carries fresh digest");
			assert.match(fb.contextBlock.uri, /^urn:pi-bridge:context-digest\/fresh\//);
			assert.ok(fb.contextBlock.text.includes("first task"));
			assert.ok(fb.contextBlock.text.includes("own turn words"), "fallback digest must include own prior turns (bound:false)");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("stream-json bound turn never builds an ACP fallback", async () => {
	await withEnv({ AGY_DIGEST: "1", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness(["conv-cli", "conv-cli"], "stream-json");
		try {
			await runTurn(h, [user("first", 1)]);
			await runTurn(h, [user("first", 1), ownTurn("own", 2), user("second", 3)]);
			assert.equal(h.requests[1]!.conversationId, "conv-cli");
			assert.equal(h.requests[1]!.fallback, undefined);
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("fallback honors digest and system-prompt opt-outs", async () => {
	await withEnv({ AGY_DIGEST: "0", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness(["conv-a", "conv-a"], "acp");
		try {
			await runTurn(h, [user("first task", 1)]);
			await runTurn(h, [user("first task", 1), ownTurn("own turn words", 2), user("second", 3)]);
			assert.equal(h.requests[1]!.conversationId, "conv-a");
			assert.equal(h.requests[1]!.fallback, undefined, "both off -> no fallback");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});

	await withEnv({ AGY_DIGEST: "1", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness(["conv-a", "conv-a"], "acp");
		try {
			await runTurn(h, [user("first task", 1)]);
			await runTurn(h, [user("first task", 1), ownTurn("own turn words", 2), user("second", 3)]);
			const fb = h.requests[1]!.fallback;
			assert.ok(fb);
			assert.ok(fb.contextBlock?.text.includes("own turn words"));
			assert.ok(!fb.prompt.includes(SYSTEM_PROMPT_PREAMBLE));
			assert.ok(fb.prompt.includes("second"));
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});

	await withEnv({ AGY_DIGEST: "0", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness(["conv-a", "conv-a"], "acp");
		try {
			await runTurn(h, [user("first task", 1)]);
			await runTurn(h, [user("first task", 1), ownTurn("own turn words", 2), user("second", 3)]);
			const fb = h.requests[1]!.fallback;
			assert.ok(fb);
			assert.ok(fb.prompt.includes(SYSTEM_PROMPT_PREAMBLE));
			assert.equal(fb.contextBlock, undefined, "digest off -> fallback carries no contextBlock");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("AGY_ACP_DIGEST_MAX_CHARS raises the ACP digest cap on both primary and fallback digests (#41)", async () => {
	const bigTranscript = [
		compaction("s".repeat(15_000), 1),
		...Array.from({ length: 6 }, (_, i) => otherTurn(`tail-${i} ${"x".repeat(4_000)}`, i + 10)),
		user("continue", 100),
	];

	await withEnv({ AGY_DIGEST: "1", AGY_SYSTEM_PROMPT: "on", AGY_ACP_DIGEST_MAX_CHARS: "80000" }, async () => {
		const h = harness(["conv-a", "conv-a"], "acp");
		try {
			// Turn 1 (fresh): primary digest must keep tail-0..tail-5 under 80k
			await runTurn(h, bigTranscript);
			const primaryText = h.requests[0]!.contextBlock?.text ?? "";
			assert.ok(primaryText.includes("tail-0"), "80k cap keeps earliest tail turn in primary digest");
			assert.ok(primaryText.includes("tail-5"), "80k cap keeps newest tail turn in primary digest");

			// Turn 2 (bound): fallback fresh digest must also honor 80k cap
			await runTurn(h, [...bigTranscript, ownTurn("done step", 101), user("next", 102)]);
			const fbText = h.requests[1]!.fallback?.contextBlock?.text ?? "";
			assert.ok(fbText.includes("tail-0"), "80k cap keeps earliest tail turn in fallback digest");
			assert.ok(fbText.includes("done step"));
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

test("provider emits structured digest log event (info on normal turn, warn on byte-budget skip)", async () => {
	await withEnv({ AGY_DIGEST: "1", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness(["conv-a"], "acp");
		try {
			await runTurn(h, [user("early", 1), otherTurn("claude reply", 2), user("now", 3)], null);
			const digestLog = h.logs.find((l) => l.event === "digest");
			assert.ok(digestLog, "must emit digest log event");
			assert.equal(digestLog.level, "info");
			assert.equal(digestLog.data?.engine, "acp");
			assert.equal(digestLog.data?.bound, false);
			assert.equal(digestLog.data?.shipped, true);
			assert.equal(digestLog.data?.windowStart, 0);
			assert.equal(digestLog.data?.windowEnd, 2);
			assert.equal(digestLog.data?.deliveredFrom, 0);
			assert.ok(typeof digestLog.data?.bytes === "number" && (digestLog.data.bytes as number) > 0);
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});

	// stream-json byte-cap skip logs digest at warn level with shipped: false
	await withEnv({ AGY_DIGEST: "1", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness(["conv-cli"], "stream-json");
		try {
			await runTurn(h, [
				user("early", 1),
				otherTurn("important prior context", 2),
				user("x".repeat(21_000), 3),
			]);
			const digestLog = h.logs.find((l) => l.event === "digest");
			assert.ok(digestLog, "must emit digest log event even on skip");
			assert.equal(digestLog.level, "warn");
			assert.equal(digestLog.data?.shipped, false);
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
		}
	});
});
