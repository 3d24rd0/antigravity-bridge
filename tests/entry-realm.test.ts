import { describe, it, afterEach, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const state = vi.hoisted(() => ({
	flush: vi.fn(async () => {}),
	registeredServers: [] as Array<{ pid: number; port: number; token: string }>,
	unregisteredPids: [] as number[],
	sweptCount: 0,
	healedCount: 0,
	streamInstances: [] as Array<{
		id: number;
		activeHandle: object | null;
		closed: string[];
		emergencyClosed: number;
		onTurnEnd?: (o: { status: string; conversationId?: string }) => void;
		snapshot: () => { conversationId?: string };
	}>,
	acpInstances: [] as Array<{
		id: number;
		activeHandle: object | null;
		closed: string[];
		emergencyClosed: number;
		mcpServers: () => Array<{ url: string; headers?: Array<{ name: string; value: string }> }>;
		onPermissionRequest?: (req: unknown, ctx?: unknown) => Promise<string | undefined>;
		onTurnEnd?: (o: { status: string; conversationId?: string }) => void;
		snapshot: () => { conversationId?: string };
	}>,
	cleanupHandlers: new Map<string, { exit: () => void }>(),
	tmpLogsDir: "",
}));

vi.mock("../src/sessions.js", () => ({
	SessionStore: class {
		flush = state.flush;
		get = () => undefined;
		set = () => {};
		delete = () => {};
		all = () => ({});
	},
}));
vi.mock("../src/models.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	loadModelCatalogRaw: async () => "",
}));
vi.mock("../src/config.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	loadConfig: () => ({
		engine: "acp",
		bridgeTools: "all",
		askTool: false,
		webTools: false,
		patchCleanupNotified: true,
		approvals: { mode: "ask", gateMode: "shadow" },
		acp: { usageEstimate: "off" },
		escalateLongTools: [],
	}),
	logsDir: () => state.tmpLogsDir,
}));
vi.mock("../src/engine-settings.js", () => ({
	engineSettingsPaths: () => [],
	ensureSendImmediately: () => "already-set",
}));
vi.mock("../src/daily-log.js", () => ({
	createDailyLogger: () => ({ log: () => {} }),
}));
vi.mock("../src/acp/browser-capture.js", () => ({
	setupAuthUrlCapture: () => ({ browserEnv: {}, file: "" }),
}));
vi.mock("../src/acp/setup.js", () => ({
	clearAcpAuthVerified: () => {},
	ensureAcpReady: async () => ({ status: "ready" }),
	inspectAcpSetup: async () => ({ status: "ready" }),
	resolveInstalledBinary: () => ({ bin: null }),
}));
vi.mock("../src/acp/update.js", () => ({
	checkAcpUpdate: async () => ({ status: "up-to-date" }),
}));
vi.mock("../src/agy-version.js", () => ({
	MIN_AGY_VERSION: "1.0.0",
	checkAgyCliVersion: async () => ({ status: "ok", raw: "1.5.12", version: "1.5.12" }),
	describeAgyVersionCheck: () => "",
	agyVersionVerdict: () => ({ status: "supported" }),
}));
vi.mock("../src/engine-picker.js", () => ({
	agyMissingMessage: () => "",
	isAgyInstalled: () => true,
}));
vi.mock("../src/driver.js", () => ({
	StreamDriver: class {
		id = state.streamInstances.length;
		activeHandle: object | null = null;
		closed: string[] = [];
		emergencyClosed = 0;
		log?: (...args: unknown[]) => void;
		onTurnEnd?: (o: { status: string; conversationId?: string }) => void;
		constructor() {
			state.streamInstances.push(this);
		}
		snapshot = () => ({ conversationId: undefined });
		close = async (_mode: string, reason: string, sync?: boolean) => {
			if (sync) this.emergencyClosed += 1;
			else this.closed.push(reason);
		};
	},
}));
vi.mock("../src/acp/driver.js", () => ({
	AcpDriver: class {
		id = state.acpInstances.length;
		activeHandle: object | null = null;
		closed: string[] = [];
		emergencyClosed = 0;
		mcpServers: () => Array<{ url: string; headers?: Array<{ name: string; value: string }> }>;
		onPermissionRequest?: (req: unknown, ctx?: unknown) => Promise<string | undefined>;
		onTurnEnd?: (o: { status: string; conversationId?: string }) => void;
		constructor(opts: {
			mcpServers: () => Array<{ url: string; headers?: Array<{ name: string; value: string }> }>;
			onPermissionRequest?: (req: unknown, ctx?: unknown) => Promise<string | undefined>;
		}) {
			this.mcpServers = opts.mcpServers;
			this.onPermissionRequest = opts.onPermissionRequest;
			state.acpInstances.push(this);
		}
		snapshot = () => ({ conversationId: undefined });
		close = async (_mode: string, reason: string, sync?: boolean) => {
			if (sync) this.emergencyClosed += 1;
			else this.closed.push(reason);
		};
	},
}));
vi.mock("../src/mcp-registration.js", () => ({
	registerBridgeServer: (entry: { pid: number; port: number; token: string }) => {
		state.registeredServers.push(entry);
	},
	unregisterBridgeServer: (pid: number) => {
		state.unregisteredPids.push(pid);
	},
	healBridgeSuppression: () => {
		state.healedCount += 1;
	},
	sweepStaleBridgeServers: () => {
		state.sweptCount += 1;
	},
}));
vi.mock("../src/process-cleanup.js", () => ({
	installProcessCleanup: (key: string, opts: { exit: () => void }) => {
		state.cleanupHandlers.set(key, opts);
	},
	signalExitCode: () => 0,
}));

