import { describe, it, afterEach, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	approvalHookScriptPath,
	bridgeRealm,
	liveSessionId,
	__resetRealmForTests,
	type SessionPort,
} from "../src/runtime.js";
import { bridgeMcpConfigExists, TOKEN_HEADER } from "../src/mcp-server.js";

const FAKE_MODEL = {
	id: "gemini-3-flash-acp",
	name: "Gemini 3 Flash",
	api: "agy-bridge",
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
} as unknown as Model<Api>;

const EMPTY_CONTEXT = { messages: [] } as unknown as TranscriptContext;

function okStream(tag: string): AssistantMessageEventStream {
	const s = createAssistantMessageEventStream();
	const msg: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: tag }],
		api: FAKE_MODEL.api,
		provider: FAKE_MODEL.provider,
		model: FAKE_MODEL.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	s.push({ type: "done", reason: "stop", message: msg });
	s.end();
	return s;
}

async function collectFinal(stream: AssistantMessageEventStream): Promise<AssistantMessage> {
	for await (const ev of stream) {
		if (ev.type === "done") return ev.message;
		if (ev.type === "error") return ev.error;
	}
	throw new Error("stream ended without terminal event");
}

async function rpc(port: number, token: string, method: string, params: Record<string, unknown> = {}) {
	const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: token,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	if (res.status !== 200) return { status: res.status, result: null, error: null };
	const text = await res.text();
	const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
	const payload = dataLine ? (JSON.parse(dataLine.slice(5).trim()) as { result?: unknown; error?: unknown }) : {};
	return { status: res.status, result: payload.result ?? null, error: payload.error ?? null };
}

function makePort(opts: {
	id?: string | (() => string | undefined);
	tag: string;
	active?: () => boolean;
	convId?: () => string | undefined;
	onEmergencyCleanup?: () => void;
}): SessionPort {
	const id = opts.id;
	return {
		sessionId: typeof id === "function" ? id : () => id,
		streamSimple: () => okStream(opts.tag),
		hasActiveTurn: opts.active ?? (() => false),
		conversationId: opts.convId ?? (() => undefined),
		onEmergencyCleanup: opts.onEmergencyCleanup,
	};
}

afterEach(async () => {
	await __resetRealmForTests();
});

describe("runtime: bridgeRealm identity & brand check", () => {
	it("returns one singleton realm and shared SessionStore across callers", () => {
		const r1 = bridgeRealm();
		const r2 = bridgeRealm();
		expect(r1).toBe(r2);
		expect(r1.store).toBe(r2.store);
	});

	it("accepts a cross-reload branded realm on globalThis without instanceof and replaces unbranded values", () => {
		const REALM_KEY = Symbol.for("pi-antigravity-bridge.runtime");
		const REALM_BRAND = Symbol.for("pi-antigravity-bridge.realm.brand");
		const foreign = { [REALM_BRAND]: true, marker: "reloaded" };
		Reflect.set(globalThis, REALM_KEY, foreign);
		expect(bridgeRealm()).toBe(foreign);

		Reflect.set(globalThis, REALM_KEY, { fake: true });
		const fresh = bridgeRealm();
		expect(fresh).not.toEqual({ fake: true });
		expect(Reflect.get(fresh, REALM_BRAND)).toBe(true);
	});

	it("liveSessionId reads valid ids and returns undefined on missing/empty/throwing managers", () => {
		expect(liveSessionId(null)).toBeUndefined();
		expect(liveSessionId({})).toBeUndefined();
		expect(liveSessionId({ getSessionId: () => "" })).toBeUndefined();
		expect(liveSessionId({ getSessionId: () => { throw new Error("boom"); } })).toBeUndefined();
		expect(liveSessionId({ getSessionId: () => "sess-42" })).toBe("sess-42");
	});
});

