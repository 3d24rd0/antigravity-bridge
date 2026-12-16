// Config tests: engine + bridgeTools knobs round-trip through load/save and
// unrelated saves never clobber them (the merge regression class).

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configWarningsMessage, loadConfig, migrateStaleDigestDefault, saveConfig } from "../src/config.js";

function tmpConfig(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-")), "config.json");
}

/** Clear every AGY_* env var loadConfig reads; restores them after. Boolean
 *  file-path tests must not inherit ambient env overrides (issue #23). */
function withoutAgyEnvs(run: () => void): void {
	const keys = [
		"AGY_ASK_TOOL",
		"AGY_WEB_TOOLS",
		"AGY_DIGEST",
		"AGY_SYSTEM_PROMPT",
		"AGY_SKIP_PERMISSIONS",
		"AGY_READONLY",
	] as const;
	const prevs = keys.map((k) => [k, process.env[k]] as const);
	for (const k of keys) delete process.env[k];
	try {
		run();
	} finally {
		for (const [k, prev] of prevs) {
			if (prev === undefined) delete process.env[k];
			else process.env[k] = prev;
		}
	}
}

/** Pin process.stdout.isTTY for the duration of run(): the TTY-aware turn-cap
 *  default must not depend on ambient stdio (CI, piped vitest, TTY shells). */
function stubTTY(value: boolean | undefined, run: () => void): void {
	const out = process.stdout as unknown as { isTTY?: boolean };
	const prev = out.isTTY;
	out.isTTY = value;
	try {
		run();
	} finally {
		if (prev === undefined) delete out.isTTY;
		else out.isTTY = prev;
	}
}

test("linked config saves preserve target and do not bake timeout environment", () => {
	const p = tmpConfig(), target = path.join(path.dirname(p), "target.json");
	const previous = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		fs.writeFileSync(target, '{}'); fs.symlinkSync(target, p);
		process.env.AGY_TURN_TIMEOUT_MIN = "37";
		stubTTY(false, () => {
			assert.equal(saveConfig({ mode: "plan" }, p).turnTimeoutMin, 20);
			assert.equal(loadConfig(p).turnTimeoutMin, 37);
		});
		assert.equal(fs.lstatSync(p).isSymbolicLink(), true);
		const stored = JSON.parse(fs.readFileSync(target, "utf8"));
		assert.equal(stored.mode, "plan");
		assert.equal(Object.hasOwn(stored, "turnTimeoutMin"), false);
	} finally {
		if (previous === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN; else process.env.AGY_TURN_TIMEOUT_MIN = previous;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("unrelated saves preserve absent timeout and explicit zero", () => {
	const p = tmpConfig();
	try {
		saveConfig({ mode: "plan" }, p);
		assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(p, "utf8")), "turnTimeoutMin"), false);
		saveConfig({ turnTimeoutMin: 0 }, p);
		saveConfig({ mode: "accept-edits" }, p);
		assert.equal(JSON.parse(fs.readFileSync(p, "utf8")).turnTimeoutMin, 0);
	} finally { fs.rmSync(path.dirname(p), { recursive: true, force: true }); }
});

