import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { acquireLock, readBoundedFile, writeFileAtomic } from "../src/core/safe-fs.js";
import { temp } from "./helpers.js";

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

test("plain cooperative lock metadata recovers a dead PID but never steals a live lock", t => {
  const path = resolve(temp(t), "test.lock");
  fs.writeFileSync(path, JSON.stringify({ pid: 2147483647, createdAt: new Date().toISOString() }));
  const lock = acquireLock(path);
  assert.ok(lock.recovered);
  assert.throws(() => acquireLock(path), /occupied/);
  lock.release();
  assert.equal(fs.existsSync(path), false);
});
