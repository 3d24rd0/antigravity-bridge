// Unit tests for buildContextDigest (src/provider.ts).
//
// G1: the digest injects pi-side context agy was not spawned for (compaction
// summaries, other-provider turns, pi-tool results) WITHOUT replaying agy's
// own turns (already in its resumed --conversation DB). Pure function: no I/O.
// Run: npm test

import assert from "node:assert/strict";
import { test } from "vitest";
import type { Message, Usage } from "@earendil-works/pi-ai";
import {
	ACP_DIGEST_MAX_CHARS,
	boundaryFingerprint,
	buildContextDigest,
	buildContextDigestResult,
	compactionFingerprint,
	digestMaxCharsForEngine,
	findLastCompactionIdx,
} from "../src/provider.js";

// pi wraps compaction summaries with this boilerplate (core/messages.js).
const COMP_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMP_SUFFIX = "\n</summary>";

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

function user(content: string, timestamp = 0): Message {
	return { role: "user", content, timestamp };
}
function compaction(summary: string): Message {
	return user(COMP_PREFIX + summary + COMP_SUFFIX);
}
function asst(provider: string, text: string, timestamp = 0): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages" as never,
		provider: provider as never,
		model: "m",
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp,
	};
}
function toolResult(toolName: string, text: string, isError = false, timestamp = 0): Message {
	return {
		role: "toolResult",
		toolCallId: "c",
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp,
	};
}

test("empty messages -> empty digest", () => {
	assert.equal(buildContextDigest([], 0), "");
});

test("no compaction and nothing past the watermark -> empty digest", () => {
	// trailing user prompt is always excluded; watermark already covers the rest
	const msgs = [user("hi"), asst("claude", "hello"), user("again")];
	assert.equal(buildContextDigest(msgs, msgs.length), "");
});

test("trailing current prompt is never injected", () => {
	assert.equal(buildContextDigest([user("current prompt")], 0), "");
});

test("compaction summary is injected and its boilerplate wrapper stripped", () => {
	const digest = buildContextDigest([compaction("we decided to use sqlite"), user("now")], 0);
	assert.match(digest, /\[pi compaction summary\]/);
	assert.match(digest, /we decided to use sqlite/);
	assert.doesNotMatch(digest, /<summary>/);
	assert.doesNotMatch(digest, /compacted into the following summary/);
});

test("other-provider assistant turn since watermark is injected", () => {
	const digest = buildContextDigest([asst("claude", "their analysis"), user("now")], 0);
	assert.match(digest, /\[assistant turn from claude\]/);
	assert.match(digest, /their analysis/);
});

test("own (antigravity) assistant turn is skipped to avoid double-counting", () => {
	const msgs = [user("q"), asst("antigravity", "my prior answer"), user("q2")];
	// watermark 1: agy already saw idx 0; idx 1 is its own response -> skipped,
	// and the pre-watermark user msg is not re-injected either.
	assert.equal(buildContextDigest(msgs, 1), "");
	// watermark 0 (fresh session): the prior user msg is legit context agy never
	// saw, so it IS injected, but the antigravity assistant turn never is.
	const d0 = buildContextDigest(msgs, 0);
	assert.match(d0, /\[earlier user message\]/);
	assert.doesNotMatch(d0, /my prior answer/);
});

test("toolResult since watermark is injected, with error label when isError", () => {
	const ok = buildContextDigest([toolResult("read", "file body"), user("now")], 0);
	assert.match(ok, /\[tool result: read\]/);
	assert.match(ok, /file body/);

	const err = buildContextDigest([toolResult("bash", "boom", true), user("now")], 0);
	assert.match(err, /\[tool result: bash \(error\)\]/);
});

test("earlier user message since watermark is injected", () => {
	const digest = buildContextDigest([user("an earlier note"), user("now")], 0);
	assert.match(digest, /\[earlier user message\]/);
	assert.match(digest, /an earlier note/);
});

test("messages before the watermark are excluded", () => {
	const msgs = [user("old"), asst("claude", "old resp"), user("now")];
	// watermark 2 => idx 0 and 1 (the claude turn) are pre-watermark, excluded
	assert.equal(buildContextDigest(msgs, 2), "");
});

