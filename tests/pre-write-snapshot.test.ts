import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { hash } from "../src/core/canonical-hash.js";
import { acquireFileLock, normalizeCapabilityPolicy, sandboxedEdit, sandboxedList, sandboxedRead, sandboxedSearch,
  sandboxedWrite, withFileLock, type PreWriteSnapshotPolicy } from "../src/core-runtime.js";
import { workspaceFixture } from "./fixture-helpers.js";

const MiB = 1024 * 1024;
function fixture(t: TestContext, limits: Partial<PreWriteSnapshotPolicy> = {}) {
  const { root, cwd } = workspaceFixture(t);
  const dir = resolve(cwd, ".history"), notes = resolve(cwd, "notes"), target = resolve(notes, "a.md");
  const lockPath = resolve(root, "private/history.lock"), lockDir = resolve(root, "writers");
  fs.mkdirSync(notes);
  const preWriteSnapshot = { dir, relativeTo: cwd, lockPath, includePaths: [notes], ...limits };
  const policy = { allowedRoots: [cwd], lockDir, preWriteSnapshot };
  const ids = () => fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => !name.startsWith(".")).sort() : [];
  const contents = () => ids().map(id => fs.readFileSync(resolve(dir, id, "content.bin"), "utf8"));
  const write = (text: string, name = "a.md") => sandboxedWrite(resolve(notes, name), text, policy);
  return { cwd, dir, notes, target, lockPath, lockDir, policy, ids, contents, write };
}

test("public file locks cover async settlement and release after errors", async t => {
  const { lockPath } = fixture(t);
  const result = withFileLock(lockPath, async lock => {
    await Promise.resolve();
    lock.verify();
    throw new Error("aborted");
  });
  assert.throws(() => acquireFileLock(lockPath), /occupied/);
  await assert.rejects(result, /aborted/);
  assert.equal(fs.existsSync(lockPath), false);
});

test("portable snapshot policy is strict, deeply frozen and idempotent across both JSON boundaries", t => {
  const { policy, notes, cwd } = fixture(t);
  const input = policy.preWriteSnapshot;
  const normalize = (preWriteSnapshot: PreWriteSnapshotPolicy) =>
    normalizeCapabilityPolicy({ filesystem: { enforceRoots: true, allowedRoots: [cwd], preWriteSnapshot } })!;
  const first = normalize({ ...input, includePaths: [notes + "/", notes] });
  const snap = first.filesystem!.preWriteSnapshot!;
  assert.deepEqual(snap, { ...input, maxFileBytes: MiB, maxTotalBytes: 20 * MiB, maxPerFile: 10, minKeepPerFile: 1 });
  assert.ok(Object.isFrozen(snap) && Object.isFrozen(snap.includePaths));
  assert.deepEqual(normalizeCapabilityPolicy(JSON.parse(JSON.stringify(first))), first);
  assert.deepEqual(normalizeCapabilityPolicy({ filesystem: JSON.parse(JSON.stringify(first.filesystem)) }), first);
  for (const bad of [{ maxFileBytes: 0 }, { maxTotalBytes: 1.5 }, { maxPerFile: NaN }, { minKeepPerFile: 11 }, { flag: true },
    { relativeTo: "relative" }, { lockPath: "/" }, { dir: "/a/../b" }, { includePaths: [] }, { includePaths: [cwd + "-other"] }])
    assert.throws(() => normalize({ ...input, ...bad }), /invalid_policy/);
  assert.throws(() => normalize(Object.defineProperty({ ...input }, "dir", { get: () => { throw new Error("getter"); } })), /invalid_policy/);
});

test("exact bytes and monotonic metadata; history and locks cannot be accessed through wanda-fs", t => {
  const h = fixture(t), old = "\ufeff繁體\r\nsecond\n";
  h.write(old); h.write(old);
  assert.deepEqual(h.ids(), []);
  const time = Date.now(); t.mock.method(Date, "now", () => time);
  sandboxedEdit(h.target, { oldText: "second", newText: "third" }, h.policy);
  h.write("final");
  assert.deepEqual(h.contents(), [old, old.replace("second", "third")]);
  h.ids().forEach((id, i) => {
    assert.match(id, /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(Number(id.slice(0, 13)), time + i);
    const dir = resolve(h.dir, id), file = resolve(dir, "content.bin"), meta = resolve(dir, "meta.json");
    for (const p of [dir, h.dir]) assert.equal(fs.statSync(p).mode & 0o777, 0o700);
    for (const p of [file, meta]) assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    const data = fs.readFileSync(file);
    assert.deepEqual(JSON.parse(fs.readFileSync(meta, "utf8")), { id, path: "notes/a.md", size: data.length,
      sha256: hash(data), createdAt: new Date(time + i).toISOString() });
    assert.throws(() => sandboxedRead(file, h.policy), /denied_path/);
    assert.throws(() => sandboxedWrite(meta, "", h.policy), /denied_path/);
  });
  assert.deepEqual(sandboxedSearch(".", "繁體", h.policy), []);
  assert.deepEqual(sandboxedList(".", h.policy).map(e => e.path), ["notes"]);
  assert.throws(() => sandboxedWrite(".history/x", "x", h.policy), /denied_path/);
});

test("no snapshot for excluded paths, non-text or oversized originals; exact limit and empty text are eligible", t => {
  const h = fixture(t, { maxFileBytes: 4 });
  const other = resolve(h.cwd, "notes-extra");
  fs.writeFileSync(other, "old"); sandboxedWrite(other, "new", h.policy);
  for (const body of [Buffer.from([0xff, 0xfe]), "A\0B", "12345"]) {
    fs.writeFileSync(h.target, body); h.write("safe");
  }
  assert.deepEqual(h.ids(), []);
  h.write(""); h.write("after");
  assert.deepEqual(h.contents(), ["safe", ""]);
});

test("writer lock precedes snapshot lock; contention and unsafe storage stop before original publication", t => {
  const h = fixture(t);
  h.write("old");
  withFileLock(h.lockPath, lock => {
    assert.throws(() => h.write("new"), /edit_conflict/);
    lock.verify();
  });
  assert.equal(fs.readFileSync(h.target, "utf8"), "old");
  fs.symlinkSync(h.notes, h.dir);
  assert.throws(() => h.write("new"), /denied_path/);
  fs.unlinkSync(h.dir);
  const { renameSync } = fs;
  let checked = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === h.target) {
      assert.equal(fs.existsSync(h.lockPath), false); assert.equal(h.ids().length, 1);
      assert.ok(fs.readdirSync(h.lockDir).some(name => name.endsWith(".lock"))); checked = true;
    }
    renameSync(from, to);
  });
  h.write("new"); assert.ok(checked);
  const lock = acquireFileLock(h.lockPath); lock.release();
});

