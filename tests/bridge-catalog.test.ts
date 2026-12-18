import { describe, expect, it } from "vitest";
import { bridgedPiTools, isExcludedBridgeTool } from "../src/bridge-catalog.js";

const all = [
	{ name: "web_search", sourceInfo: { source: "pi-web-search" } },
	{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
	{ name: "read", sourceInfo: { source: "builtin" } },
	{ name: "antigravity", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "AskAntigravity", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_web_search", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_read_url", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "orchestrator_consult", sourceInfo: { source: "gentle-pi" } },
	{ name: "gentle_review", sourceInfo: { source: "gentle-pi" } },
	{ name: "mem_doctor", sourceInfo: { source: "gentle-engram" } },
	{ name: "mem_search", sourceInfo: { source: "gentle-engram" } },
];

describe("live Pi bridge catalog", () => {
	it("uses the active set, not the registered set", () => {
		expect(bridgedPiTools(all, ["read", "web_search"], "all", new Set()).map((t) => t.name)).toEqual(["web_search"]);
		expect(bridgedPiTools(all, ["mcp:files"], "all", new Set()).map((t) => t.name)).toEqual(["mcp:files"]);
	});
	it("supports session-only hide, MCP-only mode, and bridge-off", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set(["web_search", "mem_search", "gentle_review"])).map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "mcp", new Set()).map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "none", new Set()).map((t) => t.name)).toEqual([]);
	});
	it("never exposes the bridge's own tools, including the web wrappers", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set()).map((t) => t.name)).toEqual(["web_search", "mcp:files", "gentle_review", "mem_search"]);
	});
	it("filters out orchestrator and admin memory tools while allowing gentle_review and judgment tools", () => {
		expect(isExcludedBridgeTool("orchestrator_consult")).toBe(true);
		expect(isExcludedBridgeTool("orchestrator_send_message")).toBe(true);
		expect(isExcludedBridgeTool("gentle_review")).toBe(false);
		expect(isExcludedBridgeTool("gentle_review_capture")).toBe(false);
		expect(isExcludedBridgeTool("gentle_odd_phase")).toBe(true);
		expect(isExcludedBridgeTool("mem_doctor")).toBe(true);
		expect(isExcludedBridgeTool("mem_judge")).toBe(false);
		expect(isExcludedBridgeTool("mem_review")).toBe(false);
		expect(isExcludedBridgeTool("mem_compare")).toBe(false);
		expect(isExcludedBridgeTool("mem_search")).toBe(false);
		expect(isExcludedBridgeTool("mem_save")).toBe(false);
	});
});

describe("pi 1.x builtin MCP and tool_search admission (issue #34)", () => {
	const mcpTool = (name: string, path = "builtin:mcp") => ({ name, sourceInfo: { source: "builtin", path } });
	const tools = [
		mcpTool("mcp__srv__tool"),
		mcpTool("list_mcp_resources"),
		mcpTool("read_mcp_resource"),
		mcpTool("tool_search", "builtin:tool-search"),
		{ name: "web_search", sourceInfo: { source: "pi-web-search" } },
		{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
		{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
		{ name: "powershell", sourceInfo: { source: "builtin", path: "builtin:powershell" } },
		{ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } },
	];
	const active = tools.map((t) => t.name);
	const names = (result: Array<{ name: string }>) => result.map((t) => t.name);

	it("admits builtin MCP and discovery tools in all mode while keeping core builtins out", () => {
		const res = names(bridgedPiTools(tools, active, "all", new Set()));
		expect(res).toEqual(["mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search"]);
		expect(res).not.toContain("read");
		expect(res).not.toContain("bash");
		expect(res).not.toContain("powershell");
		expect(res).not.toContain("codemode");
	});

	it("admits builtin MCP and discovery tools in mcp mode alongside pi-mcp-adapter", () => {
		const withAdapter = [...tools, { name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } }];
		const allActive = [...active, "mcp:files"];
		expect(names(bridgedPiTools(withAdapter, allActive, "mcp", new Set()))).toEqual([
			"mcp__srv__tool",
			"list_mcp_resources",
			"read_mcp_resource",
			"tool_search",
			"mcp:files",
		]);
	});

	it("matches the allowlist exactly: near-miss paths and non-builtin sources stay out", () => {
		const tricky = [
			mcpTool("mcp__a", "builtin:mcp2"),
			mcpTool("mcp__b", "builtin:mcp-evil"),
			mcpTool("mcp__ts", "builtin:tool-search-extra"),
			{ name: "mcp__c", sourceInfo: { source: "local", path: "builtin:mcp" } },
			{ name: "mcp__d", sourceInfo: { source: "builtin", path: "builtin:mcp" } },
		];
		const activeTricky = tricky.map((t) => t.name);
		expect(names(bridgedPiTools(tricky, activeTricky, "mcp", new Set()))).toEqual(["mcp__d"]);
	});

	it("deny gates still bind over the allowlist (inactive, hidden, none, excluded names)", () => {
		expect(names(bridgedPiTools(tools, ["read"], "all", new Set()))).toEqual([]);
		expect(names(bridgedPiTools(tools, active, "all", new Set(["tool_search"])))).not.toContain("tool_search");
		expect(bridgedPiTools(tools, active, "none", new Set())).toEqual([]);
		// A builtin:mcp source cannot smuggle in excluded bridge/orchestrator names.
		const smuggled = [...tools, mcpTool("AskAntigravity"), mcpTool("bridge_poll_result"), mcpTool("orchestrator_run")];
		const res = names(bridgedPiTools(smuggled, smuggled.map((t) => t.name), "all", new Set()));
		expect(res).not.toContain("AskAntigravity");
		expect(res).not.toContain("bridge_poll_result");
		expect(res).not.toContain("orchestrator_run");
	});

	it("follows the live active set as tool_search activates deferred tools", () => {
		const before = active.filter((n) => n !== "mcp__srv__tool");
		expect(names(bridgedPiTools(tools, before, "all", new Set()))).not.toContain("mcp__srv__tool");
		expect(names(bridgedPiTools(tools, active, "all", new Set()))).toContain("mcp__srv__tool");
	});

	it("pi builds without sourceInfo.path keep legacy behavior", () => {
		const legacy = [{ name: "git_commit" }, { name: "read", sourceInfo: { source: "builtin" } }];
		const legacyActive = legacy.map((t) => t.name);
		expect(names(bridgedPiTools(legacy, legacyActive, "all", new Set()))).toEqual(["git_commit"]);
		expect(names(bridgedPiTools(legacy, legacyActive, "mcp", new Set()))).toEqual([]);
	});
});
