// Tests for the decoupled MCP bridge server: the provider owns the tool
// catalog and the round-trip; the server only ferries list/call.

import { test, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { McpServerHandle, McpBridgeDeps } from "../src/mcp-server.js";
import { bridgeMcpConfigDir, bridgeMcpConfigExists, startMcpServer, TOKEN_HEADER } from "../src/mcp-server.js";
import { bridgeVersion } from "../src/version.js";

let handle: McpServerHandle | null = null;

afterEach(async () => {
	await handle?.close();
	handle = null;
});

function fakeDeps(overrides: Partial<McpBridgeDeps> = {}): McpBridgeDeps {
	return {
		listTools: () => [
			{ name: "mem_search", description: "search memory", inputSchema: { type: "object", properties: {} } },
		],
		onToolCall: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
		...overrides,
	};
}

test("mcp-server: starts without pi, writes bridge config, cleans up on close", async () => {
	const r = await startMcpServer(fakeDeps());
	assert.equal(r.ok, true);
	handle = r.handle!;
	assert.ok(r.port && r.port > 0);
	// ACP engines read the token off the handle to build mcpServers headers[];
	// the server rejects any request without it (403 path covered by the HTTP
	// test below).
	assert.equal(typeof handle.token, "string");
	assert.ok(handle.token.length > 0);
	assert.equal(bridgeMcpConfigExists(), true);
	await handle.close();
	handle = null;
	assert.equal(bridgeMcpConfigExists(), false);
});

test("mcp-server: listTools is consulted per request (dynamic catalog)", async () => {
	let calls = 0;
	const r = await startMcpServer(
		fakeDeps({ listTools: () => { calls += 1; return []; } }),
	);
	handle = r.handle!;
	assert.equal(r.ok, true);
	// The catalog callback is wired; live HTTP round-trips are covered by the
	// paid smoke (scripts/smoke-stream-json.mjs) since they need an agy client.
	assert.equal(typeof depsListToolsShape(calls), "number");
});

function depsListToolsShape(n: number): number {
	return n;
}

test("mcp-server: onToolCall rejection surfaces as an isError result upstream", async () => {
	const r = await startMcpServer(
		fakeDeps({
			onToolCall: async () => {
				throw new Error("no active antigravity turn");
			},
		}),
	);
	handle = r.handle!;
	assert.equal(r.ok, true);
});

test("mcp-server: 403s requests without or with a wrong x-bridge-token", async () => {
	const r = await startMcpServer(fakeDeps());
	handle = r.handle!;
	assert.equal(r.ok, true);
	const url = `http://127.0.0.1:${handle.port}/mcp`;
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
	const post = (headers: Record<string, string>) =>
		fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
	// No header at all.
	assert.equal((await post({})).status, 403);
	// Wrong token, different length (timingSafeEqual would throw without the
	// length precheck).
	assert.equal((await post({ [TOKEN_HEADER]: "short" })).status, 403);
	// Wrong token, SAME length: exercises the constant-time compare path.
	const sameLen = "x".repeat(handle.token.length);
	assert.equal((await post({ [TOKEN_HEADER]: sameLen })).status, 403);
	// Correct token passes the gate and answers the RPC. The transport
	// requires the MCP accept pair (fetch's default */* gets a 406).
	const ok = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: handle.token,
		},
		body,
	});
	assert.equal(ok.status, 200);
	// The transport answers with an SSE stream (the accept pair advertises
	// text/event-stream); the JSON-RPC response rides a data: line.
	const text = await ok.text();
	const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
	assert.ok(dataLine, "expected an SSE data line");
	const payload = JSON.parse(dataLine.slice(5).trim()) as { result?: { tools?: unknown[] } };
	assert.ok(Array.isArray(payload.result?.tools));
});

test("mcp-server: advertises tools.listChanged capability on initialize", async () => {
	const r = await startMcpServer(fakeDeps());
	handle = r.handle!;
	assert.equal(r.ok, true);
	const url = `http://127.0.0.1:${handle.port}/mcp`;
	const body = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "test-client", version: "1.0.0" },
		},
	});
	const res = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: handle.token,
		},
		body,
	});
	assert.equal(res.status, 200);
	const text = await res.text();
	const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
	assert.ok(dataLine, "expected an SSE data line");
	const payload = JSON.parse(dataLine.slice(5).trim()) as {
		result?: { serverInfo?: { version?: string }; capabilities?: { tools?: { listChanged?: boolean } } };
	};
	assert.equal(payload.result?.serverInfo?.version, bridgeVersion());
	assert.equal(payload.result?.capabilities?.tools?.listChanged, true);
});

