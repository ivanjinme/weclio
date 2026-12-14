import test from "node:test";
import assert from "node:assert/strict";
import { linkSync, symlinkSync, writeFileSync, renameSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { temp } from "./helpers.js";
import { readEnvFileSafe } from "../src/env-file.js";
import { acquireLock } from "../src/core/file-lock.js";

test("missing optional dotenv is empty; explicit dotenv preserves ENOENT", t => {
  const path = resolve(temp(t), ".env");
  assert.deepEqual(readEnvFileSafe(path), {});
  assert.throws(() => readEnvFileSafe(path, false), { code: "ENOENT" });
});
test("dotenv refuses symlinks, hardlinks, NUL bytes, invalid UTF-8 and oversized files", t => {
  const dir = temp(t), file = resolve(dir, ".env");
  for (const value of ["A=\0", Buffer.from([0xff]), "x".repeat(128 * 1024 + 1)]) {
    writeFileSync(file, value); assert.throws(() => readEnvFileSafe(file));
  }
  writeFileSync(file, "A=value"); assert.equal(readEnvFileSafe(file).A, "value");
  symlinkSync(file, file + ".sym"); assert.throws(() => readEnvFileSafe(file + ".sym"));
  linkSync(file, file + ".alias"); assert.throws(() => readEnvFileSafe(file));
});
test("unsafe lock and contention stay distinct; release never removes a replacement", t => {
  const path = resolve(temp(t), "shared.lock"), lock = acquireLock(path);
  assert.throws(() => acquireLock(path), { reason: "occupied" });
  renameSync(path, path + ".old"); writeFileSync(path, "replacement");
  assert.throws(() => acquireLock(path), { reason: "unsafe" });
  lock.release(); assert.equal(readFileSync(path, "utf8"), "replacement");
});
