import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { normalizeContext, type Api, type AssistantMessage, type Message, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { createStreamSimple, ToolRoundTrips } from "../src/provider.js";
import { _resetQuotaMemoForTesting, quotaMemoArm } from "../src/quota-memo.js";
import { SessionStore } from "../src/sessions.js";
import type { DriverActivity, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.js";

const notice = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 153h38m14s";
const thirdPartyNotice =
	"⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 40h2m16s.";
const looseNotice = "Daily quota reached for this model. Try again tomorrow.";
const authNotice = "⚠ Authentication required. Please run `agy acp --login` and retry.";
const executor404 = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
const executor503 =
	'⚠ agent executor error: generating and executing: request failed: Post "https://dailycloudcode-pa.googleapis.com/v1internal:generateContent": Service Unavailable';
const error = "agy rate limit (ResourceExhausted): Antigravity quota exhausted; resets in 153h38m14s";
const toolActivities: DriverActivity[] = [
	{ type: "tool_start", name: "read", args: { path: "/tmp/x" } },
	{ type: "tool_done", name: "read", args: { path: "/tmp/x" }, output: "x" },
];

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000,
	maxTokens: 1000,
};
const proModel: Model<Api> = { ...model, id: "gemini-pro", name: "Gemini Pro" };

interface Script {
	response?: string;
	activities?: DriverActivity[];
	status?: TurnOutcome["status"];
	aborted?: boolean;
	error?: string;
	conversationId?: string;
	throwOnRun?: Error;
}

const dirs: string[] = [];
beforeEach(() => {
	_resetQuotaMemoForTesting();
	vi.stubEnv("AGY_DIGEST", "1");
	vi.stubEnv("AGY_SYSTEM_PROMPT", "off");
});
afterEach(() => {
	_resetQuotaMemoForTesting();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function harness(scripts: Script[], engine: "acp" | "stream-json" = "stream-json") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
	dirs.push(dir);
	const requests: DriverTurnRequest[] = [];
	const driver = {
		run: async (request: DriverTurnRequest) => {
			requests.push(request);
			const script = scripts.shift() ?? {};
			if (script.throwOnRun) throw script.throwOnRun;
			const queue = [...(script.activities ?? [])];
			return {
				id: "turn",
				next: async () => queue.shift() ?? null,
				pushExternal: () => {},
				outcome: Promise.resolve({
					status: script.status ?? "OK",
					response: script.response ?? "",
					finished: true,
					aborted: script.aborted ?? false,
					conversationId: script.conversationId ?? "conv",
					error: script.error,
				}),
			};
		},
		reentry: () => null,
	} as unknown as TurnDriver;
	const roundTrips = new ToolRoundTrips(driver);
	const stream = createStreamSimple({
		entries: [
			{ id: "gemini-flash", full: "gemini-3.6-flash" },
			{ id: "gemini-pro", full: "gemini-3.6-pro" },
		],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		...(engine === "acp" ? { acpDriver: driver } : {}),
		engine,
		roundTrips,
	});
	return {
		dir,
		requests,
		roundTrips,
		run: async (messages: string[], withModel: Model<Api> = model) => {
			const context = normalizeContext({
				messages: messages.map((content) => ({ role: "user" as const, content, timestamp: 1 })),
			});
			const events = [];
			for await (const event of stream(withModel, context, { cwd: dir } as SimpleStreamOptions)) {
				events.push(event);
			}
			const last = events.at(-1);
			assert.ok(last && (last.type === "done" || last.type === "error"));
			return last;
		},
	};
}

function assertRetryable(event: Awaited<ReturnType<ReturnType<typeof harness>["run"]>>): AssistantMessage {
	assert.equal(event.type, "error");
	if (event.type !== "error") throw new Error("unreachable");
	assert.equal(event.reason, "error");
	assert.equal(isRetryableAssistantError(event.error), true);
	return event.error;
}

function assertFastFail(event: Awaited<ReturnType<ReturnType<typeof harness>["run"]>>): AssistantMessage {
	assert.equal(event.type, "error");
	if (event.type !== "error") throw new Error("unreachable");
	assert.equal(event.reason, "error");
	assert.equal(isRetryableAssistantError(event.error), false);
	return event.error;
}

for (const engine of ["stream-json", "acp"] as const) {
	test(`${engine}: result-only Individual and Third-party (#39) notices are retryable errors`, async () => {
		const h1 = harness([{ response: notice }], engine);
		const err1 = assertRetryable(await h1.run(["hello"]));
		assert.equal(err1.errorMessage, error);

		_resetQuotaMemoForTesting();
		const h2 = harness([{ response: thirdPartyNotice }], engine);
		const err2 = assertRetryable(await h2.run(["hello"]));
		assert.equal(
			err2.errorMessage,
			"agy rate limit (ResourceExhausted): Antigravity quota exhausted; resets in 40h2m16s",
		);
	});
}

test("split streamed notice without result is an error and arms the memo", async () => {
	const h = harness([
		{ activities: [{ type: "text", delta: notice.slice(0, 35) }, { type: "text", delta: notice.slice(35) }] },
		{ response: "ok" },
	]);
	const err = assertRetryable(await h.run(["hello"]));
	assert.equal(err.errorMessage, error);
	assert.equal(h.requests.length, 1);

	// Split-streamed strict notice also arms the memo.
	const second = assertRetryable(await h.run(["second"]));
	assert.match(second.errorMessage ?? "", /restart pi to force a fresh attempt/);
	assert.equal(h.requests.length, 1);
});

test("quota does not bind a first turn and re-delivers context after reset", async () => {
	const h = harness([{ response: notice }, { response: "ok" }]);
	assertRetryable(await h.run(["missed"]));
	// Simulate process restart / window expiry so the follow-up reaches the driver.
	_resetQuotaMemoForTesting();
	const event = await h.run(["missed", "next"]);
	assert.equal(event.type, "done");
	assert.equal(h.requests[1].conversationId, null);
	assert.match(h.requests[1].prompt, /missed/);
});

test("quota preserves a bound watermark and re-delivers missed context after reset", async () => {
	const h = harness([{ response: "ok" }, { response: notice }, { response: "ok" }]);
	assert.equal((await h.run(["first"])).type, "done");
	assertRetryable(await h.run(["first", "missed"]));
	_resetQuotaMemoForTesting();
	const event = await h.run(["first", "missed", "next"]);
	assert.equal(event.type, "done");
	assert.equal(h.requests[2].conversationId, "conv");
	assert.match(h.requests[2].prompt, /missed/);
});

test("notice whitespace, optional glyph and reset, and recovered full result", async () => {
	const base = "Individual quota reached. Please upgrade your subscription to increase your limits.";
	for (const response of [` \n${base}\n`, `⚠ ${base}\nResets in 5m`]) {
		_resetQuotaMemoForTesting();
		const err = assertRetryable(
			await harness([{ response, activities: [{ type: "text", delta: response.slice(0, 15) }] }]).run(["hello"]),
		);
		assert.equal(
			err.errorMessage,
			`agy rate limit (ResourceExhausted): Antigravity quota exhausted${response.includes("5m") ? "; resets in 5m" : ""}`,
		);
	}
});

test("a recreated conversation is invalidated even on quota, auth, and executor notices", async () => {
	for (const noticeResponse of [notice, authNotice, executor404]) {
		_resetQuotaMemoForTesting();
		const h = harness([{ response: "ok" }, { response: noticeResponse, conversationId: "new" }, { response: "ok" }]);
		assert.equal((await h.run(["first"])).type, "done");
		const second = await h.run(["first", "missed"]);
		assert.equal(second.type, "error");
		_resetQuotaMemoForTesting();
		const third = await h.run(["first", "missed", "next"]);
		assert.equal(third.type, "done");
		assert.equal(h.requests[2].conversationId, null);
		assert.match(h.requests[2].prompt, /first/);
	}
});

test("ordinary discussion, quoted notices, divergent stream, and long essays remain successful", async () => {
	const longEssay = `Individual quota reached. ${"Details about quota handling. ".repeat(15)}`;
	for (const response of [
		`About quota: ${notice}`,
		`"${notice}"`,
		`\`\`\`${notice}\`\`\``,
		longEssay,
	]) {
		const event = await harness([{ response }]).run(["hello"]);
		assert.equal(event.type, "done");
		if (event.type === "done") {
			assert.equal(event.message.content[0]?.type === "text" && event.message.content[0].text, response);
		}
	}
	// Divergent streamed text vs outcome.response must not misclassify.
	const div = await harness([
		{ response: notice, activities: [{ type: "text", delta: "Here is your requested explanation." }] },
	]).run(["hello"]);
	assert.equal(div.type, "done");
});

// Post-activity strict vs loose classification (issue #43).
test("strict quota notice after thought or tool activity settles as retryable error (#43)", async () => {
	for (const activities of [
		[{ type: "thought", tokens: 12 }] as DriverActivity[],
		toolActivities,
		[...toolActivities, { type: "text", delta: thirdPartyNotice }] as DriverActivity[],
	]) {
		_resetQuotaMemoForTesting();
		const resp = activities.length === 3 ? thirdPartyNotice : notice;
		const err = assertRetryable(await harness([{ response: resp, activities }]).run(["hello"]));
		assert.match(err.errorMessage ?? "", /^agy rate limit \(ResourceExhausted\):/);
	}
});

test("loose quota notice after thought or tool activity stays done (#43)", async () => {
	for (const activities of [
		[{ type: "thought", tokens: 1 }] as DriverActivity[],
		toolActivities,
		[...toolActivities, { type: "text", delta: looseNotice }] as DriverActivity[],
	]) {
		const event = await harness([{ response: looseNotice, activities }]).run(["hello"]);
		assert.equal(event.type, "done");
	}
});

test("strict quota notice preceded by prose in the same post-activity text run stays done (#43)", async () => {
	const combined = `I finished checking the file. ${notice}`;
	const event = await harness([
		{ response: combined, activities: [...toolActivities, { type: "text", delta: combined }] },
	]).run(["hello"]);
	assert.equal(event.type, "done");
});

// Auth notices & driver auth error reclassification (934abca + #43).
test("text-only auth notice and post-tool strict auth notice settle fail-fast", async () => {
	const err1 = assertFastFail(await harness([{ response: authNotice }]).run(["hello"]));
	assert.match(err1.errorMessage ?? "", /agy acp --login/);

	const err2 = assertFastFail(
		await harness([{ response: authNotice, activities: [...toolActivities, { type: "text", delta: authNotice }] }]).run([
			"hello",
		]),
	);
	assert.match(err2.errorMessage ?? "", /agy acp --login/);
});

test("post-tool work reports mentioning auth or expired tokens stay done", async () => {
	for (const response of [
		"The token expired, so I refreshed it and reran the tests.",
		"Authentication required for that endpoint; I added middleware.",
		"I hit an authentication required error mid-task, retried once, and the job completed.",
	]) {
		const event = await harness([
			{ response, activities: [...toolActivities, { type: "text", delta: response }] },
		]).run(["hello"]);
		assert.equal(event.type, "done");
	}
});

test("driver ERROR and driver-start-failed with auth wording reclassify to fail-fast login hint", async () => {
	const err1 = assertFastFail(
		await harness([{ status: "ERROR", error: "UNAUTHENTICATED: invalid token" }]).run(["hello"]),
	);
	assert.match(err1.errorMessage ?? "", /agy acp --login/);

	const err2 = assertFastFail(
		await harness([{ throwOnRun: new Error("request failed with HTTP 401 Unauthorized") }]).run(["hello"]),
	);
	assert.match(err2.errorMessage ?? "", /agy acp --login/);
});

// Executor/backend notices (issue #50) + ordering pin.
test("executor 404/503/429 notices settle as retryable errors (text-only and post-activity, #50)", async () => {
	for (const script of [
		{ response: executor404 },
		{ response: executor503, activities: toolActivities },
		{ response: executor503, activities: [...toolActivities, { type: "text", delta: executor503 }] as DriverActivity[] },
		{ response: "⚠ RESOURCE_EXHAUSTED (code 429): The backend reported capacity exhaustion." },
	]) {
		const err = assertRetryable(await harness([script]).run(["hello"]));
		assert.equal(err.errorMessage, "agy server error: Antigravity backend failed transiently");
	}
});

test("text-only ⚠ UNAUTHENTICATED grpc notice keeps the auth fail-fast path (ordering pin)", async () => {
	const err = assertFastFail(
		await harness([
			{ response: "⚠ UNAUTHENTICATED (code 401): Requested entity requires an authenticated session." },
		]).run(["hello"]),
	);
	assert.match(err.errorMessage ?? "", /agy acp --login/);
});

test("⚠ Warning prose after tool activity stays done", async () => {
	const response = "⚠ Warning: this will delete files in the target directory. Continue?";
	const event = await harness([
		{ response, activities: [...toolActivities, { type: "text", delta: response }] },
	]).run(["hello"]);
	assert.equal(event.type, "done");
});

test("native errors and aborts retain their reasons even when notice text is present", async () => {
	for (const script of [
		{ response: notice, status: "ERROR" as const, error: "native failure" },
		{ response: notice, aborted: true },
	]) {
		const event = await harness([script]).run(["hello"]);
		assert.equal(event.type, "error");
		if (event.type === "error") {
			assert.equal(event.reason, script.aborted ? "aborted" : "error");
			assert.equal(event.error.errorMessage, script.aborted ? "Operation aborted" : "native failure");
		}
	}
});

// Quota-reset memo (issue #61).
test("quota settle memoizes the model: next attempt fails without a driver call (#61)", async () => {
	const h = harness([{ response: notice }]);
	assertRetryable(await h.run(["turn one"]));
	assert.equal(h.requests.length, 1);

	const second = assertRetryable(await h.run(["turn two"]));
	assert.match(second.errorMessage ?? "", /^agy rate limit \(ResourceExhausted\): Antigravity quota exhausted; resets in /);
	assert.match(second.errorMessage ?? "", /restart pi to force a fresh attempt/);
	assert.equal(h.requests.length, 1);
});

test("memo is keyed per model: another model still reaches the driver (#61)", async () => {
	const h = harness([{ response: notice }, { response: "ok", conversationId: "conv-pro" }]);
	assertRetryable(await h.run(["turn one"], model));
	const second = await h.run(["turn two"], proModel);
	assert.equal(second.type, "done");
	assert.equal(h.requests.length, 2);
});

test("loose or reset-less quota notices settle as errors but never arm the memo (#61)", async () => {
	for (const resp of [looseNotice, "Quota reached for this model. Resets in 40h0m0s."]) {
		_resetQuotaMemoForTesting();
		const h = harness([{ response: resp }, { response: "ok" }]);
		assertRetryable(await h.run(["turn one"]));
		const second = await h.run(["turn two"]);
		assert.equal(second.type, "done");
		assert.equal(h.requests.length, 2);
	}
});

test("memo expires after reset window and allows the model to reach agy again (#61)", async () => {
	const h = harness([{ response: notice }, { response: "ok" }]);
	assertRetryable(await h.run(["turn one"]));
	assertRetryable(await h.run(["turn two"]));
	assert.equal(h.requests.length, 1);

	vi.useFakeTimers();
	vi.setSystemTime(Date.now() + 154 * 60 * 60 * 1000);
	const third = await h.run(["turn three"]);
	assert.equal(third.type, "done");
	assert.equal(h.requests.length, 2);
});

function userMessage(content: string): Message {
	return { role: "user", content, timestamp: 1 };
}

function toolResult(callId: string, text: string): Message {
	return {
		role: "toolResult",
		toolCallId: callId,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	} as unknown as Message;
}

function scriptedHandle(activities: DriverActivity[], outcome: Partial<TurnOutcome> = {}): TurnHandle {
	return {
		id: "turn",
		next: async () => activities.shift() ?? null,
		pushExternal: (activity) => activities.push(activity),
		outcome: Promise.resolve({
			status: "OK",
			response: looseNotice,
			finished: true,
			aborted: false,
			conversationId: "conv",
			...outcome,
		}),
	};
}

async function terminal(stream: ReturnType<ReturnType<typeof createStreamSimple>>) {
	const events = [];
	for await (const event of stream) events.push(event);
	const last = events.at(-1);
	assert.ok(last && (last.type === "done" || last.type === "error"));
	return last;
}

test("pending park bypasses live quota memo so toolResult continuation reaches agy (#61)", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
	dirs.push(dir);
	const parked = scriptedHandle([{ type: "text", delta: "all done" }], { response: "all done" });
	const driver = {
		activeHandle: parked,
		kickIdle: () => {},
		reentry: () => parked,
		snapshot: () => ({ conversationId: "conv" }),
		run: async () => parked,
	} as unknown as TurnDriver;
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	const pending = roundTrips.onToolCall("call-memo", "read", {}, new AbortController().signal);
	// Arm memo for gemini-flash while the park is live.
	quotaMemoArm("gemini-flash", "40h");
	const stream = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		roundTrips,
	});
	const options = { cwd: dir } as SimpleStreamOptions;
	// Pending park exists -> must bypass memo and deliver toolResult.
	const cont = await terminal(
		stream(model, normalizeContext({ messages: [userMessage("first"), toolResult("call-memo", "ok")] }), options),
	);
	assert.equal(cont.type, "done");
	const resolved = await pending;
	assert.ok(!("escalated" in resolved));
});

