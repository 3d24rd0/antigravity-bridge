// AcpDriver integration tests against a scripted fake ACP server
// (tests/helpers/fake-acp-server.mjs, spawned over stdio). No quota, no
// network: the fake speaks the exact wire shape captured in probe-logs/.

import { afterAll, describe, test, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpDriver } from "../src/acp/driver.js";
import type { AcpPermissionHandler } from "../src/acp/connection.js";
import type { DriverActivity } from "../src/driver-types.js";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const SESSION_ID = "fake-session-0001";

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-driver-"));
}

interface DriverRun {
	driver: AcpDriver;
	handle: Awaited<ReturnType<AcpDriver["run"]>>;
	activities: DriverActivity[];
	_logPath: string;
	cleanup: () => void;
}

async function runDriver(
	scenario: string,
	opts: {
		prompt?: string;
		images?: Array<{ data: string; mimeType: string }>;
		contextBlock?: { uri: string; title?: string; text: string };
		fallback?: { prompt: string; contextBlock?: { uri: string; text: string } };
		conversationId?: string | null;
		timeoutMin?: number;
		skipPermissions?: boolean;
		usageEstimate?: "estimate" | "direct" | "off";
		onPermissionRequest?: AcpPermissionHandler;
		gateActive?: () => boolean;
		permissionParkMs?: number;
		signal?: AbortSignal;
		log?: (msg: string, data?: unknown) => void;
		onLogPath?: (logPath: string) => void;
		onHandle?: (
			handle: Awaited<ReturnType<AcpDriver["run"]>>,
			driver: AcpDriver,
		) => void;
	} = {},
): Promise<DriverRun> {
	const dir = tmpDir();
	const logPath = path.join(dir, "fake-log.jsonl");
	// Exposed before the first await so a test can watch the fake's request log
	// instead of sleeping a fixed number of milliseconds and hoping.
	opts.onLogPath?.(logPath);
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: scenario, ACP_FAKE_LOG: logPath },
		usageEstimate: opts.usageEstimate,
		onPermissionRequest: opts.onPermissionRequest,
		gateActive: opts.gateActive,
		permissionParkMs: opts.permissionParkMs,
		log: opts.log ?? (() => {}),
	});
	const activities: DriverActivity[] = [];
	const controller = new AbortController();
	const handle = await driver.run({
		cwd: dir,
		model: "gemini-3.8-flash",
		effort: "low",
		mode: "accept-edits",
		skipPermissions: opts.skipPermissions ?? true,
		conversationId: opts.conversationId ?? null,
		prompt: opts.prompt ?? "hi",
		images: opts.images,
		contextBlock: opts.contextBlock,
		fallback: opts.fallback,
		timeoutMin: opts.timeoutMin,
		signal: opts.signal ?? controller.signal,
	});
	const collecting = (async () => {
		for (;;) {
			const activity = await handle.next();
			if (activity === null) return;
			activities.push(activity);
		}
	})();
	opts.onHandle?.(handle, driver);
	const outcome = await handle.outcome;
	await collecting;
	return {
		driver,
		handle,
		activities,
		cleanup: () => {
			controller.abort();
			fs.rmSync(dir, { recursive: true, force: true });
		},
		_logPath: logPath,
	};
}

function textOf(activities: DriverActivity[]): string {
	return activities
		.filter((a): a is Extract<DriverActivity, { type: "text" }> => a.type === "text")
		.map((a) => a.delta)
		.join("");
}

/** Wait until the fake server has received `method`. Wall-clock sleeps are not
 *  evidence that a turn started: under parallel load the driver can still be in
 *  setup when a 400 ms timer fires, and an abort then takes the direct-teardown
 *  branch (`promptStarted === false`) instead of probing session/cancel. */
async function waitForRequest(logPath: string, method: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (sentRequests(logPath).some((r) => r.method === method)) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`fake server never received ${method} (log: ${logPath})`);
}

function sentRequests(logPath: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const fn of cleanups) fn();
});

async function tracked(scenario: string, opts: Parameters<typeof runDriver>[1] = {}) {
	const run = await runDriver(scenario, opts);
	cleanups.push(run.cleanup);
	return run;
}

