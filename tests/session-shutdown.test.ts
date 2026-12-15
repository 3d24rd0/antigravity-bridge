import { test, expect, vi } from "vitest";

const state = vi.hoisted(() => ({ flush: vi.fn(), closes: [] as string[] }));
vi.mock("../src/sessions.js", () => ({ SessionStore: class { flush = state.flush; } }));
vi.mock("../src/models.js", async (importOriginal) => ({ ...(await importOriginal<object>()), loadModelCatalogRaw: async () => "" }));
vi.mock("../src/config.js", async (importOriginal) => ({ ...(await importOriginal<object>()), loadConfig: () => ({ engine: "cli", bridgeTools: "none", askTool: false, webTools: false, approvals: { mode: "allow", gateMode: "off" }, acp: {} }), logsDir: () => "/unused" }));
vi.mock("../src/engine-settings.js", () => ({ engineSettingsPaths: () => [], ensureSendImmediately: () => "already-set" }));
vi.mock("../src/daily-log.js", () => ({ createDailyLogger: () => ({ log: () => {} }) }));
vi.mock("../src/acp/browser-capture.js", () => ({ setupAuthUrlCapture: () => ({ browserEnv: {}, file: "" }) }));
vi.mock("../src/driver.js", () => ({ StreamDriver: class { close = async () => { state.closes.push("stream"); }; } }));
vi.mock("../src/acp/driver.js", () => ({ AcpDriver: class { close = async () => { state.closes.push("acp"); }; } }));
vi.mock("../src/mcp-registration.js", () => ({ unregisterBridgeServer: () => {}, registerBridgeServer: () => {}, healBridgeSuppression: () => {}, sweepStaleBridgeServers: () => {} }));
vi.mock("../src/approval-hook.js", () => ({ removeGateHooks: () => ({ wrote: false }), stageGateHooks: () => ({}), sweepWorkspaceGateGroups: () => 0, hookScriptSource: () => "" }));
vi.mock("../src/process-cleanup.js", () => ({ installProcessCleanup: () => {}, signalExitCode: () => 0 }));

import entry from "../src/entry.js";

test("actual shutdown waits for pending session writes after driver teardown", async () => {
 let release!: () => void;
 state.flush.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
 const handlers: Record<string, Array<(...args: any[]) => unknown>> = {};
 const pi = { on: (name: string, fn: (...args: any[]) => unknown) => (handlers[name] ??= []).push(fn), registerEntryRenderer: () => {}, registerProvider: () => {}, registerCommand: () => {}, registerTool: () => {}, getAllTools: () => [], getActiveTools: () => [] };
 await entry(pi as never);
 const shutdown = handlers.session_shutdown.at(-1)!;
 let settled = false;
 const result = Promise.resolve(shutdown()).then(() => { settled = true; });
 await new Promise((resolve) => setTimeout(resolve, 0));
 expect(state.closes).toEqual(["stream", "acp"]);
 expect(settled).toBe(false);
 expect(state.flush).toHaveBeenCalledOnce();
 release();
 await result;
 expect(settled).toBe(true);
});
