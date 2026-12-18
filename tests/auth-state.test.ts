// Zero-credential auth-state detection. agy surfaces a logged-out or
// expired-session account as deterministic driver error text and keeps
// credential material out of ~/.gemini on newer releases, so the bridge
// classifies error wording and watches credential-file METADATA only:
// statSync signatures, never content reads.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test, vi } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	antigravityAuthMetadataPaths,
	authErrorMessage,
	detectAuthNotice,
	detectStrictAuthNotice,
	hasAntigravityAuthMetadata,
	isAuthErrorMessage,
	resolveAntigravityUserConfigDir,
} from "../src/auth-state.js";

function errorOf(errorMessage: string): AssistantMessage {
	return { stopReason: "error", errorMessage } as AssistantMessage;
}

const fixtureRoots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of fixtureRoots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function fixture(env: Record<string, string> = {}) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-auth-test-"));
	fixtureRoots.push(home);
	return { home, env, platform: process.platform as NodeJS.Platform };
}

test("isAuthErrorMessage: evidenced agy login and session-expiry wording", () => {
	assert.ok(isAuthErrorMessage("Authentication required."));
	assert.ok(isAuthErrorMessage("Not logged into Antigravity. Run agy acp --login."));
	assert.ok(isAuthErrorMessage("not logged in to Antigravity"));
	assert.ok(isAuthErrorMessage("OAuth session expired; please run agy acp --login"));
	assert.ok(isAuthErrorMessage("token has expired"));
	assert.ok(isAuthErrorMessage("Token revoked by user"));
	assert.ok(isAuthErrorMessage("invalid token: bad secret"));
	assert.ok(isAuthErrorMessage("invalid_grant: Bad Request"));
	assert.ok(isAuthErrorMessage("UNAUTHENTICATED: Request had invalid authentication credentials."));
	assert.ok(isAuthErrorMessage("request failed with HTTP 401 Unauthorized"));
	assert.ok(isAuthErrorMessage('{"code": 401, "message": "unauthorized"}'));
	assert.ok(isAuthErrorMessage("error getting token source: no credential store"));
	assert.ok(isAuthErrorMessage("rpc error: code = Unauthenticated desc = invalid token"));
});

test("isAuthErrorMessage: unrelated driver errors never match", () => {
	assert.equal(isAuthErrorMessage(""), false);
	assert.equal(isAuthErrorMessage("agy exited with code 137"), false);
	assert.equal(isAuthErrorMessage("ACP: response hit the token cap"), false);
	assert.equal(isAuthErrorMessage("connection refused"), false);
	assert.equal(isAuthErrorMessage("Quota reached. Resets in 153h38m14s"), false);
	assert.equal(isAuthErrorMessage(undefined as unknown as string), false);
});

test("detectAuthNotice: notice-shaped settled response reclassifies", () => {
	assert.ok(detectAuthNotice("Not logged in to Antigravity. Run agy acp --login first."));
	assert.ok(detectAuthNotice("⚠ Authentication required: run agy acp --login"));
	assert.ok(detectAuthNotice("Error: OAuth session expired. Log in again with agy acp --login"));
	assert.ok(detectAuthNotice("⚠ UNAUTHENTICATED (code 401): Requested entity requires an authenticated session."));
});

test("detectAuthNotice: prose and long responses stay answers", () => {
	assert.equal(
		detectAuthNotice("The API returns HTTP 401 when the token expires; handle it in your middleware."),
		false,
	);
	const essay = `${"Authentication is the act of proving an assertion. ".repeat(12)}Not logged in to Antigravity is mentioned near the end.`;
	assert.equal(detectAuthNotice(essay), false);
	assert.equal(detectAuthNotice(""), false);
});

