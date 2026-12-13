import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, linkSync, lstatSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireExclusiveLock, readSafeUtf8Snapshot } from "../src/bridge/safe-io.js";
import { syncBuiltinESMExports } from "node:module";
import { temp } from "./helpers.js";

const fail = (tag = "safe_io_failed"): never => { throw new Error(tag); };

test("readSafeUtf8Snapshot: allowMissing false preserves ENOENT while default returns undefined", t => {
  const dir = temp(t);
  const missing = resolve(dir, "nope.json");
  assert.equal(readSafeUtf8Snapshot(missing, 1024, () => {}, () => fail()), undefined);
  assert.throws(
    () => readSafeUtf8Snapshot(missing, 1024, () => {}, () => fail(), { allowMissing: false }),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
});

test("readSafeUtf8Snapshot detects real edits and permission changes during a read", t => {
  const file = resolve(temp(t), "doc.txt");
  for (const change of [() => fs.appendFileSync(file, "!"), () => fs.chmodSync(file, 0)]) {
    writeFileSync(file, "hello");
    let changed = false;
    const readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
      const n = fs.readSync(fd, buffer, offset, length, position);
      if (!changed) { changed = true; change(); }
      return n;
    }) as typeof fs.readSync;
    assert.throws(() => readSafeUtf8Snapshot(file, 1024, () => {}, () => fail("changed"),
      { requireReadableMode: true, io: { ...fs, readSync } }), /changed/);
    assert.ok(changed);
  }
});

test("readSafeUtf8Snapshot: rejects symlinks, hardlinks, and NUL bytes", t => {
  const dir = temp(t);
  const target = resolve(dir, "real.txt");
  const sym = resolve(dir, "link.txt");
  const hard = resolve(dir, "hard.txt");
  const bin = resolve(dir, "bin.txt");
  writeFileSync(target, "ok");
  symlinkSync(target, sym);
  assert.throws(() => readSafeUtf8Snapshot(sym, 1024, () => {}, () => fail("sym_rejected")), /sym_rejected/);

  linkSync(target, hard);
  assert.throws(() => readSafeUtf8Snapshot(target, 1024, () => {}, () => fail("hard_rejected")), /hard_rejected/);
  unlinkSync(hard);

  writeFileSync(bin, Buffer.from([0x61, 0x00, 0x62]));
  assert.throws(() => readSafeUtf8Snapshot(bin, 1024, () => {}, () => fail("nul_rejected")), /nul_rejected/);
});

test("unsafe lock fails immediately instead of waiting for a live owner", t => {
  const file = resolve(temp(t), "bad.lock");
  writeFileSync(file, "{");
  const wait = t.mock.method(Atomics, "wait");
  assert.throws(() => acquireExclusiveLock(file, () => {}, {
    fail: () => fail("unsafe"), busy: () => fail("busy"), waitMs: 100,
  }), /unsafe/);
  assert.equal(wait.mock.callCount(), 0);
});

test("acquireExclusiveLock: lazy payload skipped on busy lock, cleaned up on payload throw, and never unlinks replacement", t => {
  const dir = temp(t);
  const lockPath = resolve(dir, "state.lock");
  let payloadCalls = 0;

  const first = acquireExclusiveLock(lockPath, () => {}, {
    busy: () => fail("busy"),
    fail: () => fail("lock_fail"),
    payload: () => { payloadCalls++; return JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }); },
  });
  assert.equal(payloadCalls, 1);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);

  let busyPayloadCalls = 0;
  assert.throws(
    () => acquireExclusiveLock(lockPath, () => {}, {
      busy: () => fail("busy"),
      fail: () => fail("lock_fail"),
      payload: () => { busyPayloadCalls++; return "never"; },
    }),
    /busy/,
  );
  assert.equal(busyPayloadCalls, 0);

  // Keep the original inode allocated via rename so Linux filesystems cannot reuse it for the replacement.
  const originalIno = lstatSync(lockPath).ino;
  const archivedLockPath = resolve(dir, "state.lock.orig");
  renameSync(lockPath, archivedLockPath);
  writeFileSync(lockPath, '{"owner":"replacement"}\n');
  const replacementIno = lstatSync(lockPath).ino;
  assert.notEqual(replacementIno, originalIno);
  first.release();
  assert.equal(existsSync(lockPath), true);
  assert.equal(lstatSync(lockPath).ino, replacementIno);
  unlinkSync(lockPath);
  unlinkSync(archivedLockPath);

  // Payload callback throwing must release the newly created lock file and propagate the error.
  assert.throws(
    () => acquireExclusiveLock(lockPath, () => {}, {
      busy: () => fail("busy"),
      fail: () => fail("lock_fail"),
      payload: () => { throw new Error("payload_boom"); },
    }),
    /payload_boom/,
  );
  assert.equal(existsSync(lockPath), false);
});