test("a parked bridge call keeps toolUse and a loose-prose continuation resumes its binding", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
	dirs.push(dir);
	const requests: DriverTurnRequest[] = [];
	const parked = scriptedHandle([{ type: "text", delta: looseNotice }], { response: looseNotice });
	const driver = {
		activeHandle: parked,
		kickIdle: () => {},
		reentry: () => parked,
		snapshot: () => ({ conversationId: "conv" }),
		run: async (request: DriverTurnRequest) => {
			requests.push(request);
			return requests.length === 1 ? parked : scriptedHandle([], { response: "ok" });
		},
	} as unknown as TurnDriver;
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	const result = roundTrips.onToolCall("call-1", "read", {}, new AbortController().signal);
	const stream = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		roundTrips,
	});
	const options = { cwd: dir } as SimpleStreamOptions;
	const first = await terminal(stream(model, normalizeContext({ messages: [userMessage("first")] }), options));
	assert.equal(first.type, "done");
	if (first.type !== "done") return;
	assert.equal(first.reason, "toolUse");
	assert.deepEqual(first.message.content.find((block) => block.type === "toolCall"), {
		type: "toolCall",
		id: "call-1",
		name: "read",
		arguments: {},
	});

	const continuation = await terminal(
		stream(
			model,
			normalizeContext({
				messages: [userMessage("first"), toolResult("call-1", "file contents")],
			}),
			options,
		),
	);
	assert.equal(continuation.type, "done");
	if (continuation.type !== "done") return;
	assert.equal(continuation.reason, "stop");
	assert.equal(continuation.message.content[0]?.type === "text" && continuation.message.content[0].text, looseNotice);
	const resolved = await result;
	assert.ok(!("escalated" in resolved));
	assert.deepEqual(resolved.content, [{ type: "text", text: "file contents" }]);
	assert.equal(requests.length, 1, "continuation reattaches without starting a new turn");

	const next = await terminal(
		stream(
			model,
			normalizeContext({
				messages: [userMessage("first"), toolResult("call-1", "file contents"), userMessage("next")],
			}),
			options,
		),
	);
	assert.equal(next.type, "done");
	assert.equal(requests[1].conversationId, "conv");
	assert.equal(requests[1].prompt, "next");
});

