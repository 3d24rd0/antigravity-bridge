import assert from "node:assert/strict";
import { test } from "vitest";
import {
	COMPACTION_PREEMPT_CAUSE,
	preemptParkedTurnForCompaction,
	turnBlockedOnPi,
} from "../src/compaction-preempt.js";
import type { TurnDriver, TurnHandle } from "../src/driver-types.js";
import { ToolRoundTrips } from "../src/provider.js";

function fakeHandle(): TurnHandle {
	return {
		id: "turn-1",
		next: async () => null,
		pushExternal: () => {},
		outcome: new Promise(() => {}),
	};
}

function fakeDriver(opts: {
	activeHandle?: TurnHandle | null;
	closeImpl?: (reason: "recycle" | "shutdown", cause?: string) => Promise<void>;
} = {}): { driver: TurnDriver; closes: Array<{ reason: string; cause?: string }> } {
	const closes: Array<{ reason: string; cause?: string }> = [];
	const driver = {
		state: opts.activeHandle ? "running" : "ready",
		activeHandle: opts.activeHandle ?? null,
		kickIdle: () => {},
		reentry: () => opts.activeHandle ?? null,
		close: async (reason: "recycle" | "shutdown", cause?: string) => {
			closes.push({ reason, cause });
			if (opts.closeImpl) await opts.closeImpl(reason, cause);
		},
	} as unknown as TurnDriver;
	return { driver, closes };
}

test("turnBlockedOnPi: false with no parks or only escalated parks, true with a live synchronous park", async () => {
	const handle = fakeHandle();
	const { driver } = fakeDriver({ activeHandle: handle });

	// Empty.
	const rtEmpty = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	assert.equal(turnBlockedOnPi(rtEmpty), false);

	// Live synchronous park (never escalates).
	const rtSync = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	const pending = rtSync.onToolCall("c1", "bash", {}, new AbortController().signal);
	assert.equal(turnBlockedOnPi(rtSync), true);
	rtSync.failAll("cleanup");
	await pending.catch(() => {});

	// Escalated park (agy holds poll handle, turn is not blocked on pi).
	const rtEsc = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
	const esc = await rtEsc.onToolCall("c2", "bash", {}, new AbortController().signal);
	assert.ok("escalated" in esc);
	assert.equal(turnBlockedOnPi(rtEsc), false);
});

test("preemptParkedTurnForCompaction: no-op when no active handle or only escalated parks", async () => {
	// No active handle.
	const { driver: idleDriver, closes: idleCloses } = fakeDriver({ activeHandle: null });
	const rt1 = new ToolRoundTrips(idleDriver, undefined, { escalateAfterMs: 0 });
	assert.equal(await preemptParkedTurnForCompaction(idleDriver, rt1), false);
	assert.equal(idleCloses.length, 0);

	// Active handle with escalated park only.
	const handle = fakeHandle();
	const { driver: escDriver, closes: escCloses } = fakeDriver({ activeHandle: handle });
	const rt2 = new ToolRoundTrips(escDriver, undefined, { escalateAfterMs: 1 });
	await rt2.onToolCall("c-esc", "bash", {}, new AbortController().signal);
	assert.equal(await preemptParkedTurnForCompaction(escDriver, rt2), false);
	assert.equal(escCloses.length, 0);
});

test("preemptParkedTurnForCompaction: recycles driver with cause='compaction' when blocked on Pi", async () => {
	const handle = fakeHandle();
	const { driver, closes } = fakeDriver({ activeHandle: handle });
	const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 0 });
	const pending = rt.onToolCall("c-sync", "bash", {}, new AbortController().signal);
	const logs: Array<{ msg: string; level?: string }> = [];

	const preempted = await preemptParkedTurnForCompaction(driver, rt, {
		log: (msg, _data, level) => logs.push({ msg, level }),
	});
	assert.equal(preempted, true);
	assert.deepEqual(closes, [{ reason: "recycle", cause: COMPACTION_PREEMPT_CAUSE }]);
	assert.ok(logs.some((l) => l.msg === "compaction-preempt"));

	rt.failAll("cleanup");
	await pending.catch(() => {});
});

test("preemptParkedTurnForCompaction: bounds hung close() with closeTimeoutMs and swallows close errors", async () => {
	const handle = fakeHandle();

	// Hung close times out cleanly.
	const { driver: hungDriver } = fakeDriver({
		activeHandle: handle,
		closeImpl: () => new Promise(() => {}),
	});
	const rtHung = new ToolRoundTrips(hungDriver, undefined, { escalateAfterMs: 0 });
	const p1 = rtHung.onToolCall("c-hung", "bash", {}, new AbortController().signal);
	const hungLogs: string[] = [];
	const t0 = Date.now();
	const resHung = await preemptParkedTurnForCompaction(hungDriver, rtHung, {
		closeTimeoutMs: 25,
		log: (msg) => hungLogs.push(msg),
	});
	assert.equal(resHung, true);
	assert.ok(Date.now() - t0 < 500);
	assert.ok(hungLogs.includes("compaction-preempt-close-timeout"));
	rtHung.failAll("cleanup");
	await p1.catch(() => {});

	// Failing close logs warning and still returns true without throwing.
	const { driver: errDriver } = fakeDriver({
		activeHandle: handle,
		closeImpl: async () => {
			throw new Error("boom");
		},
	});
	const rtErr = new ToolRoundTrips(errDriver, undefined, { escalateAfterMs: 0 });
	const p2 = rtErr.onToolCall("c-err", "bash", {}, new AbortController().signal);
	const errLogs: string[] = [];
	const resErr = await preemptParkedTurnForCompaction(errDriver, rtErr, {
		log: (msg) => errLogs.push(msg),
	});
	assert.equal(resErr, true);
	assert.ok(errLogs.includes("compaction-preempt-close-error"));
	rtErr.failAll("cleanup");
	await p2.catch(() => {});
});