for (const full of ["per-file", "global"]) test("failed publication preserves all history at " + full + " cap", t => {
  const h = fixture(t);
  h.write("base");
  const count = full === "global" ? 20 : 10;
  const data = Buffer.alloc(full === "global" ? MiB : 3, 65);
  for (let i = 0; i < count; i++) {
    const ms = 1700000000000 + i, id = ms + "-" + randomUUID(), entry = resolve(h.dir, id);
    fs.mkdirSync(entry, { recursive: true, mode: 0o700 });
    fs.writeFileSync(resolve(entry, "content.bin"), data, { mode: 0o600 });
    fs.writeFileSync(resolve(entry, "meta.json"), JSON.stringify({ id, path: "notes/" + (full === "global" ? i % 5 : "a") + ".md",
      size: data.length, sha256: hash(data), createdAt: new Date(ms).toISOString() }), { mode: 0o600 });
  }
  const before = h.ids();
  const { renameSync } = fs;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === h.target) {
      assert.equal(h.ids().length, count + 1);
      throw Object.assign(new Error("blocked"), { code: "EACCES" });
    }
    renameSync(from, to);
  });
  assert.throws(() => h.write("changed"), /denied_path/);
  assert.deepEqual(fs.readdirSync(h.dir).sort(), before);
  assert.equal(fs.readFileSync(h.target, "utf8"), "base");
  for (const id of before) assert.ok(fs.readFileSync(resolve(h.dir, id, "content.bin")).equals(data));
  mock.mock.restore(); h.write("changed");
  assert.equal(h.ids().length, count); assert.ok(!h.ids().includes(before[0]!));
});

test("failed snapshot directory sync never publishes the original or displaces history", t => {
  const h = fixture(t);
  h.write("one"); h.write("two");
  const { fsyncSync } = fs, inode = fs.statSync(h.dir).ino;
  let fail = true;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fail && fs.fstatSync(fd).ino === inode) { fail = false; throw new Error("sync failed"); }
    fsyncSync(fd);
  });
  assert.throws(() => h.write("three"), /io_error/);
  assert.deepEqual(h.contents(), ["one"]);
  assert.equal(fs.readFileSync(h.target, "utf8"), "two");
});

test("uncertain target fsync preserves the new snapshot and all previous copies", t => {
  const h = fixture(t, { maxPerFile: 1 });
  h.write("one"); h.write("two");
  const { fsyncSync } = fs, inode = fs.statSync(h.notes).ino;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).ino === inode) throw new Error("uncertain");
    fsyncSync(fd);
  });
  assert.equal(h.write("three").uncertain, true);
  assert.deepEqual(h.contents(), ["one", "two"]);
  assert.equal(fs.readFileSync(h.target, "utf8"), "three");
});

test("retention protects each path's newest copies, cleans stale staging only after success", t => {
  const h = fixture(t, { maxPerFile: 3, minKeepPerFile: 2, maxTotalBytes: 3 });
  for (const name of ["a.md", "b.md"]) for (const text of ["1", "2", "3"]) h.write(text, name);
  for (const name of [".stage-old", ".purge-old", ".purge-new"]) {
    const path = resolve(h.dir, name); fs.mkdirSync(path);
    if (name.endsWith("old")) fs.utimesSync(path, 1, 1);
  }
  h.write("4");
  assert.deepEqual(h.contents(), ["2", "1", "2", "3"]);
  assert.deepEqual(fs.readdirSync(h.dir).filter(n => n.startsWith(".")), [".purge-new"]);
});

test("a simultaneous successful write cannot evict history to make room for another writer's pending snapshot", t => {
  const h = fixture(t, { maxTotalBytes: 2 });
  h.write("1"); h.write("2"); h.write("3"); h.write("", "b.md");
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === h.target) { h.write("other", "b.md"); throw new Error("failed"); }
    renameSync(from, to);
  });
  assert.throws(() => h.write("never"), /io_error/);
  assert.deepEqual(h.contents(), ["1", "2", ""]);
});