test("live continuation redelivers a tool result and preserves native stop or error", async () => {
	for (const failure of [false, true]) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
		dirs.push(dir);
		const requests: DriverTurnRequest[] = [];
		const active = scriptedHandle([{ type: "thought", tokens: 1 }], { response: "" });
		// The escalated bridge call already parked on the earlier pi pass.
		active.pushExternal = () => {};
		const driver = {
			activeHandle: active,
			kickIdle: () => {},
			reentry: () => active,
			run: async (request: DriverTurnRequest) => {
				requests.push(request);
				if (requests.length > 1) return scriptedHandle([], { response: "ok" });
				return scriptedHandle([], failure ? { status: "ERROR", error: "native failure" } : { response: looseNotice });
			},
		} as unknown as TurnDriver;
		const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
		await roundTrips.onToolCall("call-2", "read", {}, new AbortController().signal);
		roundTrips.stampConversation("conv");
		const stream = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips,
		});
		const options = { cwd: dir } as SimpleStreamOptions;
		const event = await terminal(
			stream(
				model,
				normalizeContext({
					messages: [userMessage("first"), toolResult("call-2", "late file contents")],
				}),
				options,
			),
		);
		assert.equal(requests.length, 1);
		assert.equal(requests[0].conversationId, "conv");
		assert.match(requests[0].prompt, /Late tool delivery/);
		assert.match(requests[0].prompt, /late file contents/);
		if (failure) {
			assert.equal(event.type, "error");
			if (event.type === "error") assert.equal(event.error.errorMessage, "native failure");
		} else {
			assert.equal(event.type, "done");
			if (event.type === "done") {
				assert.equal(event.reason, "stop");
				assert.equal(event.message.content[0]?.type === "text" && event.message.content[0].text, looseNotice);
			}
		}
		const next = await terminal(
			stream(
				model,
				normalizeContext({
					messages: [userMessage("first"), toolResult("call-2", "late file contents"), userMessage("next")],
				}),
				options,
			),
		);
		assert.equal(next.type, "done");
		assert.equal(requests[1].conversationId, failure ? null : "conv");
		if (failure) assert.match(requests[1].prompt, /first/);
		else assert.equal(requests[1].prompt, "next");
	}
});