describe("runtime: streamSimple routing", () => {
	it("routes by exact sessionId, prefixed sessionId, and newest overlapping reload member", async () => {
		const realm = bridgeRealm();
		const a = realm.join(makePort({ id: "sess-a", tag: "from-a" }));
		const b = realm.join(makePort({ id: "sess-b", tag: "from-b" }));

		const mA = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-a" }));
		const mB = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-b" }));
		const mPrefixed = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-a:sub-1" }));
		expect(mA.content[0]).toEqual({ type: "text", text: "from-a" });
		expect(mB.content[0]).toEqual({ type: "text", text: "from-b" });
		expect(mPrefixed.content[0]).toEqual({ type: "text", text: "from-a" });

		// Reload overlap: newer member with same sessionId wins
		const aReloaded = realm.join(makePort({ id: "sess-a", tag: "from-a-reloaded" }));
		const mReload = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-a" }));
		expect(mReload.content[0]).toEqual({ type: "text", text: "from-a-reloaded" });

		await a.leave();
		await b.leave();
		await aReloaded.leave();
	});

	it("falls back only when a single member exists; fails closed on zero or ambiguous multi-session", async () => {
		const realm = bridgeRealm();
		const zero = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT));
		expect(zero.stopReason).toBe("error");
		expect(zero.errorMessage).toMatch(/no live session/i);

		const a = realm.join(makePort({ id: "sess-a", tag: "only-a" }));
		const single = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT));
		expect(single.stopReason).toBe("stop");
		expect(single.content[0]).toEqual({ type: "text", text: "only-a" });

		const b = realm.join(makePort({ id: "sess-b", tag: "from-b" }));
		const ambiguousNoId = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT));
		expect(ambiguousNoId.stopReason).toBe("error");
		const ambiguousUnknown = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-unknown" }));
		expect(ambiguousUnknown.stopReason).toBe("error");

		await a.leave();
		await b.leave();
	});

	it("routes summarizer calls by claimed AbortSignal, keeps exact/prefix precedence, and ignores departed members", async () => {
		const realm = bridgeRealm();
		const compactSignal = new AbortController().signal;
		const a = realm.join(makePort({ id: "sess-a", tag: "from-a" }));
		const b = realm.join(makePort({ id: "sess-b", tag: "from-b" }));

		// Session B compacts: synthetic sessionId + its own AbortSignal
		b.claim(compactSignal);
		const compacted = await collectFinal(
			realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "0197ffff-7bbc-7f00-0000-000000000000", signal: compactSignal }),
		);
		expect(compacted.stopReason).toBe("stop");
		expect(compacted.content[0]).toEqual({ type: "text", text: "from-b" });

		// Missing sessionId with claimed signal also routes to claimant
		const noId = await collectFinal(realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { signal: compactSignal }));
		expect(noId.stopReason).toBe("stop");
		expect(noId.content[0]).toEqual({ type: "text", text: "from-b" });

		// Exact and prefixed sessionId still outrank a claim held by another member
		const exact = await collectFinal(
			realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-a", signal: compactSignal }),
		);
		expect(exact.content[0]).toEqual({ type: "text", text: "from-a" });
		const prefixed = await collectFinal(
			realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "sess-a:sub", signal: compactSignal }),
		);
		expect(prefixed.content[0]).toEqual({ type: "text", text: "from-a" });

		// Unclaimed synthetic id still fails closed in multi-session realm
		const unclaimed = await collectFinal(
			realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "synthetic-unclaimed", signal: new AbortController().signal }),
		);
		expect(unclaimed.stopReason).toBe("error");

		// Claim from a departed member routes nowhere (fails closed)
		const deadSignal = new AbortController().signal;
		const c = realm.join(makePort({ id: "sess-c", tag: "from-c" }));
		c.claim(deadSignal);
		await c.leave();
		const dead = await collectFinal(
			realm.streamSimple(FAKE_MODEL, EMPTY_CONTEXT, { sessionId: "synthetic-dead", signal: deadSignal }),
		);
		expect(dead.stopReason).toBe("error");

		await a.leave();
		await b.leave();
	});
});