test("config: defaults select the full bridge surface", () => {
	const p = tmpConfig();
	try {
		const c = loadConfig(p);
		assert.equal(c.bridgeTools, "all");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: bridgeTools round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		for (const surface of ["all", "mcp", "none"] as const) {
			saveConfig({ bridgeTools: surface }, p);
			assert.equal(loadConfig(p).bridgeTools, surface);
		}
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: unrelated save does not clobber bridgeTools", () => {
	const p = tmpConfig();
	try {
		saveConfig({ bridgeTools: "none" }, p);
		saveConfig({ mode: "plan" }, p);
		const c = loadConfig(p);
		assert.equal(c.bridgeTools, "none");
		assert.equal(c.mode, "plan");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: invalid bridgeTools value falls back to the default surface", () => {
	const p = tmpConfig();
	try {
		saveConfig({ bridgeTools: "bogus" as never }, p);
		assert.equal(loadConfig(p).bridgeTools, "all");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: askTool defaults on and round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).askTool, true);
		saveConfig({ askTool: false }, p);
		assert.equal(loadConfig(p).askTool, false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: digest defaults on and round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).digest, true);
		saveConfig({ digest: false }, p);
		assert.equal(loadConfig(p).digest, false);
		// An unrelated save must not resurrect the default.
		saveConfig({ mode: "plan" }, p);
		assert.equal(loadConfig(p).digest, false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

// --- issue #23: config.json boolean keys accept the /agy vocabulary -------
// The README and /agy speak on/off, so hand editors write "off"/"false" as
// STRINGS. Any non-empty string is truthy, which silently enabled every
// option the user tried to disable. Strings now parse; junk falls back to
// the per-key default and surfaces a parse warning (toast at startup;
// /agy doctor lists the per-value detail).

test("config: string booleans parse per the /agy vocabulary (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					askTool: "off",
					webTools: "on",
					digest: "false",
					systemPrompt: "0",
					skipPermissions: "false",
					readOnly: "off",
				}),
			);
			const c = loadConfig(p);
			assert.equal(c.askTool, false);
			assert.equal(c.webTools, true);
			// The bug class: a truthy string used to silently ENABLE digest.
			assert.equal(c.digest, false);
			assert.equal(c.systemPrompt, false);
			assert.equal(c.skipPermissions, false);
			assert.equal(c.readOnly, false);
			assert.equal(c.parseWarnings, undefined);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: string booleans take the /agy vocabulary, JSON numbers 0/1 count (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ skipPermissions: "off", askTool: "false", webTools: "1", digest: "on", systemPrompt: "0" }));
			const c = loadConfig(p);
			assert.equal(c.skipPermissions, false);
			assert.equal(c.askTool, false);
			assert.equal(c.webTools, true);
			assert.equal(c.digest, true);
			assert.equal(c.systemPrompt, false);
			assert.equal(c.parseWarnings, undefined);

			fs.writeFileSync(p, JSON.stringify({ skipPermissions: 0, askTool: 1 }));
			const n = loadConfig(p);
			assert.equal(n.skipPermissions, false);
			assert.equal(n.askTool, true);
			assert.equal(n.parseWarnings, undefined);

			fs.writeFileSync(p, JSON.stringify({ skipPermissions: 2 }));
			const junk = loadConfig(p);
			assert.equal(junk.skipPermissions, true, "junk numbers fall back to the safe default");
			assert.ok(junk.parseWarnings?.some((w) => w.includes("skipPermissions")), "junk number warns");
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: boolean junk falls back to the per-key default with a parse warning (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			// Per-key defaults: skipPermissions true, askTool true, webTools false,
			// digest true, systemPrompt true.
			const cases: Array<[string, unknown, boolean]> = [
				["skipPermissions", "maybe", true],
				["askTool", 7, true],
				["webTools", "disabled", false],
				["digest", "", true],
				["systemPrompt", [], true],
			];
			for (const [key, junk, expectedDefault] of cases) {
				fs.writeFileSync(p, JSON.stringify({ [key]: junk }));
				const c = loadConfig(p);
				assert.equal(c[key as "askTool"], expectedDefault, `${key} must fall back to its default`);
				assert.ok(c.parseWarnings?.some((w) => w.includes(key)), `${key} junk must warn`);
			}
			// null is absent-like: falls back silently, no warning.
			fs.writeFileSync(p, JSON.stringify({ askTool: null }));
			const c = loadConfig(p);
			assert.equal(c.askTool, true);
			assert.equal(c.parseWarnings, undefined);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: parse warnings stay in memory and user values stay untouched on disk (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ askTool: "junk" }));
			const c = loadConfig(p);
			assert.equal(c.parseWarnings?.length, 1);
			// An unrelated toggle must not rewrite the user's hand-edited value
			// and must never persist the in-memory warnings field.
			saveConfig({ mode: "plan" }, p);
			const onDisk = JSON.parse(fs.readFileSync(p, "utf8"));
			assert.equal(onDisk.askTool, "junk");
			assert.equal("parseWarnings" in onDisk, false);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: non-string enum values fall back instead of throwing (issue #23 review)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					defaultThinking: 5,
					bridgeTools: true,
					approvals: { gateMode: 1, mode: 2 },
					agent: 3,
					engine: 7,
				}),
			);
			const c = loadConfig(p);
			assert.equal(c.defaultThinking, "medium");
			assert.equal(c.bridgeTools, "all");
			assert.equal(c.approvals.gateMode, "auto");
			assert.equal(c.approvals.mode, "ask");
			assert.equal(c.agent, undefined);
			assert.equal(c.engine, "acp");
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: env override suppresses the file warning (file value never parsed)", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_SKIP_PERMISSIONS;
	try {
		fs.writeFileSync(p, JSON.stringify({ skipPermissions: "banana" }));
		process.env.AGY_SKIP_PERMISSIONS = "0";
		const c = loadConfig(p);
		assert.equal(c.skipPermissions, false, "env wins");
		assert.equal(c.parseWarnings, undefined, "no warning for a value that was never parsed");
	} finally {
		if (prev === undefined) delete process.env.AGY_SKIP_PERMISSIONS;
		else process.env.AGY_SKIP_PERMISSIONS = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: a hand-carried parseWarnings key never persists through saveConfig", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ parseWarnings: ["junk"], engine: "acp" }));
		withoutAgyEnvs(() => saveConfig({ inactivityTimeoutMin: 9 }, p));
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		assert.ok(!("parseWarnings" in raw), "computed warnings must not round-trip to disk");
		assert.equal(raw.inactivityTimeoutMin, 9);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: the startup warning message names the problem and the escape hatch", () => {
	const msg = configWarningsMessage(['skipPermissions: "banana" is not a recognized boolean (true/false, on/off, 1/0); using default true']);
	assert.match(msg, /unparseable/);
	assert.match(msg, /\/agy doctor/);
	assert.match(configWarningsMessage(["a", "b"]), /2 unparseable values/);
	assert.match(configWarningsMessage(["a"]), /1 unparseable value(?!s)/);
});

