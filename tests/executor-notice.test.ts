import assert from "node:assert/strict";
import { test } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { detectExecutorNotice, executorErrorMessage } from "../src/executor-notice.js";

function errorOf(errorMessage: string): AssistantMessage {
	return { stopReason: "error", errorMessage } as AssistantMessage;
}

test("detectExecutorNotice: matches observed agy executor and gRPC status shapes", () => {
	assert.equal(
		detectExecutorNotice(
			`⚠ agent executor error: generating and executing: request failed: Post "https://dailycloudcode-pa.googleapis.com/v1internal:generateContent": Service Unavailable`,
		),
		true,
	);
	assert.equal(detectExecutorNotice("⚠ NOT_FOUND (code 404): Requested entity was not found."), true);
	assert.equal(detectExecutorNotice("  ⚠ RESOURCE_EXHAUSTED (code 429): The backend reported capacity exhaustion."), true);
	assert.equal(detectExecutorNotice("⚠ UNAVAILABLE (code 503): Service temporarily unavailable."), true);
	assert.equal(detectExecutorNotice("⚠ INTERNAL (code 500): Internal error encountered."), true);
});

test("detectExecutorNotice: rejects missing glyph, warnings, prose, wrong code shape, and >500 chars", () => {
	assert.equal(detectExecutorNotice(""), false);
	assert.equal(detectExecutorNotice("   "), false);
	// Requires ⚠ prefix.
	assert.equal(detectExecutorNotice("agent executor error: transient failure"), false);
	assert.equal(detectExecutorNotice("NOT_FOUND (code 404): Requested entity was not found."), false);
	// Ordinary ⚠ warning prose stays a normal reply.
	assert.equal(detectExecutorNotice("⚠ Warning: this will delete files in the target directory. Continue?"), false);
	// Must be start-anchored.
	assert.equal(detectExecutorNotice("I saw ⚠ NOT_FOUND (code 404): Requested entity was not found."), false);
	// Lowercase status or non-3-digit code rejected.
	assert.equal(detectExecutorNotice("⚠ not_found (code 404): nope"), false);
	assert.equal(detectExecutorNotice("⚠ NOT_FOUND (code 40): nope"), false);
	assert.equal(detectExecutorNotice("⚠ NOT_FOUND (code 4004): nope"), false);
	// Length cap: 500 chars max.
	const overCap = `⚠ agent executor error: ${"x".repeat(500)}`;
	assert.ok(overCap.length > 500);
	assert.equal(detectExecutorNotice(overCap), false);
});

test("executorErrorMessage: constant retryable wording that never echoes raw text", () => {
	const msg = executorErrorMessage();
	assert.equal(msg, "agy server error: Antigravity backend failed transiently");
	assert.equal(isRetryableAssistantError(errorOf(msg)), true);
});