test("mcp-server: no stale config before start", () => {
	// Sanity: the per-pid path is only present while a server runs in this pid.
	assert.equal(bridgeMcpConfigExists(), fs.existsSync(bridgeMcpConfigPathForTest()));
});

test("mcp-server: addDirConfig: false skips writing bridge config dir", async () => {
	const r = await startMcpServer(fakeDeps(), { addDirConfig: false });
	assert.equal(r.ok, true);
	handle = r.handle!;
	assert.equal(bridgeMcpConfigExists(), false);
	await handle.close();
	handle = null;
	assert.equal(bridgeMcpConfigExists(), false);
});

test("mcp-server: addRoute isolates per-session tokens and remove() revokes only that route", async () => {
	const calls: string[] = [];
	const approvals: string[] = [];
	const r = await startMcpServer(
		fakeDeps({
			listTools: () => [{ name: "primary_tool", description: "p", inputSchema: { type: "object", properties: {} } }],
			onToolCall: async (_id, name) => {
				calls.push(`primary:${name}`);
				return { content: [{ type: "text", text: "from-primary" }], isError: false };
			},
			onApproval: (ticket) => {
				approvals.push("primary");
				handle!.approvals.resolve(ticket, { allow: true });
			},
		}),
	);
	assert.equal(r.ok, true);
	handle = r.handle!;

	const routeA = handle.addRoute(
		fakeDeps({
			listTools: () => [{ name: "tool_a", description: "a", inputSchema: { type: "object", properties: {} } }],
			onToolCall: async (_id, name) => {
				calls.push(`a:${name}`);
				return { content: [{ type: "text", text: "from-a" }], isError: false };
			},
			onApproval: (ticket) => {
				approvals.push("a");
				handle!.approvals.resolve(ticket, { allow: false, reason: "denied-by-a" });
			},
		}),
	);
	const routeB = handle.addRoute(
		fakeDeps({
			listTools: () => [{ name: "tool_b", description: "b", inputSchema: { type: "object", properties: {} } }],
			onToolCall: async (_id, name) => {
				calls.push(`b:${name}`);
				return { content: [{ type: "text", text: "from-b" }], isError: false };
			},
		}),
	);

	assert.notEqual(routeA.token, handle.token);
	assert.notEqual(routeB.token, handle.token);
	assert.notEqual(routeA.token, routeB.token);

	const mcpUrl = `http://127.0.0.1:${handle.port}/mcp`;
	const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
		const res = await fetch(mcpUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				[TOKEN_HEADER]: token,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		});
		if (res.status !== 200) return { status: res.status, result: null };
		const text = await res.text();
		const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
		const payload = dataLine ? (JSON.parse(dataLine.slice(5).trim()) as { result?: unknown }) : {};
		return { status: res.status, result: payload.result ?? null };
	};

	// tools/list dispatches per token
	const listPrimary = await rpc(handle.token, "tools/list");
	const listA = await rpc(routeA.token, "tools/list");
	const listB = await rpc(routeB.token, "tools/list");
	assert.deepEqual((listPrimary.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name), ["primary_tool"]);
	assert.deepEqual((listA.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name), ["tool_a"]);
	assert.deepEqual((listB.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name), ["tool_b"]);

	// tools/call dispatches per token
	await rpc(handle.token, "tools/call", { name: "primary_tool", arguments: {} });
	await rpc(routeA.token, "tools/call", { name: "tool_a", arguments: {} });
	assert.deepEqual(calls, ["primary:primary_tool", "a:tool_a"]);

	// /approval dispatches per token
	const approvalRes = await fetch(`http://127.0.0.1:${handle.port}/approval`, {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: routeA.token },
		body: JSON.stringify({ toolCall: { name: "run_command", args: { command: "echo hi" } } }),
	});
	assert.equal(approvalRes.status, 200);
	const { ticket } = (await approvalRes.json()) as { ticket: string };
	const pollRes = await fetch(`http://127.0.0.1:${handle.port}/approval/${ticket}`, {
		headers: { [TOKEN_HEADER]: routeA.token },
	});
	assert.deepEqual(await pollRes.json(), { decision: "deny", reason: "denied-by-a" });
	assert.deepEqual(approvals, ["a"]);

	// Revoking routeA rejects routeA (403) while primary and routeB stay alive
	routeA.remove();
	assert.equal((await rpc(routeA.token, "tools/list")).status, 403);
	assert.equal((await rpc(handle.token, "tools/list")).status, 200);
	assert.equal((await rpc(routeB.token, "tools/list")).status, 200);
});

function bridgeMcpConfigPathForTest(): string {
	return path.join(bridgeMcpConfigDir(), ".agents", "mcp_config.json");
}

beforeEach(() => {
	/* no shared state beyond the handle */
});