describe("acp/driver happy path", () => {
	test("streams text deltas, applies the full model slug, ends OK", async () => {
		const run = await tracked("happy", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.conversationId, SESSION_ID);
		assert.equal(outcome.response, "HELLO");
		assert.equal(textOf(run.activities), "HELLO");

		const requests = sentRequests(run._logPath);
		const setModel = requests.find((r) => r.method === "session/set_config_option") as {
			params: { configId: string; value: string };
		};
		// Gate A: full slug with the effort tier baked in.
		assert.equal(setModel.params.configId, "model");
		assert.equal(setModel.params.value, "gemini-3.8-flash-low");
		const mode = requests.find(
			(r) => r.method === "session/set_config_option" && (r.params as { configId: string }).configId === "mode",
		) as { params: { value: string } };
		assert.equal(mode.params.value, "yolo");
		const prompt = requests.find((r) => r.method === "session/prompt") as { params: { prompt: unknown[] } };
		assert.deepEqual(prompt.params.prompt, [{ type: "text", text: "hi" }]);
	});

	test("registers the bridge on session/new and session/load", async () => {
		// Load flow: session/load carries mcpServers; session/new is NOT called
		// when the load succeeds.
		const load = await tracked("load-replay", { conversationId: SESSION_ID, prompt: "live" });
		await load.handle.outcome;
		const loadReqs = sentRequests(load._logPath);
		const loaded = loadReqs.find((r) => r.method === "session/load") as { params: { mcpServers: unknown[] } };
		assert.ok(Array.isArray(loaded.params.mcpServers));
		assert.equal(loadReqs.find((r) => r.method === "session/new"), undefined);

		// Fresh flow: session/new carries mcpServers.
		const fresh = await tracked("happy", { prompt: "hi" });
		await fresh.handle.outcome;
		const newReqs = sentRequests(fresh._logPath);
		const created = newReqs.find((r) => r.method === "session/new") as { params: { mcpServers: unknown[] } };
		assert.ok(Array.isArray(created.params.mcpServers));
	});
});