test("config: systemPrompt defaults on and round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).systemPrompt, true);
		saveConfig({ systemPrompt: false }, p);
		assert.equal(loadConfig(p).systemPrompt, false);
		saveConfig({ mode: "plan" }, p);
		assert.equal(loadConfig(p).systemPrompt, false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_SYSTEM_PROMPT env overrides the file in both directions", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_SYSTEM_PROMPT;
	try {
		saveConfig({ systemPrompt: true }, p);
		process.env.AGY_SYSTEM_PROMPT = "off";
		assert.equal(loadConfig(p).systemPrompt, false);
		saveConfig({ systemPrompt: false }, p);
		process.env.AGY_SYSTEM_PROMPT = "on";
		assert.equal(loadConfig(p).systemPrompt, true);
	} finally {
		if (prev === undefined) delete process.env.AGY_SYSTEM_PROMPT;
		else process.env.AGY_SYSTEM_PROMPT = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: turn caps default TTY-aware (headless 20m) and round-trip", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		// Headless branch pinned explicitly: the default must not depend on
		// ambient stdio (CI, piped vitest, TTY shells).
		stubTTY(false, () => {
			const c = loadConfig(p);
			assert.equal(c.turnTimeoutMin, 20);
			assert.equal(c.inactivityTimeoutMin, 5);
		});
		saveConfig({ turnTimeoutMin: 45, inactivityTimeoutMin: 0 }, p);
		const next = loadConfig(p);
		assert.equal(next.turnTimeoutMin, 45);
		assert.equal(next.inactivityTimeoutMin, 0);
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: turn cap defaults to 0 when stdout is a TTY", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		stubTTY(true, () => assert.equal(loadConfig(p).turnTimeoutMin, 0));
		stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20));
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: turn cap sanity range 1-1440; out-of-range falls back to the TTY-aware default", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		stubTTY(false, () => {
			saveConfig({ turnTimeoutMin: 1440 }, p);
			assert.equal(loadConfig(p).turnTimeoutMin, 1440);
			saveConfig({ turnTimeoutMin: 1441 }, p);
			assert.equal(loadConfig(p).turnTimeoutMin, 20);
			saveConfig({ turnTimeoutMin: 0.5 }, p);
			assert.equal(loadConfig(p).turnTimeoutMin, 20);
		});
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: invalid turn cap values fall back to the defaults, 0 stays disabled", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		stubTTY(false, () => {
			saveConfig({ turnTimeoutMin: -3, inactivityTimeoutMin: "abc" as never }, p);
			const c = loadConfig(p);
			assert.equal(c.turnTimeoutMin, 20);
			assert.equal(c.inactivityTimeoutMin, 5);
		});
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_TURN_TIMEOUT_MIN env overrides the file, 0 disables", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		saveConfig({ turnTimeoutMin: 45 }, p);
		process.env.AGY_TURN_TIMEOUT_MIN = "0";
		assert.equal(loadConfig(p).turnTimeoutMin, 0);
		process.env.AGY_TURN_TIMEOUT_MIN = "junk";
		stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20));
		// Whitespace-only must fall back too, never read as an explicit 0/disable.
		process.env.AGY_TURN_TIMEOUT_MIN = "  ";
		stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20));
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: defaultThinking accepts agy's full tier vocabulary", () => {
	for (const tier of ["low", "medium", "high", "xhigh"] as const) {
		const p = tmpConfig();
		try {
			fs.writeFileSync(p, JSON.stringify({ defaultThinking: tier }));
			assert.equal(loadConfig(p).defaultThinking, tier);
		} finally {
			fs.rmSync(path.dirname(p), { recursive: true, force: true });
		}
	}
});