test("compaction clamps the window: pre-compaction messages are dropped", () => {
	const msgs = [user("pre-compaction detail"), compaction("the summary"), asst("claude", "post"), user("now")];
	const digest = buildContextDigest(msgs, 0);
	assert.match(digest, /the summary/);
	assert.match(digest, /\[assistant turn from claude\]/);
	assert.match(digest, /post/);
	assert.doesNotMatch(digest, /pre-compaction detail/);
});

test("compaction summary as the immediate predecessor of the prompt injects only the summary", () => {
	const msgs = [user("older"), compaction("just summarized"), user("now")];
	const digest = buildContextDigest(msgs, 0);
	assert.match(digest, /just summarized/);
	assert.doesNotMatch(digest, /older/); // pre-compaction, dropped
	// no delta after the summary (the prompt is excluded), so no delta labels
	assert.doesNotMatch(digest, /\[earlier user message\]/);
});

test("compaction is detected even when watermark points past older messages", () => {
	// watermark 3 would normally start at idx 3, but compaction is at idx 1 =>
	// start clamps to 2, surfacing the post-compaction other-provider turn
	const msgs = [user("a"), compaction("sum"), asst("claude", "after"), user("now")];
	const digest = buildContextDigest(msgs, 3);
	assert.match(digest, /the summary|sum/); // summary always injected
});

test("maxChars keeps the NEWEST delta and marks truncation", () => {
	const msgs = [
		user("old delta line that should be dropped when over budget"),
		user("newest delta line that must survive the cap"),
		user("now"),
	];
	const digest = buildContextDigest(msgs, 0, { maxChars: 90 });
	assert.match(digest, /^\[truncated\]/); // something was cut from the front
	assert.match(digest, /must survive the cap/); // newest kept
	assert.doesNotMatch(digest, /should be dropped/); // oldest dropped first
});

test("maxChars 0 disables the cap", () => {
	const long = "y".repeat(10_000);
	const digest = buildContextDigest([user(long), user("now")], 0, { maxChars: 0 });
	assert.equal(digest.length, `[earlier user message]\n${long}`.length);
});

test("ownProvider override changes which assistant turns are skipped", () => {
	// pretend the bridge registered as "gemini" instead of "antigravity"
	const digest = buildContextDigest([asst("antigravity", "now-foreign turn"), user("now")], 0, {
		ownProvider: "gemini",
	});
	assert.match(digest, /\[assistant turn from antigravity\]/);
});

test("fresh conversation (bound: false) includes own turns and tool results", () => {
	const msgs = [asst("antigravity", "prior answer"), toolResult("read", "file body"), user("now")];
	const fresh = buildContextDigest(msgs, 0, { bound: false });
	assert.match(fresh, /\[assistant turn from antigravity\]/);
	assert.match(fresh, /prior answer/);
	assert.match(fresh, /\[tool result: read\]/);
	assert.match(fresh, /file body/);
	// bound mode (default) keeps the own-provider skip
	assert.doesNotMatch(buildContextDigest(msgs, 0), /prior answer/);
});

test("a compaction below a stale watermark resets the window and ships the delta", () => {
	const msgs = [compaction("the summary"), user("post-compaction note"), user("now")];
	const digest = buildContextDigest(msgs, 6);
	assert.match(digest, /the summary/);
	assert.match(digest, /\[earlier user message\]/);
	assert.match(digest, /post-compaction note/);
});

test("an already-delivered compaction (same content) is not re-injected", () => {
	const msgs = [compaction("the summary"), user("post-compaction note"), user("now")];
	const digest = buildContextDigest(msgs, 6, { seenSummaryId: compactionFingerprint(msgs[0]) });
	assert.doesNotMatch(digest, /the summary/);
	assert.match(digest, /post-compaction note/);
});

test("a second compaction re-arms delivery and restarts the window (pi shape)", () => {
	const msgs = [compaction("new sum"), user("post-second note"), user("now")];
	const first = compaction("old sum");
	const digest = buildContextDigest(msgs, 7, { seenSummaryId: compactionFingerprint(first) });
	assert.match(digest, /new sum/);
	assert.doesNotMatch(digest, /old sum/);
	assert.match(digest, /post-second note/);
});

test("an oversized compaction summary is clamped to the digest budget", () => {
	const big = compaction("S".repeat(30_000) + " tail gist");
	const digest = buildContextDigest([big, user("now")], 0, { maxChars: 5000 });
	assert.ok(digest.length <= 5000, `digest length ${digest.length} exceeds cap 5000`);
	assert.match(digest, /\[truncated\]/);
	assert.ok(digest.includes("S".repeat(100)), "summary head must be kept");
	assert.doesNotMatch(digest, /tail gist/);
});

