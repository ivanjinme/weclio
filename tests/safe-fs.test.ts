import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { linkSync, symlinkSync, writeFileSync, renameSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { acquireLock } from "../src/core/file-lock.js";
import { readBoundedFile, writeFileAtomic } from "../src/core/safe-fs.js";
import { temp } from "./fixture-helpers.js";
import { readEnvFileSafe } from "../src/env-file.js";

test("temp removes state recreated by later test teardown without touching siblings", t => {
  const root = temp(t), fixtures = resolve(root, "tests");
  fs.mkdirSync(fixtures);
  fs.mkdirSync(resolve(fixtures, ".tmp-unrelated"));
  const script = `
    import test from "node:test";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { temp } from "${new URL("./fixture-helpers.ts", import.meta.url).href}";
    test("late scheduler shutdown", t => {
      const dir = temp(t);
      t.after(() => {
        mkdirSync(dir + "/state", { recursive: true });
        writeFileSync(dir + "/state/cron-state.json", "{}");
        console.log("late write complete");
      });
    });
  `;
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script],
    { cwd: root, env: { HOME: root }, encoding: "utf8", timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /late write complete/);
  assert.deepEqual(fs.readdirSync(fixtures), [".tmp-unrelated"]);
});

for (const code of ["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]) test("directory sync unsupported: " + code, t => {
  const file = resolve(temp(t), "dir/file"), sync = fs.fsyncSync;
  let attempted = false;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (!fs.fstatSync(fd).isDirectory()) return sync(fd);
    attempted = true;
    throw Object.assign(new Error(), { code });
  });
  assert.equal(writeFileAtomic(file, "ok").uncertain, false);
  assert.ok(attempted);
  assert.equal(fs.readFileSync(file, "utf8"), "ok");
});

test("bounded atomic writes reject stale versions and oversized UTF-8 before publication", t => {
  const file = resolve(temp(t), "file");
  const { stat } = writeFileAtomic(file, "v1", { expectedStat: null });
  writeFileAtomic(file, "v2", { expectedStat: stat });
  assert.throws(() => writeFileAtomic(file, "v3", { expectedStat: stat }));
  assert.throws(() => writeFileAtomic(file, "界", { maxBytes: 2 }));
  assert.equal(readBoundedFile(file, 2).data.toString(), "v2");
});

test("a lock released after EEXIST is retried once without claiming recovery", t => {
  const path = resolve(temp(t), "race.lock"), owner = acquireLock(path), link = fs.linkSync;
  let attempts = 0;
  t.mock.method(fs, "linkSync", (...args: Parameters<typeof fs.linkSync>) => {
    if (args[1] === path && ++attempts === 1) {
      owner.release();
      throw Object.assign(new Error(), { code: "EEXIST" });
    }
    return link(...args);
  });
  const lock = acquireLock(path);
  assert.equal(attempts, 2); assert.equal(lock.recovered, false);
  lock.verify(); lock.release();
});

test("release during metadata open also gets exactly one exclusive retry", t => {
  const path = resolve(temp(t), "read-race.lock"), owner = acquireLock(path), open = fs.openSync;
  let attempts = 0, released = false;
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (...args: Parameters<typeof fs.linkSync>) => { attempts++; return link(...args); });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === path && !released) { released = true; owner.release(); }
    return open(...args);
  });
  const lock = acquireLock(path);
  assert.equal(attempts, 2); assert.equal(lock.recovered, false); lock.release();
});

test("plain cooperative lock metadata recovers a dead PID but never steals a live lock", t => {
  const path = resolve(temp(t), "test.lock");
  fs.writeFileSync(path, JSON.stringify({ pid: 2147483647, createdAt: new Date().toISOString() }));
  const lock = acquireLock(path);
  assert.ok(lock.recovered);
  assert.throws(() => acquireLock(path), /occupied/);
  lock.release();
  assert.equal(fs.existsSync(path), false);
});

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