describe("acp/driver load replay (run 6 rules)", () => {
	test("load timeout falls back once on the same connection", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const events: Array<{ msg: string; data: unknown }> = [];
		const realSetTimeout = setTimeout;
		const driver = new AcpDriver({ bin: process.execPath, binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "load-timeout", ACP_FAKE_LOG: logPath },
			log: (msg, data) => { events.push({ msg, data }); if (msg === "initialized") vi.useFakeTimers(); } });
		try {
			const handle = await driver.run({ cwd: dir, model: "gemini-3.8-flash", mode: "accept-edits", skipPermissions: true, conversationId: "old", prompt: "hi" });
			for (let i = 0; i < 500 && !sentRequests(logPath).some((r) => r.method === "session/load"); i++) {
				await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
			}
			assert.equal(sentRequests(logPath).filter((r) => r.method === "session/load").length, 1);
			await vi.advanceTimersByTimeAsync(20_000);
			vi.useRealTimers();
			const outcome = await handle.outcome;
			assert.equal(outcome.status, "OK");
			assert.equal(outcome.conversationId, SESSION_ID);
			assert.deepEqual(events.filter((e) => e.msg === "session-load-failed-creating-fresh"), [{ msg: "session-load-failed-creating-fresh", data: { sessionId: "old", message: "ACP session/load timed out after 20000ms; the server may still be processing the request. Run /agy doctor to inspect the connection." } }]);
			const methods = sentRequests(logPath).map((r) => r.method);
			assert.equal(methods.filter((m) => m === "initialize").length, 1);
			assert.equal(methods.filter((m) => m === "session/load").length, 1);
			assert.equal(methods.filter((m) => m === "session/new").length, 1);
			assert.equal(driver.snapshot().acp?.sessionsLoaded, 1);
			assert.equal(driver.snapshot().acp?.sessionsCreated, 1);
		} finally { vi.useRealTimers(); await driver.close("shutdown"); fs.rmSync(dir, { recursive: true, force: true }); }
	});
	test("session/load history replay never reaches pi as live text", async () => {
		const run = await tracked("load-replay", { conversationId: SESSION_ID, prompt: "live" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const text = textOf(run.activities);
		assert.equal(text, "LIVE-1LIVE-2");
		assert.ok(!text.includes("OLD"), "replay text leaked into live activities");
	});

	test("load failure falls back to a fresh session", async () => {
		const run = await tracked("load-fails", { conversationId: "gone", prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.conversationId, SESSION_ID);
	});

	test("load failure swaps in request.fallback (prompt + contextBlock) and logs session-load-fallback-applied", async () => {
		const events: Array<{ msg: string; data: unknown }> = [];
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "bound prompt",
			fallback: {
				prompt: "fresh fallback prompt",
				contextBlock: { uri: "urn:pi-bridge:context-digest/fresh/3", text: "full fresh digest" },
			},
			log: (msg, data) => events.push({ msg, data }),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.conversationId, SESSION_ID);
		assert.ok(
			events.some((e) => e.msg === "session-load-fallback-applied"),
			"must log session-load-fallback-applied",
		);
		const promptReq = sentRequests(run._logPath).find((r) => r.method === "session/prompt") as {
			params: { prompt: Array<{ type: string; text?: string; resource?: { uri: string; text: string } }> };
		};
		assert.ok(promptReq, "session/prompt must have been sent");
		const textBlock = promptReq.params.prompt.find((b) => b.type === "text");
		const resBlock = promptReq.params.prompt.find((b) => b.type === "resource");
		assert.equal(textBlock?.text, "fresh fallback prompt");
		assert.equal(resBlock?.resource?.uri, "urn:pi-bridge:context-digest/fresh/3");
		assert.equal(resBlock?.resource?.text, "full fresh digest");
	});

	test("successful session/load ignores request.fallback and ships the bound prompt", async () => {
		const events: Array<{ msg: string; data: unknown }> = [];
		const run = await tracked("load-replay", {
			conversationId: SESSION_ID,
			prompt: "bound prompt",
			fallback: {
				prompt: "fresh fallback prompt",
				contextBlock: { uri: "urn:pi-bridge:context-digest/fresh/3", text: "full fresh digest" },
			},
			log: (msg, data) => events.push({ msg, data }),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(
			events.some((e) => e.msg === "session-load-fallback-applied"),
			false,
			"must not apply fallback when session/load succeeds",
		);
		const promptReq = sentRequests(run._logPath).find((r) => r.method === "session/prompt") as {
			params: { prompt: Array<{ type: string; text?: string; resource?: { uri: string; text: string } }> };
		};
		const textBlock = promptReq.params.prompt.find((b) => b.type === "text");
		const resBlock = promptReq.params.prompt.find((b) => b.type === "resource");
		assert.equal(textBlock?.text, "bound prompt");
		assert.equal(resBlock, undefined);
	});
});

describe("acp/driver session reuse", () => {
	// Re-loading a session the server process already holds restarts agy's
	// update stream; the old stream's completion signal can then land after
	// the next session/prompt and end it early with replayed history and zero
	// usage (agy 1.5.13 race). Load once per held session (issue #21,
	// upstream 1.13.1); retries are gated on quiet live turns.
	async function nextTurn(run: DriverRun, conversationId: string) {
		const handle = await run.driver.run({
			cwd: path.dirname(run._logPath),
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId,
			prompt: "again",
		});
		while ((await handle.next()) !== null) {}
		return handle.outcome;
	}

	test("a session the connection created is prompted again without session/load", async () => {
		const run = await tracked("happy", { prompt: "hi" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "OK");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.includes("session/load"), false);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 2);
	});

	test("a loaded session is loaded once per connection", async () => {
		const run = await tracked("load-replay", { conversationId: SESSION_ID, prompt: "live" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "OK");
		const loads = sentRequests(run._logPath).filter((r) => r.method === "session/load");
		assert.equal(loads.length, 1);
	});

	// agy can drop a held session; the reload is the only restore, so a
	// failed reuse prompt must drop, reload, re-apply config, and re-prompt
	// once — only when the turn is quiet (issue #21).
	test("a failed prompt on a reused session reloads it and retries once", async () => {
		const logs: string[] = [];
		const run = await tracked("reuse-retry", { prompt: "hi", log: (msg) => logs.push(msg) });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "OK");
		assert.ok(logs.includes("session-reuse"));
		assert.ok(logs.includes("session-reload-retry"));
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.filter((m) => m === "session/load").length, 1);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 3);
		assert.match(outcome.response, /HELLO/);
	});

	// A turn that already streamed output must not retry: the re-prompt
	// would run a second generation and double native side effects.
	test("a prompt that already streamed output is not retried", async () => {
		const run = await tracked("reuse-retry-late", { prompt: "hi" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "ERROR");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.includes("session/load"), false);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 2);
		assert.match(outcome.response, /PARTIAL/);
	});

	test("a failed retry reload settles the turn ERROR", async () => {
		const run = await tracked("reuse-retry-dead", { prompt: "hi" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "ERROR");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.filter((m) => m === "session/load").length, 1);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 2);
	});
});

