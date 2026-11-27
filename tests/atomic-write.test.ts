import { test, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWrite } from "../src/atomic-write.js";

test("atomic write preserves ordinary path and refuses dangling and cyclic links", () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-test-"));
 try {
  const file = path.join(dir, "file");
  atomicWrite(file, "old", 0o600);
  atomicWrite(file, "new", 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  const missing = path.join(dir, "missing-link"), cycle = path.join(dir, "cycle");
  fs.symlinkSync("missing", missing); fs.symlinkSync("cycle", cycle);
  for (const link of [missing, cycle]) {
   assert.throws(() => atomicWrite(link, "bad", 0o600));
   assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  }
 } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("atomic write cleans its temp after write failure", () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-test-"));
 try {
  const file = path.join(dir, "file"); fs.writeFileSync(file, "old");
  const spy = vi.spyOn(fs, "writeFileSync").mockImplementation(() => { throw new Error("write failed"); });
  try { assert.throws(() => atomicWrite(file, "new", 0o600), /write failed/); } finally { spy.mockRestore(); }
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["file"]);
 } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
