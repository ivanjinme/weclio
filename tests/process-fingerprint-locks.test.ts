import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { getOwnProcessFingerprint } from "../src/core/process-fingerprint.js";
import { memoryWrite } from "../src/bridge/memory/store.js";
import { acquireLock } from "../src/core/safe-fs.js";
import { recordSkillUsage } from "../src/bridge/skills/usage.js";
import { fixture, body } from "./skill-lifecycle-helpers.js";

for (const name of ["memory.lock", "review.lock", "skills.lock", "skill-usage.lock"]) {
  test(`${name} writes cached process fingerprint and 0600 metadata, then removes only its own lock`, t => {
    const f = fixture(t), path = resolve(f.state, name), original = fs.fsyncSync;
    const expected = getOwnProcessFingerprint(); assert.ok(expected);
    let observed = 0;
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.existsSync(path)) {
        const meta = JSON.parse(fs.readFileSync(path, "utf8"));
        assert.equal(meta.pid, process.pid); assert.equal(meta.startTime, expected.startTime);
        assert.ok(Number.isFinite(Date.parse(meta.createdAt)));
        assert.deepEqual(Object.keys(meta).sort(), name === "review.lock"
          ? ["acquiredAt", "createdAt", "pid", "startTime", "token", "version"] : ["createdAt", "pid", "startTime"]);
        assert.equal(fs.statSync(path).mode & 0o777, 0o600); observed++;
      }
      return original(fd);
    });
    syncBuiltinESMExports();
    try {
      if (name === "memory.lock") assert.equal(memoryWrite(f.options, { op: "add", text: "Verified fact\n", expectedVersion: "missing" }).kind, "ok");
      if (name === "review.lock") { const lock = acquireLock(path); lock.verify(); lock.release(); }
      if (name === "skills.lock") assert.equal(f.service.propose({ name: "demo", action: "create", rationale: "Verified workflow", content: body() }).kind, "ok");
      if (name === "skill-usage.lock") assert.equal(recordSkillUsage(f.options, { skills: ["demo"], channel: "acp", hadFailure: false }).kind, "ok");
      assert.ok(observed > 0); assert.equal(fs.existsSync(path), false);
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  });
  test(`${name} handles an obsolete fingerprint`, t => {
    const f = fixture(t), path = resolve(f.state, name);
    const metadata = JSON.stringify({ pid: process.pid, startTime: "obsolete", createdAt: "2000-01-01T00:00:00.000Z" });
    fs.writeFileSync(path, metadata); t.mock.method(console, "log", () => {});
    if (name === "memory.lock") assert.equal(memoryWrite(f.options, { op: "add", text: "fact", expectedVersion: "missing" }).kind, "ok");
    if (name === "review.lock") acquireLock(path).release();
    if (name === "skills.lock") assert.equal(f.service.propose({ name: "demo", action: "create", rationale: "Verified workflow", content: body() }).kind, "ok");
    if (name === "skill-usage.lock") {
      // Telemetry still has its own lock until the Skills migration.
      assert.equal(recordSkillUsage(f.options, { skills: ["demo"], channel: "acp", hadFailure: false, waitForLock: false }).kind, "degraded");
      assert.equal(fs.readFileSync(path, "utf8"), metadata);
    } else assert.equal(fs.existsSync(path), false);
  });
}
