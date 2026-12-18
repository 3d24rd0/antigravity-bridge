import assert from "node:assert/strict";
import { test } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import {
	STRICT_SIGNATURE,
	detectQuotaNotice,
	detectStrictQuotaNotice,
	quotaErrorMessage,
} from "../src/quota-notice.js";

function errorOf(errorMessage: string): AssistantMessage {
	return { stopReason: "error", errorMessage } as AssistantMessage;
}

const INDIVIDUAL =
	"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 153h38m14s";
const THIRD_PARTY =
	"⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 40h2m16s.";

test("detectQuotaNotice: matches Individual, Third-party (#39), optional glyph, and reset variants", () => {
	assert.deepEqual(detectQuotaNotice(INDIVIDUAL), { resetsIn: "153h38m14s" });
	assert.deepEqual(detectQuotaNotice(THIRD_PARTY), { resetsIn: "40h2m16s" });
	assert.deepEqual(
		detectQuotaNotice("  \nDaily quota reached for this model. Try again tomorrow.\n"),
		{},
	);
	assert.deepEqual(detectQuotaNotice("Quota exhausted. Reset in 5m30s"), { resetsIn: "5m30s" });
	assert.deepEqual(detectQuotaNotice("Quota exhausted. Resets in 5m"), { resetsIn: "5m" });
	assert.deepEqual(detectQuotaNotice("Quota exhausted. Resets in 2h"), { resetsIn: "2h" });
	assert.deepEqual(detectQuotaNotice("Quota exhausted. Resets in 5minutes"), {});
	assert.deepEqual(detectQuotaNotice("Quota limit reached. Resets in 45s"), { resetsIn: "45s" });
	assert.deepEqual(detectQuotaNotice("⚠ Account quota exceeded."), {});
});

test("detectQuotaNotice: rejects prose, quotes, leading dash, empty, and over-cap essays", () => {
	assert.equal(detectQuotaNotice(""), undefined);
	assert.equal(detectQuotaNotice("   "), undefined);
	assert.equal(detectQuotaNotice(`About quota: ${INDIVIDUAL}`), undefined);
	assert.equal(detectQuotaNotice(`"${INDIVIDUAL}"`), undefined);
	assert.equal(detectQuotaNotice(`\`\`\`${INDIVIDUAL}\`\`\``), undefined);
	// Leading dash cannot open the optional prefix word.
	assert.equal(detectQuotaNotice("-party quota reached. Resets in 5m"), undefined);
	const longEssay = `Individual quota reached. ${"Details about account limits. ".repeat(15)}`;
	assert.ok(longEssay.length > 400);
	assert.equal(detectQuotaNotice(longEssay), undefined);
});

test("detectStrictQuotaNotice: requires agy subscription-upgrade signature", () => {
	assert.deepEqual(detectStrictQuotaNotice(INDIVIDUAL), { resetsIn: "153h38m14s" });
	assert.deepEqual(detectStrictQuotaNotice(THIRD_PARTY), { resetsIn: "40h2m16s" });
	assert.ok(STRICT_SIGNATURE.test(INDIVIDUAL));
	assert.ok(STRICT_SIGNATURE.test(THIRD_PARTY));

	// Loose notices pass detectQuotaNotice but fail strict detection.
	const loose = "Daily quota reached for this model. Resets in 40h0m0s.";
	assert.deepEqual(detectQuotaNotice(loose), { resetsIn: "40h0m0s" });
	assert.equal(detectStrictQuotaNotice(loose), undefined);
	assert.equal(STRICT_SIGNATURE.test(loose), false);

	// Signature alone without start-anchored quota shape never matches.
	assert.equal(
		detectStrictQuotaNotice("Note: please upgrade your subscription to increase your limits."),
		undefined,
	);
});

test("quotaErrorMessage: retryable wording with and without resetsIn", () => {
	const withReset = quotaErrorMessage({ resetsIn: "153h38m14s" });
	assert.equal(
		withReset,
		"agy rate limit (ResourceExhausted): Antigravity quota exhausted; resets in 153h38m14s",
	);
	assert.equal(isRetryableAssistantError(errorOf(withReset)), true);

	const noReset = quotaErrorMessage({});
	assert.equal(noReset, "agy rate limit (ResourceExhausted): Antigravity quota exhausted");
	assert.equal(isRetryableAssistantError(errorOf(noReset)), true);

	const memoMsg = `${withReset}; restart pi to force a fresh attempt`;
	assert.equal(isRetryableAssistantError(errorOf(memoMsg)), true);
});