test("findLastCompactionIdx finds the last summary, skips non-user noise", () => {
	const msgs = [user("plain"), compaction("first"), asst("claude", "noise"), compaction("second"), user("now")];
	assert.equal(findLastCompactionIdx(msgs), 3);
	assert.equal(findLastCompactionIdx([user("plain"), asst("claude", "x")]), -1);
	assert.equal(findLastCompactionIdx([]), -1);
});

test("boundaryFingerprint is role:timestamp, undefined for no message", () => {
	assert.equal(boundaryFingerprint(undefined), undefined);
	assert.equal(boundaryFingerprint(user("x", 1234)), "user:1234");
	assert.equal(boundaryFingerprint(asst("claude", "x", 99)), "assistant:99");
});

test("compactionFingerprint is stable per content and separates summaries", () => {
	const a = compaction("summary A");
	const a2 = compaction("summary A");
	const b = compaction("summary B");
	assert.equal(compactionFingerprint(a), compactionFingerprint(a2));
	assert.notEqual(compactionFingerprint(a), compactionFingerprint(b));
});

test("digestMaxCharsForEngine: acp uses 24k default and honors custom cap, stream-json byte-budgeted", () => {
	assert.equal(ACP_DIGEST_MAX_CHARS, 24_000);
	assert.equal(digestMaxCharsForEngine("acp", 90_000), 24_000);
	assert.equal(digestMaxCharsForEngine("acp", 90_000, 80_000), 80_000);
	assert.equal(digestMaxCharsForEngine("stream-json", 0), 8000);
	assert.equal(digestMaxCharsForEngine("stream-json", 5000), 8000);
	assert.equal(digestMaxCharsForEngine("stream-json", 20_000), 904);
	assert.equal(digestMaxCharsForEngine("stream-json", 21_000), null);
	assert.equal(digestMaxCharsForEngine("stream-json", 25_000), null);
});

test("a cap below the truncation marker's floor squeezes a pending delta to an empty digest", () => {
	// Below "[truncated]\n" the delta truncator cannot express a cut at all:
	// buildContextDigest returns "" even when parts are pending. The provider
	// uses this floor to tell a squeezed byte-budget skip apart from a
	// genuinely empty delta window (S4).
	const msgs = [user("a delta part that cannot fit"), user("now")];
	assert.equal(buildContextDigest(msgs, 0, { maxChars: 12 }), "");
	assert.ok(buildContextDigest(msgs, 0, { maxChars: 13 }).length > 0, "13 chars can express the marker");
});

// The window can stop at an explicit end (trailing user run joins the
// prompt, upstream b5e9bd3 / issue #24).
test("digest: the window can stop at an explicit end (trailing user run joins the prompt)", () => {
	const msgs = [user("backlog question"), user("current prompt"), user("note")];
	const digest = buildContextDigest(msgs, 0, { bound: false, end: 1 });
	assert.ok(digest.includes("backlog question"), "pre-run backlog stays digest context");
	assert.ok(!digest.includes("current prompt"), "joined prompt members must not reappear in the digest");
	assert.ok(!digest.includes("note"), "the whole run is excluded, not just the last message");
});

test("digest: oversized tool result is capped per part (head+tail) so earlier turns survive (#25)", () => {
	const huge = `HEAD_MARKER_${"a".repeat(12_000)}_TAIL_MARKER`;
	const msgs = [
		user("earlier goal: migrate payments"),
		asst("claude", "checking schema"),
		toolResult("read", huge),
		user("now"),
	];
	const digest = buildContextDigest(msgs, 0, { maxChars: 8000 });
	assert.ok(digest.includes("earlier goal: migrate payments"), "earlier turn must survive one huge tool result");
	assert.ok(digest.includes("HEAD_MARKER_"), "tool result head survives");
	assert.ok(digest.includes("_TAIL_MARKER"), "tool result tail survives");
	assert.match(digest, /\[\d+ chars elided\]/, "elision marker must report omitted chars");
	assert.ok(digest.length < 4000, "capped tool result stays compact");
});

test("digest: tool result within 1100-char body cap is kept verbatim", () => {
	const exact = "x".repeat(1100);
	const digest = buildContextDigest([toolResult("read", exact), user("now")], 0);
	assert.ok(digest.includes(exact));
	assert.doesNotMatch(digest, /chars elided/);
});