test("detectStrictAuthNotice: requires vendor marker after tool/thought activity", () => {
	assert.ok(detectStrictAuthNotice("⚠ Authentication required. Please run `agy acp --login` and retry."));
	assert.ok(detectStrictAuthNotice("Not logged in to Antigravity."));
	// Work reports legitimately start with these phrases without naming agy/Antigravity.
	assert.equal(detectStrictAuthNotice("The token expired, so I refreshed it and reran the tests."), false);
	assert.equal(detectStrictAuthNotice("Authentication required for that endpoint; I added middleware."), false);
	assert.equal(
		detectStrictAuthNotice("⚠ UNAUTHENTICATED (code 401): Requested entity requires an authenticated session."),
		false,
	);
});

test("authErrorMessage: actionable and fail-fast (non-retryable in pi-ai)", () => {
	const message = authErrorMessage();
	assert.match(message, /agy acp --login/);
	assert.equal(isRetryableAssistantError(errorOf(message)), false);
});

test("resolveAntigravityUserConfigDir: platform and XDG/APPDATA overrides", () => {
	const { home, env } = fixture();
	const xdg = path.join(home, "custom-xdg");
	assert.equal(resolveAntigravityUserConfigDir("linux", home, { ...env, XDG_CONFIG_HOME: xdg }), xdg);
	assert.equal(resolveAntigravityUserConfigDir("linux", home, {}), path.join(home, ".config"));
	assert.equal(resolveAntigravityUserConfigDir("darwin", home, {}), path.join(home, "Library", "Application Support"));
	assert.equal(
		resolveAntigravityUserConfigDir("win32", home, { APPDATA: "/custom/appdata" }),
		path.resolve("/custom/appdata"),
	);
	assert.equal(resolveAntigravityUserConfigDir("win32", home, {}), path.join(home, "AppData", "Roaming"));
});

test("antigravityAuthMetadataPaths: all five credential locations, XDG honored", () => {
	const { home, env } = fixture();
	const xdg = path.join(home, "custom-xdg");
	const paths = antigravityAuthMetadataPaths({
		home,
		env: { ...env, XDG_CONFIG_HOME: xdg },
		platform: "linux",
	});
	const gemini = path.join(home, ".gemini");
	assert.deepEqual(paths, [
		path.join(gemini, "jetski-standalone-oauth-token"),
		path.join(gemini, "oauth_creds.json"),
		path.join(gemini, "google_accounts.json"),
		path.join(gemini, "antigravity-cli", "antigravity-oauth-token"),
		path.join(xdg, "antigravity", "credential-user-scope"),
	]);
});

test("hasAntigravityAuthMetadata: false on a fresh home", () => {
	const { home, env } = fixture();
	assert.equal(hasAntigravityAuthMetadata({ home, env, platform: "linux" }), false);
});

test("hasAntigravityAuthMetadata: any credential marker flips it true without reading file content", () => {
	const { home, env } = fixture();
	const scopeDir = path.join(home, ".config", "antigravity");
	fs.mkdirSync(scopeDir, { recursive: true });
	fs.writeFileSync(path.join(scopeDir, "credential-user-scope"), "scope");

	const readSpy = vi.spyOn(fs, "readFileSync");
	const openSpy = vi.spyOn(fs, "openSync");
	assert.equal(hasAntigravityAuthMetadata({ home, env, platform: "linux" }), true);
	assert.equal(readSpy.mock.calls.length, 0);
	assert.equal(openSpy.mock.calls.length, 0);
});

test("hasAntigravityAuthMetadata: unreadable 0o000 file is still detected (stat-only)", () => {
	const { home, env } = fixture();
	const creds = path.join(home, ".gemini", "oauth_creds.json");
	fs.mkdirSync(path.dirname(creds), { recursive: true });
	fs.writeFileSync(creds, "not-real-token-content");
	fs.chmodSync(creds, 0o000);
	try {
		assert.equal(hasAntigravityAuthMetadata({ home, env, platform: "linux" }), true);
	} finally {
		fs.chmodSync(creds, 0o600);
	}
});
