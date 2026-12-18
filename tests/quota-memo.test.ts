import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import {
	_resetQuotaMemoForTesting,
	formatResetDuration,
	parseResetDuration,
	quotaMemoArm,
	quotaMemoRemaining,
} from "../src/quota-memo.js";

afterEach(_resetQuotaMemoForTesting);

test("parseResetDuration: parses h/m/s combinations and rejects invalid strings", () => {
	assert.equal(parseResetDuration("153h38m14s"), (153 * 3600 + 38 * 60 + 14) * 1000);
	assert.equal(parseResetDuration("2h5s"), (2 * 3600 + 5) * 1000);
	assert.equal(parseResetDuration("45s"), 45_000);
	assert.equal(parseResetDuration("10m"), 600_000);
	assert.equal(parseResetDuration(" 1h "), 3_600_000);
	assert.equal(parseResetDuration("0s"), 0);
	assert.equal(parseResetDuration(""), undefined);
	assert.equal(parseResetDuration("soon"), undefined);
	assert.equal(parseResetDuration("5m2h"), undefined);
	assert.equal(parseResetDuration("-5s"), undefined);
});

test("formatResetDuration: drops zero components and falls back to 0s", () => {
	assert.equal(formatResetDuration((153 * 3600 + 38 * 60 + 14) * 1000), "153h38m14s");
	assert.equal(formatResetDuration((2 * 3600 + 5) * 1000), "2h5s");
	assert.equal(formatResetDuration(45_000), "45s");
	assert.equal(formatResetDuration(600_000), "10m");
	assert.equal(formatResetDuration(500), "0s");
	assert.equal(formatResetDuration(0), "0s");
});

test("quotaMemoArm & quotaMemoRemaining: per-model isolation, countdown, expiry sweep, and zero/invalid ignore", () => {
	const t0 = 1_000_000;
	assert.equal(quotaMemoRemaining("gemini-flash", t0), undefined);

	// Zero or invalid durations do not arm.
	quotaMemoArm("gemini-flash", "0s", t0);
	quotaMemoArm("gemini-flash", "not-a-duration", t0);
	assert.equal(quotaMemoRemaining("gemini-flash", t0), undefined);

	// Arm gemini-flash for 2h5s; other models stay unblocked.
	quotaMemoArm("gemini-flash", "2h5s", t0);
	assert.equal(quotaMemoRemaining("gemini-flash", t0), "2h5s");
	assert.equal(quotaMemoRemaining("gemini-pro", t0), undefined);

	// Advances as time passes.
	assert.equal(quotaMemoRemaining("gemini-flash", t0 + 5_000), "2h");
	assert.equal(quotaMemoRemaining("gemini-flash", t0 + 2 * 3_600_000), "5s");

	// Expires at/after deadline and sweeps the entry.
	assert.equal(quotaMemoRemaining("gemini-flash", t0 + (2 * 3600 + 5) * 1000), undefined);
	assert.equal(quotaMemoRemaining("gemini-flash", t0), undefined, "expired entry was swept");
});