test("config: AGY_DEFAULT_THINKING accepts xhigh, unknown and agy-less tiers fall back to medium", () => {
	const prev = process.env.AGY_DEFAULT_THINKING;
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ defaultThinking: "medium" }));
		process.env.AGY_DEFAULT_THINKING = "xhigh";
		assert.equal(loadConfig(p).defaultThinking, "xhigh");
		// agy has no max tier, so it is not part of the setting: it clamps to
		// the balanced default instead of surviving as an unknown value.
		process.env.AGY_DEFAULT_THINKING = "max";
		assert.equal(loadConfig(p).defaultThinking, "medium");
		process.env.AGY_DEFAULT_THINKING = "turbo";
		assert.equal(loadConfig(p).defaultThinking, "medium");
	} finally {
		if (prev === undefined) delete process.env.AGY_DEFAULT_THINKING;
		else process.env.AGY_DEFAULT_THINKING = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("migrateStaleDigestDefault: flips pre-flip digest:false once and preserves later deliberate off", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			// Legacy file with stale digest:false and no migration marker
			fs.writeFileSync(p, JSON.stringify({ engine: "acp", digest: false }));
			const first = migrateStaleDigestDefault(p);
			assert.equal(first.migrated, true);
			assert.equal(loadConfig(p).digest, true);
			const rawAfterFirst = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
			assert.equal(rawAfterFirst.digest, true);
			assert.equal(rawAfterFirst.digestMigrated, true);

			// Second run is a no-op
			assert.equal(migrateStaleDigestDefault(p).migrated, false);

			// Deliberate post-migration opt-out survives future restarts and unrelated saves
			saveConfig({ digest: false }, p);
			saveConfig({ mode: "plan" }, p);
			assert.equal(loadConfig(p).digest, false);
			assert.equal(migrateStaleDigestDefault(p).migrated, false);
			assert.equal(loadConfig(p).digest, false);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("migrateStaleDigestDefault: skips when AGY_DIGEST is set, file is missing, or digest !== false", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_DIGEST;
	try {
		// Missing file -> no-op, does not create file
		delete process.env.AGY_DIGEST;
		assert.equal(migrateStaleDigestDefault(p).migrated, false);
		assert.equal(fs.existsSync(p), false);

		// digest: true -> no-op
		fs.writeFileSync(p, JSON.stringify({ engine: "acp", digest: true }));
		assert.equal(migrateStaleDigestDefault(p).migrated, false);

		// AGY_DIGEST env set -> skips without writing marker
		fs.writeFileSync(p, JSON.stringify({ engine: "acp", digest: false }));
		process.env.AGY_DIGEST = "0";
		assert.equal(migrateStaleDigestDefault(p).migrated, false);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		assert.equal(raw.digest, false);
		assert.equal(raw.digestMigrated, undefined);
	} finally {
		if (prev === undefined) delete process.env.AGY_DIGEST;
		else process.env.AGY_DIGEST = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});