test("digest: assistant toolCall blocks render with args capped and secrets redacted (#25)", () => {
	const toolOnlyAsst: Message = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "tc1",
				name: "bash",
				arguments: { command: "curl -H 'Authorization: Bearer sk-secret1234567890abcdef' https://api.example.com" },
			},
		],
		api: "anthropic-messages" as never,
		provider: "claude" as never,
		model: "m",
		usage: zeroUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	};
	const longArgsAsst: Message = {
		role: "assistant",
		content: [
			{ type: "text", text: "running edit" },
			{
				type: "toolCall",
				id: "tc2",
				name: "edit",
				arguments: { pad: "p".repeat(185), api_key: "sk-boundarysecret9876543210" },
			},
		],
		api: "anthropic-messages" as never,
		provider: "claude" as never,
		model: "m",
		usage: zeroUsage(),
		stopReason: "toolUse",
		timestamp: 2,
	};
	const digest = buildContextDigest([toolOnlyAsst, longArgsAsst, user("now")], 0);
	assert.ok(digest.includes("[tool call: bash("), "tool-call-only turn must not be skipped");
	assert.ok(!digest.includes("sk-secret1234567890abcdef"), "secrets in tool args must be redacted");
	assert.ok(digest.includes("<redacted>"));
	assert.ok(digest.includes("running edit"));
	assert.ok(digest.includes("[tool call: edit("));
	assert.ok(digest.includes("…)]"), "long tool args must be capped with ellipsis");
	assert.ok(!digest.includes("sk-boundary"), "secrets near the 200-char cap boundary must be redacted before slicing");
});

test("buildContextDigestResult reports windowStart, windowEnd, and deliveredFrom accurately", () => {
	const empty = buildContextDigestResult([], 0);
	assert.deepEqual(empty, { text: "", windowStart: 0, windowEnd: 0, deliveredFrom: 0 });

	const msgs = [
		user("t0 " + "a".repeat(200), 1),
		user("t1 " + "b".repeat(200), 2),
		user("t2 " + "c".repeat(200), 3),
		user("now", 4),
	];
	const full = buildContextDigestResult(msgs, 0, { maxChars: 8000 });
	assert.equal(full.windowStart, 0);
	assert.equal(full.windowEnd, 3);
	assert.equal(full.deliveredFrom, 0);

	// Tight budget drops t0, keeps t1+t2
	const partial = buildContextDigestResult(msgs, 0, { maxChars: 520 });
	assert.equal(partial.windowStart, 0);
	assert.equal(partial.windowEnd, 3);
	assert.equal(partial.deliveredFrom, 1);
	assert.ok(!partial.text.includes("t0 "));
	assert.ok(partial.text.includes("t1 "));
	assert.ok(partial.text.includes("t2 "));

	// Bound-mode skips of own turns do not shift deliveredFrom past kept parts
	const boundMsgs = [user("u0", 1), asst("antigravity", "own", 2), asst("claude", "other", 3), user("now", 4)];
	const boundRes = buildContextDigestResult(boundMsgs, 0, { bound: true, maxChars: 8000 });
	assert.equal(boundRes.deliveredFrom, 0);
});

test("digest result: large compaction summary starves kept tail at 24k; raised cap preserves it (#41)", () => {
	const msgs = [
		compaction("s".repeat(15_000)),
		...Array.from({ length: 6 }, (_, i) => user(`tail-${i} ${"x".repeat(4_000)}`, i + 1)),
	];
	const starved = buildContextDigestResult(msgs, 0, { bound: false, maxChars: 24_000, includeLast: true });
	assert.ok(starved.text.includes("pi compaction summary"));
	assert.ok(starved.text.includes("tail-5"), "newest tail turn must survive the 24k budget");
	assert.ok(!starved.text.includes("tail-0"), "old kept turns drop under the 24k cap");
	assert.equal(starved.deliveredFrom, 5, "only tail-4 and tail-5 fit beside the 15k summary");

	const full = buildContextDigestResult(msgs, 0, { bound: false, maxChars: 80_000, includeLast: true });
	assert.equal(full.deliveredFrom, 1, "raised cap keeps the whole post-compaction tail");
	assert.ok(full.text.includes("tail-0"));
	assert.ok(full.text.includes("tail-5"));
});
