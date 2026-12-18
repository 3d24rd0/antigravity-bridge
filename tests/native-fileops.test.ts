import assert from "node:assert/strict";
import { test } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ACP_MUTATING_TOOLS, collectNativeFileOps, createFileOps } from "../src/native-fileops.js";
import type { NativeDisplayEvent } from "../src/provider.js";

function nativeEntry(data: Partial<NativeDisplayEvent>): SessionEntry {
	return {
		type: "custom",
		customType: "agy-native-event",
		id: "e1",
		parentId: null,
		timestamp: "2026-12-01T00:00:00.000Z",
		data: data as NativeDisplayEvent,
	} as unknown as SessionEntry;
}

test("collectNativeFileOps: folds completed native reads into read and mutating tools into edited", () => {
	const entries: SessionEntry[] = [
		nativeEntry({ name: "view_file", status: "completed", path: "/repo/src/a.ts" }),
		nativeEntry({ name: "read_file", status: "completed", path: "/repo/src/b.ts" }),
		nativeEntry({ name: "edit_file", status: "completed", path: "/repo/src/c.ts" }),
		nativeEntry({ name: "write_to_file", status: "completed", path: "/repo/src/d.ts" }),
		nativeEntry({ name: "replace_file_content", status: "completed", path: "/repo/src/e.ts" }),
		nativeEntry({ name: "multi_replace_file_content", status: "completed", path: "/repo/src/f.ts" }),
		nativeEntry({ name: "create_file", status: "completed", path: "/repo/src/g.ts" }),
		nativeEntry({ name: "write_file", status: "completed", path: "/repo/src/h.ts" }),
	];
	const ops = collectNativeFileOps(entries);
	assert.deepEqual([...ops.read].sort(), ["/repo/src/a.ts", "/repo/src/b.ts"]);
	assert.deepEqual(
		[...ops.edited].sort(),
		[
			"/repo/src/c.ts",
			"/repo/src/d.ts",
			"/repo/src/e.ts",
			"/repo/src/f.ts",
			"/repo/src/g.ts",
			"/repo/src/h.ts",
		],
	);
	assert.equal(ops.written.size, 0);
	for (const tool of [
		"edit_file",
		"write_to_file",
		"create_file",
		"write_file",
		"replace_file_content",
		"multi_replace_file_content",
	]) {
		assert.ok(ACP_MUTATING_TOOLS.has(tool));
	}
});

test("collectNativeFileOps: ignores non-completed, missing path, MCP calls, brain/system artifacts, and unrelated entries", () => {
	const entries: SessionEntry[] = [
		nativeEntry({ name: "view_file", status: "started", path: "/repo/started.ts" }),
		nativeEntry({ name: "view_file", status: "failed", path: "/repo/failed.ts" }),
		nativeEntry({ name: "grep_search", status: "completed", output: "matches" }),
		nativeEntry({ name: "view_file", status: "completed", mcpServer: "github", path: "/repo/mcp.ts" }),
		nativeEntry({
			name: "view_file",
			status: "completed",
			path: "/Users/me/.gemini/antigravity/brain/conv-1/task.md",
		}),
		nativeEntry({
			name: "view_file",
			status: "completed",
			path: "/Users/me/.gemini/antigravity/conv/.system_generated/logs/out.txt",
		}),
		{ type: "custom", customType: "other-entry", data: { path: "/repo/other.ts", status: "completed" } } as unknown as SessionEntry,
		{ type: "message", message: { role: "user", content: "hi", timestamp: 1 } } as unknown as SessionEntry,
	];
	const ops = collectNativeFileOps(entries);
	assert.equal(ops.read.size, 0);
	assert.equal(ops.edited.size, 0);
});

test("collectNativeFileOps: mutates an existing FileOperations object in place and dedupes", () => {
	const existing = createFileOps();
	existing.read.add("/repo/src/existing.ts");
	const ret = collectNativeFileOps(
		[
			nativeEntry({ name: "view_file", status: "completed", path: "/repo/src/existing.ts" }),
			nativeEntry({ name: "view_file", status: "completed", path: "/repo/src/new.ts" }),
		],
		existing,
	);
	assert.equal(ret, existing);
	assert.deepEqual([...existing.read].sort(), ["/repo/src/existing.ts", "/repo/src/new.ts"]);
});