describe("acp/driver permission policy", () => {
	test("active gate handles native permissions even when skipping permissions", async () => {
		let calls = 0;
		const run = await tracked("permission", {
			skipPermissions: true,
			gateActive: () => true,
			onPermissionRequest: async () => { calls++; return "deny"; },
		});
		assert.equal((await run.handle.outcome).status, "OK");
		assert.equal(calls, 1);
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find((r) => r._permissionAnswer !== undefined);
		assert.equal(answer?._permissionAnswer, "deny");
	});
	test("newly active gate does not reuse an earlier allow-always decision", async () => {
		let active = false;
		let calls = 0;
		const run = await tracked("permission-twice", {
			skipPermissions: false,
			gateActive: () => active,
			onPermissionRequest: async () => { calls++; if (calls === 1) { active = true; return "always"; } return "deny"; },
		});
		assert.equal((await run.handle.outcome).status, "OK");
		assert.equal(calls, 2);
		assert.deepEqual((sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).filter((r) => r._permissionAnswer !== undefined).map((r) => r._permissionAnswer), ["always", "deny"]);
	});

	test("active gate without a handler denies despite skipPermissions", async () => {
		const run = await tracked("permission", { skipPermissions: true, gateActive: () => true });
		assert.equal((await run.handle.outcome).status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find((r) => r._permissionAnswer !== undefined);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("active gate cancels when no handler or reject option is available", async () => {
		const run = await tracked("permission-no-reject", { skipPermissions: true, gateActive: () => true });
		assert.equal((await run.handle.outcome).status, "OK");
		const response = (sentRequests(run._logPath) as Array<{ id?: number; result?: { outcome?: { outcome?: string } } }>).find((r) => r.id === 100 && r.result);
		assert.equal(response?.result?.outcome?.outcome, "cancelled");
	});

	test("request_permission is answered in-connection with allow when skipPermissions", async () => {
		const run = await tracked("permission", { prompt: "make the file" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(textOf(run.activities), "PERMIS");
		const log = sentRequests(run._logPath);
		const answer = log.find((r) => (r as { _permissionAnswer?: string })._permissionAnswer) as {
			_permissionAnswer: string;
		};
		assert.equal(answer._permissionAnswer, "allow");
	});

	test("request_permission fail-closes to reject when skipPermissions is off", async () => {
		const run = await tracked("permission", { prompt: "make the file", skipPermissions: false });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(textOf(run.activities), "PERMIS");
		const log = sentRequests(run._logPath);
		const answer = log.find((r) => (r as { _permissionAnswer?: string })._permissionAnswer) as {
			_permissionAnswer: string;
		};
		assert.equal(answer._permissionAnswer, "deny");
	});
});

describe("acp/driver permission parking", () => {
	const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

	test("a wired handler answers the request with its chosen optionId", async () => {
		let calls = 0;
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				calls += 1;
				return "allow";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 1);
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "allow");
	});

	test("esc (undefined) fail-closes to reject", async () => {
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => undefined,
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("a throwing handler fail-closes to reject", async () => {
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				throw new Error("dialog exploded");
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("an unanswered dialog times out deny", async () => {
		// Never-resolving handler: no dangling timer after the test ends.
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			permissionParkMs: 100,
			onPermissionRequest: () => new Promise(() => {}),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("allow_always is remembered for identical later requests", async () => {
		let calls = 0;
		const run = await tracked("permission-twice", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				calls += 1;
				return "always";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// The dialog runs once; the identical second request rides memory.
		assert.equal(calls, 1);
		const answers = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>)
			.filter((r) => r._permissionAnswer !== undefined)
			.map((r) => r._permissionAnswer);
		assert.deepEqual(answers, ["always", "always"]);
	});

	test("skipPermissions stays synchronous: the handler is never called", async () => {
		let calls = 0;
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: true,
			onPermissionRequest: async () => {
				calls += 1;
				return "deny";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 0);
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "allow");
	});

	test("a slow dialog pauses the turn budget instead of eating it", async () => {
		// 600ms overall budget, 900ms dialog: without the park the budget kill
		// wins; with it the turn survives the dialog.
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			timeoutMin: 0.01,
			onPermissionRequest: () => sleep(900).then(() => "allow"),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "allow");
	}, 20_000);

	test("the server dying mid-park fails the turn instead of hanging", async () => {
		const run = await tracked("permission-then-die", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: () => new Promise(() => {}),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
	});

	test("a late dialog answer after a timeout writes nothing", async () => {
		// Call 1 loses the 100ms park race and answers 300ms later (late).
		// The server waits 400ms after answer 1 before sending the identical
		// request 2: with first-wins, the late answer is forgotten (handler
		// runs again, deny); without it, request 2 would ride poisoned memory.
		let calls = 0;
		const run = await tracked("permission-late", {
			prompt: "make the file",
			skipPermissions: false,
			permissionParkMs: 100,
			onPermissionRequest: async () => {
				calls += 1;
				if (calls === 1) await sleep(300);
				return calls === 1 ? "allow" : "deny";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 2);
		const answers = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>)
			.filter((r) => r._permissionAnswer !== undefined)
			.map((r) => r._permissionAnswer);
		assert.deepEqual(answers, ["deny", "deny"]);
	}, 10_000);
});

describe("acp/driver Gate D abort", () => {
	test("cancel-unsupported (-32601) falls back to teardown and reports aborted", async () => {
		const controller = new AbortController();
		let logPath = "";
		const started = runDriver("cancel-unsupported", {
			prompt: "count",
			signal: controller.signal,
			onLogPath: (p) => {
				logPath = p;
			},
		});
		// Abort only once the prompt is on the wire: that is what makes the turn
		// "started" for the cancel probe.
		await waitForRequest(logPath, "session/prompt");
		controller.abort();
		const run = await started;
		const outcome = await run.handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(run.driver.state, "dead");
		// The -32601 probe result must be remembered per connection.
		const acp = run.driver.snapshot().acp;
		assert.ok(acp, "acp snapshot block present");
		assert.equal(acp.cancelSupported, false);
		const requests = sentRequests(run._logPath);
		const cancel = requests.find((r) => r.method === "session/cancel");
		assert.ok(cancel, "driver should have probed session/cancel first");
		run.cleanup();
	});

	test("abort teardown exit logs connection-exited as expected", async () => {
		// Regression pin: the Gate D kill used to emit a bare connection-exited
		// whose stderr tail the extension sink console.error'd into the pi UI
		// (raw google3 stack dump on every Esc). The driver must mark teardown
		// exits expected so the sink keeps them out of the transcript.
		const exits: Array<Record<string, unknown> | undefined> = [];
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: {
				ACP_FAKE_SCENARIO: "park",
				ACP_FAKE_CANCEL_UNSUPPORTED: "1",
				ACP_FAKE_LOG: path.join(dir, "log.jsonl"),
			},
			log: (msg, data) => {
				if (msg === "connection-exited") exits.push(data as Record<string, unknown>);
			},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const controller = new AbortController();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park me",
			signal: controller.signal,
		});
		// Same rule as the test above: wait for the prompt to reach the fake, not
		// for a timer. A pre-prompt abort tears down without probing cancel, which
		// is why this used to fail under parallel load.
		await waitForRequest(path.join(dir, "log.jsonl"), "session/prompt");
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
		// The teardown SIGTERM lands shortly after the abort; wait for it.
		for (let i = 0; i < 40 && exits.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(exits.length > 0, "connection-exited logged");
		if (process.platform !== "win32") {
			assert.deepEqual(exits[0], { expected: true, code: null, signal: "SIGTERM", tail: "" });
		}
		assert.ok(
			exits.every((e) => e?.expected === true),
			"every teardown exit must carry expected: true",
		);
	});
});

describe("acp/driver timers", () => {
	test("overall deadline fires and fails the turn on a silent server", async () => {
		const run = await tracked("slow", { prompt: "hang", timeoutMin: 0.03 });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /deadline/);
		assert.equal(run.driver.state, "dead");
	});

	test("timeoutMin/inactivityMin 0 disable both caps on a silent server", async () => {
		// config turnTimeoutMin/inactivityTimeoutMin: 0 = no caps. A missing
		// guard arms setTimeout(fn, 0), which settles the turn as ERROR inside
		// this window; the skipped arm leaves it running until the abort.
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "slow", ACP_FAKE_LOG: path.join(dir, "log.jsonl") },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const controller = new AbortController();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "hang",
			timeoutMin: 0,
			inactivityMin: 0,
			signal: controller.signal,
		});
		const raced = await Promise.race([
			handle.outcome.then((o) => o.status),
			new Promise<"running">((r) => setTimeout(() => r("running"), 400)),
		]);
		assert.equal(raced, "running");
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
	});

	test("stale connection's late exit never fails the replacement turn", async () => {
		// Live race, hit during the parity run: RC01's signal handler intercepts
		// SIGTERM and the killed server outlives its replacement by seconds.
		// The old connection's exit used to clobber #conn and fail the recovery
		// turn with the old stderr. Deterministic version: the fake lingers
		// 1.5s on SIGTERM while turn 2 runs in a fresh process.
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: {
				ACP_FAKE_SCENARIO: "park",
				ACP_FAKE_CANCEL_UNSUPPORTED: "1",
				ACP_FAKE_SLOW_DEATH_MS: "1500",
				ACP_FAKE_LOG: path.join(dir, "log.jsonl"),
			},
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		// Turn 1: parks open, abort tears the connection down (prompt RPC
		// rejection settles it aborted immediately, the process lingers).
		const controller = new AbortController();
		const h1 = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park me",
			signal: controller.signal,
		});
		await new Promise((r) => setTimeout(r, 400));
		controller.abort();
		const o1 = await h1.outcome;
		assert.equal(o1.aborted, true);
		// Turn 2 spawns while the old process is still dying. Its late exit
		// must be ignored; turn 2 runs to completion.
		const h2 = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "say hi",
		});
		const o2 = await h2.outcome;
		assert.equal(o2.status, "OK");
		assert.match(o2.response, /P2/);
		// Two spawns across the flow = one server reconnect (Gate D kill +
		// replacement). The doctor surfaces this count.
		const acpSnap = driver.snapshot().acp;
		assert.ok(acpSnap, "acp snapshot block present");
		assert.equal(acpSnap.reconnects, 1);
	});

	test("images ride as typed content blocks ahead of the text", async () => {
		const run = await runDriver("happy", {
			prompt: "What is it?",
			images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const promptReq = sentRequests(run._logPath).find((r) => r.method === "session/prompt");
		assert.ok(promptReq, "session/prompt in the request log");
		const blocks = (promptReq as { params: { prompt: Array<{ type: string; text?: string; mimeType?: string }> } })
			.params.prompt;
		assert.equal(blocks[0].type, "image");
		assert.equal(blocks[0].mimeType, "image/png");
		assert.equal(blocks[blocks.length - 1].type, "text");
		run.cleanup();
	});

	test("contextBlock rides as an embeddedContext resource block before the text", async () => {
		const run = await runDriver("happy", {
			prompt: "What is the digest?",
			contextBlock: {
				uri: "urn:pi-bridge:context-digest",
				title: "pi-side context digest",
				text: "[assistant turn from claude]\nclaude says hi",
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const promptReq = sentRequests(run._logPath).find((r) => r.method === "session/prompt") as {
			params: { prompt: Array<Record<string, unknown>> };
		};
		assert.ok(promptReq, "session/prompt in the request log");
		// Resource block sits between any images and the text question.
		const kinds = promptReq.params.prompt.map((b) => b.type);
		assert.deepEqual(kinds, ["resource", "text"]);
		const resource = promptReq.params.prompt[0] as {
			resource: { uri: string; mimeType: string; text: string };
		};
		assert.equal(resource.resource.uri, "urn:pi-bridge:context-digest");
		assert.equal(resource.resource.mimeType, "text/markdown");
		assert.ok(resource.resource.text.includes("claude says hi"));
		run.cleanup();
	});

	test("run-6 shapes: diff from the pending tool_call lands on tool_done", async () => {
		// Supersede quirk: the completed update arrives under a different id
		// with no diff; the diff captured at tool_start must still ride.
		const run = await tracked("tool-diff", { prompt: "make the file" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const done = run.activities.find((a) => a.type === "tool_done");
		assert.ok(done && done.type === "tool_done");
		assert.equal(done.name, "create_file");
		assert.deepEqual(done.diff, { path: "/w/probe.txt", newText: "hello\n" });
	});

	test("park pauses the overall deadline; kickIdle resumes it (remaining budget)", async () => {
		// Park scenario: P1 streams at ~100 ms, P2 at 2500 ms. Budget 1.2 s is
		// armed right after session setup. Park on the FIRST CHUNK (post-arm -
		// the round-7 bug: parks that arrive before arming took the setup-park
		// branch and hid the missing deadline), wait 500 ms, then unpark. The
		// deadline must resume with its REMAINING budget and fire around
		// ~1.8-1.9 s elapsed. A no-op pause lets the timer keep running and
		// fire at ~1.3 s.
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "park", ACP_FAKE_LOG: path.join(dir, "log.jsonl") },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const started = Date.now();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park me",
			timeoutMin: 0.02,
		});
		// First chunk proves the overall timer is armed; park now (post-arm).
		await handle.next();
		handle.pushExternal({ type: "bridge_call", callId: "c1", name: "ask_user_question", args: {} });
		await new Promise((r) => setTimeout(r, 500));
		driver.kickIdle();
		const outcome = await handle.outcome;
		const elapsed = Date.now() - started;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /deadline/);
		// Broken pause: fires ~1.3 s elapsed. Fixed: ~1.8-1.9 s (parked time
		// did not consume budget).
		assert.ok(elapsed >= 1600, `deadline fired at ${elapsed} ms - pause is a no-op`);
	});
});

describe("acp/driver auth", () => {
	test("auth-required surfaces AcpAuthError guidance in the turn error", async () => {
		const run = await tracked("auth-required", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /auth-manual/);
	});
});

describe("acp/driver shutdown latch", () => {
	// pi fires session_shutdown on /new, /resume and /fork (docs/extensions.md
	// session lifecycle) - not only on process exit. The extension closes both
	// process-lifetime drivers there; a permanent latch would brick every
	// later turn ("ACP driver is shut down.") until pi restarts. Regression:
	// /compact after a model switch failed exactly this way (2026-09-07).
	test("a turn after close('shutdown') respawns instead of rejecting forever", async () => {
		const first = await tracked("happy", { prompt: "hi" });
		const firstOutcome = await first.handle.outcome;
		assert.equal(firstOutcome.status, "OK");

		await first.driver.close("shutdown");

		const second = await tracked("happy", { prompt: "hi again" });
		const outcome = await second.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.error, undefined);
	});

	test("close('recycle') mid-turn settles the turn with a clean error", async () => {
		let recycled = false;
		const run = await tracked("slow", {
			prompt: "hang",
			timeoutMin: 10,
			onHandle: (_handle, driver) => {
				// Mid-turn (silent server, turn running): recycle exactly once.
				if (!recycled) {
					recycled = true;
					void driver.close("recycle", "session switch");
				}
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /recycled mid-turn \(session switch\)/);
		// Respawn-after-close is pinned by the shutdown-latch test above: the
		// same #ensureConnection path brings the connection back on the next turn.
	});
});

describe("acp/driver usage synthesis (Gate B stopgap)", () => {
	test("default (estimate): OK turns carry synthetic usage + a usage activity", async () => {
		const run = await tracked("think", { prompt: "one two three" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// Input "one two three" = 3; thoughts TH1+TH2 = 2; "HE LLO" = 2 words.
		assert.deepEqual(outcome.usage, {
			input_tokens: 3,
			output_tokens: 4,
			thinking_tokens: 2,
			total_tokens: 7,
		});
		// The usage activity must reach the provider BEFORE the stream closes.
		const usageIdx = run.activities.findIndex((a) => a.type === "usage");
		assert.ok(usageIdx >= 0, "usage activity missing");
		assert.equal(run.activities[run.activities.length - 1]?.type, "usage");
	});

	test("direct mode counts deltas instead of text", async () => {
		// think scenario: 3 deltas (2 thought + 1 multi-word text). Estimate
		// would report 4 output tokens (2+2); direct reports 1 per delta.
		const run = await tracked("think", { prompt: "one two three", usageEstimate: "direct" });
		const outcome = await run.handle.outcome;
		assert.deepEqual(outcome.usage, {
			input_tokens: 3,
			output_tokens: 3,
			thinking_tokens: 2,
			total_tokens: 6,
		});
	});

	test("off mode keeps zero-usage semantics", async () => {
		const run = await tracked("happy", { prompt: "hi", usageEstimate: "off" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.usage, undefined);
		assert.equal(run.activities.some((a) => a.type === "usage"), false);
	});

	test("a context-window usage frame never masquerades as exact turn usage", async () => {
		const run = await tracked("usage-frame", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// The frame carries { totalTokens: 99 }; none of it may leak into the
		// outcome. The turn still ends with OUR synthesized estimate because no
		// exact usage exists (peer-review latch fix, 2026-09-23).
		assert.ok(outcome.usage);
		assert.notEqual(outcome.usage?.total_tokens, 99);
		assert.equal(run.activities.some((a) => a.type === "usage"), true, "live estimates remain visible");
	});

	test("context-window frames do not kill estimates on later turns", async () => {
		let driverRef: AcpDriver | undefined;
		const first = await tracked("usage-frame", {
			prompt: "hi",
			onHandle: (_handle, driver) => {
				driverRef = driver;
			},
		});
		assert.equal((await first.handle.outcome).status, "OK");
		assert.ok(driverRef);
		assert.equal(first.activities.some((a) => a.type === "usage"), true, "turn 1 estimates visible");

		// Turn 2 rides the SAME connection: a broad context-frame latch must not
		// have silenced the per-turn estimates (peer review 2026-09-23).
		const activities: DriverActivity[] = [];
		const handle = await driverRef.run({
			cwd: path.dirname(first._logPath),
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "again",
		});
		const collecting = (async () => {
			for (;;) {
				const activity = await handle.next();
				if (activity === null) return;
				activities.push(activity);
			}
		})();
		const outcome = await handle.outcome;
		await collecting;
		assert.equal(outcome.status, "OK");
		// Final synthesized estimate, NOT the frame's totalTokens: 99.
		assert.ok(outcome.usage);
		assert.notEqual(outcome.usage?.total_tokens, 99);
		assert.equal(activities.some((a) => a.type === "usage"), true, "estimates survive on later turns");
	});

	test("error turns may stream partial estimated usage but have no final usage", async () => {
		const run = await tracked("slow", { prompt: "hang", timeoutMin: 0.05 });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.usage, undefined);
		assert.equal(run.activities.some((a) => a.type === "usage"), true);
	});
});

describe("acp/driver silent tool failure (issue #18 F4)", () => {
	test("a failed native tool with no model output synthesizes the final report", async () => {
		const run = await tracked("silent-tool-fail", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.match(outcome.response, /boom: exit 1/, "the caller must learn why the turn produced nothing");
		assert.equal(textOf(run.activities), "", "no model text was streamed");
	});

	test("model output after a failed tool suppresses the synthesized note", async () => {
		const run = await tracked("tool-fail-with-text", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "Recovered and here is the summary.");
	});

	test("whitespace-only model text still counts as silent", async () => {
		const run = await tracked("tool-fail-whitespace", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(outcome.response, /A native tool failed earlier in this turn/);
		assert.match(outcome.response, /boom: exit 1/);
	});

	test("a later successful tool does not suppress the note, which reports the earlier failure", async () => {
		const run = await tracked("tool-fail-then-success", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(outcome.response, /A native tool failed earlier in this turn/);
		assert.match(outcome.response, /boom: exit 1/);
	});

	test("a failed bridge MCP tool does not trigger the synthesized note", async () => {
		const run = await tracked("bridge-tool-fail-silent", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "");
	});

	test("non-ACP stop reasons are logged", async () => {
		const events: string[] = [];
		const run = await tracked("silent-tool-fail", {
			prompt: "run it",
			log: (msg) => events.push(msg),
		});
		await run.handle.outcome;
		assert.ok(events.includes("acp-unknown-stop-reason"), `warn missing, got: ${events.join(",")}`);
	});
});