describe("runtime: shared MCP listener, refcounted teardown, and fail-closed realm routing", () => {
	it("shares one HTTP listener with isolated per-session tokens and keeps artifacts until last session leaves", async () => {
		const realm = bridgeRealm();
		let aActive = false;
		let bActive = false;
		const a = realm.join(makePort({ id: "a", tag: "a", active: () => aActive, convId: () => "conv-a" }));
		const b = realm.join(makePort({ id: "b", tag: "b", active: () => bActive, convId: () => "conv-b" }));

		const ra = await a.attachBridge(
			{
				listTools: () => [{ name: "tool_a", description: "a", inputSchema: { type: "object", properties: {} } }],
				onToolCall: async () => ({ content: [{ type: "text", text: "res-a" }], isError: false }),
				onApproval: (ticket) => ra.handle!.approvals.resolve(ticket, { allow: true }),
			},
			() => {},
		);
		const rb = await b.attachBridge(
			{
				listTools: () => [{ name: "tool_b", description: "b", inputSchema: { type: "object", properties: {} } }],
				onToolCall: async () => ({ content: [{ type: "text", text: "res-b" }], isError: false }),
				onApproval: (ticket) => rb.handle!.approvals.resolve(ticket, { allow: false, reason: "deny-b" }),
			},
			() => {},
		);

		expect(ra.ok).toBe(true);
		expect(ra.first).toBe(true);
		expect(rb.ok).toBe(true);
		expect(rb.first).toBe(false);
		expect(ra.handle!.port).toBe(rb.handle!.port);
		expect(ra.handle!.realmToken).toBe(rb.handle!.realmToken);
		expect(ra.handle!.token).not.toBe(rb.handle!.token);
		expect(bridgeMcpConfigExists()).toBe(true);

		// Stage a fake realm hook script to verify child leave preserves it
		const hookScript = approvalHookScriptPath();
		fs.mkdirSync(path.dirname(hookScript), { recursive: true });
		fs.writeFileSync(hookScript, "// test hook\n", { mode: 0o600 });

		// Per-session route tokens dispatch independently
		const listA = await rpc(ra.handle!.port, ra.handle!.token, "tools/list");
		const listB = await rpc(rb.handle!.port, rb.handle!.token, "tools/list");
		expect((listA.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(["tool_a"]);
		expect((listB.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(["tool_b"]);

		// realmToken routes to single active streaming session, fails closed when 0 or 2 active
		const realmListIdle = await rpc(ra.handle!.port, ra.handle!.realmToken, "tools/list");
		expect((realmListIdle.result as { tools: unknown[] }).tools).toEqual([]);

		aActive = true;
		const realmCallA = await rpc(ra.handle!.port, ra.handle!.realmToken, "tools/call", { name: "tool_a", arguments: {} });
		expect((realmCallA.result as { content: Array<{ text: string }> }).content[0].text).toBe("res-a");

		// Both streaming: realmToken tools/call fails closed, but /approval disambiguates by conversationId
		bActive = true;
		const realmCallAmbig = await rpc(ra.handle!.port, ra.handle!.realmToken, "tools/call", { name: "tool_a", arguments: {} });
		expect((realmCallAmbig.result as { isError: boolean }).isError).toBe(true);

		const apprB = await fetch(`http://127.0.0.1:${ra.handle!.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: ra.handle!.realmToken },
			body: JSON.stringify({ conversationId: "conv-b", toolCall: { name: "run_command", args: {} } }),
		});
		const { ticket: tB } = (await apprB.json()) as { ticket: string };
		const decB = await (
			await fetch(`http://127.0.0.1:${ra.handle!.port}/approval/${tB}`, {
				headers: { [TOKEN_HEADER]: ra.handle!.realmToken },
			})
		).json();
		expect(decB).toEqual({ decision: "deny", reason: "deny-b" });

		// Ambiguous approval (no conversationId while both streaming) fails closed
		const apprAmbig = await fetch(`http://127.0.0.1:${ra.handle!.port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: ra.handle!.realmToken },
			body: JSON.stringify({ toolCall: { name: "run_command", args: {} } }),
		});
		const { ticket: tAmbig } = (await apprAmbig.json()) as { ticket: string };
		const decAmbig = await (
			await fetch(`http://127.0.0.1:${ra.handle!.port}/approval/${tAmbig}`, {
				headers: { [TOKEN_HEADER]: ra.handle!.realmToken },
			})
		).json();
		expect(decAmbig).toMatchObject({ decision: "deny" });

		// Child B leaves: B's token is revoked (403), but listener, A's token, bridge dir, and hook script survive
		await rb.handle!.close();
		await b.leave();
		expect((await rpc(ra.handle!.port, rb.handle!.token, "tools/list")).status).toBe(403);
		expect((await rpc(ra.handle!.port, ra.handle!.token, "tools/list")).status).toBe(200);
		expect(bridgeMcpConfigExists()).toBe(true);
		expect(fs.existsSync(hookScript)).toBe(true);

		// Last session A leaves: listener closes, bridge dir and hook script are removed
		await ra.handle!.close();
		await a.leave();
		expect(bridgeMcpConfigExists()).toBe(false);
		expect(fs.existsSync(hookScript)).toBe(false);
	});

	it("runs emergencyCleanup across all live members without overwriting siblings", async () => {
		const realm = bridgeRealm();
		const cleaned: string[] = [];
		const a = realm.join(makePort({ id: "a", tag: "a", onEmergencyCleanup: () => cleaned.push("a") }));
		const b = realm.join(makePort({ id: "b", tag: "b", onEmergencyCleanup: () => cleaned.push("b") }));

		realm.emergencyCleanup();
		expect(cleaned).toEqual(["a", "b"]);

		await a.leave();
		await b.leave();
	});

	it("handles concurrent attachBridge and a member leaving before startup finishes", async () => {
		const realm = bridgeRealm();
		const a = realm.join(makePort({ id: "a", tag: "a" }));
		const b = realm.join(makePort({ id: "b", tag: "b" }));
		const deps = {
			listTools: () => [],
			onToolCall: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
		};

		const pA = a.attachBridge(deps, () => {});
		const pB = b.attachBridge(deps, () => {});
		const [ra, rb] = await Promise.all([pA, pB]);
		expect(ra.ok && rb.ok).toBe(true);
		expect(ra.handle!.port).toBe(rb.handle!.port);
		expect([ra.first, rb.first].sort()).toEqual([false, true]);

		await a.leave();
		await b.leave();
		expect(bridgeMcpConfigExists()).toBe(false);
	});

	it("returns ok:false and tears down cleanly when the sole member leaves before attachBridge resolves", async () => {
		const realm = bridgeRealm();
		const a = realm.join(makePort({ id: "a", tag: "a" }));
		const attachPromise = a.attachBridge(
			{
				listTools: () => [],
				onToolCall: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
			},
			() => {},
		);
		// Leave immediately while startMcpServer is still binding
		await a.leave();
		// Second leave is idempotent
		await a.leave();
		const res = await attachPromise;
		expect(res.ok).toBe(false);
		expect(res.reason).toMatch(/ended before/i);
		expect(bridgeMcpConfigExists()).toBe(false);
	});
});