import entry from "../src/entry.js";
import { bridgeMcpConfigExists, TOKEN_HEADER } from "../src/mcp-server.js";
import { gateHooksStaged } from "../src/approval-hook.js";
import { approvalHookScriptPath, __resetRealmForTests } from "../src/runtime.js";

function makeFakePi(toolName: string) {
	const handlers: Record<string, Array<(...args: any[]) => unknown>> = {};
	const providers: Array<{ name: string; config: { streamSimple: unknown } }> = [];
	const tools: Array<Record<string, unknown>> = [];
	const renderers: Record<string, (...args: any[]) => unknown> = {};
	const pi = {
		on: (name: string, fn: (...args: any[]) => unknown) => {
			(handlers[name] ??= []).push(fn);
		},
		registerEntryRenderer: (name: string, fn: (...args: any[]) => unknown) => {
			renderers[name] = fn;
		},
		registerProvider: (name: string, config: { streamSimple: unknown }) => {
			providers.push({ name, config });
		},
		registerCommand: () => {},
		registerTool: (def: Record<string, unknown>) => {
			tools.push(def);
		},
		events: { emit: () => {} },
		getAllTools: () => [{ name: toolName, description: toolName, parameters: { type: "object", properties: {} } }],
		getActiveTools: () => [toolName],
	};
	return { pi, handlers, providers, tools, renderers };
}

function makeSessionCtx(sessionId: string, onSelect: () => Promise<string | undefined>) {
	return {
		hasUI: true,
		ui: {
			notify: () => {},
			setStatus: () => {},
			confirm: async () => true,
			select: onSelect,
		},
		sessionManager: { getSessionId: () => sessionId },
		isProjectTrusted: () => false,
	};
}

async function listToolsOverHttp(url: string, token: string): Promise<{ status: number; names: string[] }> {
	const res = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: token,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	if (res.status !== 200) return { status: res.status, names: [] };
	const text = await res.text();
	const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
	const payload = dataLine ? (JSON.parse(dataLine.slice(5).trim()) as { result?: { tools?: Array<{ name: string }> } }) : {};
	return { status: 200, names: (payload.result?.tools ?? []).map((t) => t.name) };
}

afterEach(async () => {
	await __resetRealmForTests();
	if (state.tmpLogsDir) {
		fs.rmSync(state.tmpLogsDir, { recursive: true, force: true });
		state.tmpLogsDir = "";
	}
	state.flush.mockClear();
	state.registeredServers.length = 0;
	state.unregisteredPids.length = 0;
	state.sweptCount = 0;
	state.healedCount = 0;
	state.streamInstances.length = 0;
	state.acpInstances.length = 0;
	state.cleanupHandlers.clear();
});

describe("entry multi-session realm isolation (S3)", () => {
	it("isolates parent and child sessions: shared provider/listener, per-factory UI, refcounted teardown, coordinated emergencyCleanup", async () => {
		state.tmpLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-entry-realm-"));
		const parent = makeFakePi("parent_tool");
		const child = makeFakePi("child_tool");

		await entry(parent.pi as never);
		await entry(child.pi as never);

		// Both factories register the exact same realm streamSimple dispatcher
		expect(parent.providers[0].config.streamSimple).toBe(child.providers[0].config.streamSimple);

		let parentSelectCalls = 0;
		const parentCtx = makeSessionCtx("sess-parent", async () => {
			parentSelectCalls += 1;
			return "Allow once";
		});
		const childCtx = makeSessionCtx("sess-child", async () => "Allow once");

		for (const fn of parent.handlers.session_start) await fn({}, parentCtx);
		for (const fn of child.handlers.session_start) await fn({}, childCtx);

		// Process-wide registration & hygiene ran only once (on r.first)
		expect(state.registeredServers).toHaveLength(1);
		expect(state.sweptCount).toBe(1);
		expect(state.healedCount).toBe(1);

		const parentMcp = state.acpInstances[0].mcpServers()[0];
		const childMcp = state.acpInstances[1].mcpServers()[0];
		expect(parentMcp.url).toBe(childMcp.url);
		const parentToken = parentMcp.headers![0].value;
		const childToken = childMcp.headers![0].value;
		expect(parentToken).not.toBe(childToken);
		// Global registration carries realmToken (distinct from per-session tokens)
		expect(state.registeredServers[0].token).not.toBe(parentToken);
		expect(state.registeredServers[0].token).not.toBe(childToken);

		// Each session token lists its own Pi tool catalog
		const parentList = await listToolsOverHttp(parentMcp.url, parentToken);
		const childList = await listToolsOverHttp(childMcp.url, childToken);
		expect(parentList.names).toContain("parent_tool");
		expect(parentList.names).not.toContain("child_tool");
		expect(childList.names).toContain("child_tool");
		expect(childList.names).not.toContain("parent_tool");

		// Gate hooks & realm hook script are staged
		expect(bridgeMcpConfigExists()).toBe(true);
		expect(gateHooksStaged()).toBe(true);
		expect(fs.existsSync(approvalHookScriptPath())).toBe(true);

		// Emergency cleanup cleans BOTH parent and child drivers
		state.cleanupHandlers.get("pi-antigravity-bridge:extension")!.exit();
		expect(state.streamInstances[0].emergencyClosed).toBe(1);
		expect(state.acpInstances[0].emergencyClosed).toBe(1);
		expect(state.streamInstances[1].emergencyClosed).toBe(1);
		expect(state.acpInstances[1].emergencyClosed).toBe(1);

		// Re-stage hook script after emergency cleanup probe to verify child shutdown preserves it
		fs.writeFileSync(approvalHookScriptPath(), "// restaged\n", { mode: 0o600 });
		state.unregisteredPids.length = 0;

		// Child shuts down: must NOT break parent's UI, listener, gate hooks, hook script, or global MCP entry
		for (const fn of child.handlers.session_shutdown) await fn({}, childCtx);

		expect(state.unregisteredPids).toEqual([]);
		expect(bridgeMcpConfigExists()).toBe(true);
		expect(gateHooksStaged()).toBe(true);
		expect(fs.existsSync(approvalHookScriptPath())).toBe(true);
		// Child's token is revoked (403); parent's token still works (200)
		expect((await listToolsOverHttp(childMcp.url, childToken)).status).toBe(403);
		expect((await listToolsOverHttp(parentMcp.url, parentToken)).status).toBe(200);

		// Parent's activeUi survived child's shutdown
		const picked = await state.acpInstances[0].onPermissionRequest?.({
			options: [{ optionId: "allow-1", name: "Allow once", kind: "allow_once" }],
			toolCall: { title: "run_command" },
		});
		expect(parentSelectCalls).toBe(1);
		expect(picked).toBe("allow-1");

		// Parent shuts down (last member): listener closes, artifacts removed, global unregistered, store flushed
		for (const fn of parent.handlers.session_shutdown) await fn({}, parentCtx);

		expect(state.unregisteredPids).toEqual([process.pid]);
		expect(bridgeMcpConfigExists()).toBe(false);
		expect(gateHooksStaged()).toBe(false);
		expect(fs.existsSync(approvalHookScriptPath())).toBe(false);
		expect(state.flush).toHaveBeenCalled();
	});

	it("wires session_before_compact and session_before_tree to claim event.signal for multi-session summarizers", async () => {
		state.tmpLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-entry-realm-"));
		const parent = makeFakePi("parent_tool");
		const child = makeFakePi("child_tool");

		await entry(parent.pi as never);
		await entry(child.pi as never);

		const parentCtx = makeSessionCtx("sess-parent", async () => "Allow once");
		const childCtx = makeSessionCtx("sess-child", async () => "Allow once");
		for (const fn of parent.handlers.session_start) await fn({}, parentCtx);
		for (const fn of child.handlers.session_start) await fn({}, childCtx);

		expect(parent.handlers.session_before_compact?.length).toBeGreaterThan(0);
		expect(parent.handlers.session_before_tree?.length).toBeGreaterThan(0);
		expect(child.handlers.session_before_compact?.length).toBeGreaterThan(0);
		expect(child.handlers.session_before_tree?.length).toBeGreaterThan(0);

		const compactSignal = new AbortController().signal;
		const treeSignal = new AbortController().signal;
		for (const fn of child.handlers.session_before_compact) await fn({ signal: compactSignal }, childCtx);
		for (const fn of parent.handlers.session_before_tree) await fn({ signal: treeSignal }, parentCtx);

		// Calling the shared realm streamSimple with a synthetic sessionId and claimed signal
		// must NOT fail with "Antigravity bridge: no live session in this process".
		const streamSimple = parent.providers[0].config.streamSimple as (
			model: unknown,
			context: unknown,
			options?: { sessionId?: string; signal?: AbortSignal },
		) => AsyncIterable<{ type: string; error?: { errorMessage?: string } }>;
		const fakeModel = { id: "gemini-3-flash-acp", api: "agy-bridge", provider: "antigravity" };

		const runRefusalCheck = async (signal: AbortSignal) => {
			const s = streamSimple(fakeModel, { messages: [] }, { sessionId: "synthetic-summary-id", signal });
			for await (const ev of s) {
				if (ev.type === "error") return ev.error?.errorMessage ?? "";
			}
			return "";
		};

		const compactErr = await runRefusalCheck(compactSignal);
		const treeErr = await runRefusalCheck(treeSignal);
		expect(compactErr).not.toMatch(/no live session/i);
		expect(treeErr).not.toMatch(/no live session/i);

		// Unclaimed synthetic sessionId still refuses with "no live session"
		const unclaimedErr = await runRefusalCheck(new AbortController().signal);
		expect(unclaimedErr).toMatch(/no live session/i);

		for (const fn of child.handlers.session_shutdown) await fn({}, childCtx);
		for (const fn of parent.handlers.session_shutdown) await fn({}, parentCtx);
	});

	it("hides antigravity replay wrapper (v1.17.1), renders native query, and folds native fileOps in session_before_compact (#32)", async () => {
		state.tmpLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-entry-realm-"));
		const fake = makeFakePi("my_tool");
		await entry(fake.pi as never);

		// v1.17.1: replay wrapper stays registered & active, but omitted from model declarations and codemode.
		const replayTool = fake.tools.find((t) => t.name === "antigravity");
		expect(replayTool).toBeDefined();
		expect(replayTool?.exposure).toBe("model-only");
		const prepareLoadout = replayTool?.prepareLoadout as (() => { hiddenDeclarations?: string[] }) | undefined;
		expect(prepareLoadout?.()).toEqual({ hiddenDeclarations: ["antigravity"] });

		// #32: agy-native-event renderer displays query when path is absent.
		const renderer = fake.renderers["agy-native-event"];
		expect(renderer).toBeTypeOf("function");
		const theme = { fg: (_token: string, text: string) => text };
		const rendered = renderer(
			{ data: { name: "grep_search", status: "completed", query: "findNeedle" } },
			{ expanded: false },
			theme,
		) as { render: (w: number) => string[] };
		expect(rendered.render(120).join("\n")).toContain("findNeedle");

		// #32: session_before_compact folds completed native ACP file activity into preparation.fileOps.
		const ctx = makeSessionCtx("sess-compact", async () => "Allow once");
		for (const fn of fake.handlers.session_start) await fn({}, ctx);

		const fileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
		const branchEntries = [
			{
				type: "custom",
				customType: "agy-native-event",
				data: { name: "view_file", status: "completed", path: "/repo/read-me.ts" },
			},
			{
				type: "custom",
				customType: "agy-native-event",
				data: { name: "replace_file_content", status: "completed", path: "/repo/edit-me.ts" },
			},
			{
				type: "custom",
				customType: "agy-native-event",
				data: { name: "view_file", status: "completed", mcpServer: "gh", path: "/repo/mcp-skip.ts" },
			},
		];
		for (const fn of fake.handlers.session_before_compact) {
			await fn({ signal: new AbortController().signal, branchEntries, preparation: { fileOps } }, ctx);
		}
		expect([...fileOps.read]).toEqual(["/repo/read-me.ts"]);
		expect([...fileOps.edited]).toEqual(["/repo/edit-me.ts"]);

		for (const fn of fake.handlers.session_shutdown) await fn({}, ctx);
	});
});
