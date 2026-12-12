import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MAX_STATE_BYTES, sessionBackend, StateStore } from "../src/bridge/state-store.js";
import { registerSecret } from "../src/logger.js";
import { temp } from "./helpers.js";

const chat = { defaultCwd: "/workspace", updatedAt: "old", activeSessionId: "old-session" };
const old = JSON.stringify({ version: 1, chats: { "1": chat } });
function fixture(t: TestContext) {
  const root = temp(t), dir = join(root, "private"), file = join(dir, "state.json");
  fs.mkdirSync(dir); fs.writeFileSync(file, old);
  return { root, dir, file };
}

test("construction is read-only, uses NOFOLLOW and leaves legacy agy ownership implicit", t => {
  const { file, dir } = fixture(t), open = fs.openSync;
  fs.chmodSync(dir, 0o755); fs.chmodSync(file, 0o644);
  const flags: number[] = [];
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === file) flags.push(Number(args[1]));
    return open(...args);
  });
  const store = new StateStore(file);
  assert.equal(flags.length, 1); assert.ok(flags[0]! & fs.constants.O_NOFOLLOW);
  assert.equal(store.lastCommit, undefined); assert.equal(sessionBackend(store.get("1")!), "agy");
  assert.equal(fs.readFileSync(file, "utf8"), old);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755); assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  store.set("2", chat); assert.equal(store.lastCommit, "committed");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(new StateStore(file).get("1")!.activeSessionBackend, undefined);
});

test("read and write enforce the same byte budget; a missing parent is not created by a rejection", t => {
  const { root, file } = fixture(t);
  fs.truncateSync(file, MAX_STATE_BYTES + 1);
  assert.throws(() => new StateStore(file), /拒绝覆盖/);
  const dir = join(root, "missing"), store = new StateStore(join(dir, "state.json"));
  assert.throws(() => store.set("1", { ...chat, preferredModel: "界".repeat(Math.ceil(MAX_STATE_BYTES / 3)) }), /state_too_large/);
  assert.equal(store.lastCommit, "not_committed"); assert.equal(fs.existsSync(dir), false);
});

for (const kind of ["symlink", "dangling", "hardlink", "parent", "ancestor"] as const) test(`reject ${kind} before read and after construction`, t => {
  const { root, dir, file } = fixture(t), store = new StateStore(file), other = join(root, "other");
  if (kind === "parent" || kind === "ancestor") {
    fs.renameSync(dir, other); fs.symlinkSync(other, dir);
    if (kind === "ancestor") {
      const nested = join(dir, "nested", "state.json");
      assert.throws(() => new StateStore(nested), /拒绝覆盖/);
      assert.equal(fs.existsSync(join(other, "nested")), false);
    }
  } else if (kind === "hardlink") fs.linkSync(file, other);
  else {
    fs.renameSync(file, other); fs.symlinkSync(kind === "symlink" ? other : join(root, "missing"), file);
  }
  assert.throws(() => new StateStore(file), /拒绝覆盖/);
  assert.throws(() => store.setActiveProvider("gemini_api")); assert.equal(store.activeProvider(), "subscription");
  assert.equal(fs.readFileSync(kind === "parent" || kind === "ancestor" ? join(other, "state.json") : other, "utf8"), old);
});

test("a link inserted between lstat and open cannot redirect a read", t => {
  const { root, file } = fixture(t), open = fs.openSync, other = join(root, "other");
  fs.writeFileSync(other, old);
  let attempted = false;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === file) { attempted = true; fs.unlinkSync(file); fs.symlinkSync(other, file); }
    return open(...args);
  });
  assert.throws(() => new StateStore(file), /拒绝覆盖/); assert.ok(attempted);
  assert.equal(fs.readFileSync(other, "utf8"), old);
});

test("a changed destination during file sync blocks rename", t => {
  const { file } = fixture(t), sync = fs.fsyncSync, store = new StateStore(file);
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd); fs.writeFileSync(file, "external replacement");
  });
  assert.throws(() => store.set("2", chat)); assert.equal(store.lastCommit, "not_committed");
  assert.equal(store.get("2"), undefined);
  assert.equal(fs.readFileSync(file, "utf8"), "external replacement");
});

test("changed ancestor identity is rejected even if the original parent directory is moved back", t => {
  const root = temp(t), parent = join(root, "parent"), dir = join(parent, "state"), file = join(dir, "state.json");
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, old);
  const store = new StateStore(file), moved = join(root, "moved");
  fs.renameSync(parent, moved); fs.mkdirSync(parent); fs.renameSync(join(moved, "state"), dir);
  assert.throws(() => store.delete("1")); assert.equal(fs.readFileSync(file, "utf8"), old);
});

test("random exclusive writes leave the former fixed PID path and other writers' replacements alone", t => {
  const { dir, file } = fixture(t), store = new StateStore(file), rename = fs.renameSync;
  const stale = file + ".tmp." + process.pid; fs.writeFileSync(stale, "untouched");
  const paths = new Set<string>();
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    paths.add(String(args[0])); return rename(...args);
  });
  store.set("2", chat); store.set("3", chat);
  assert.equal(paths.size, 2); assert.equal(fs.readFileSync(stale, "utf8"), "untouched");
  const newer = new StateStore(file); newer.delete("1");
  assert.throws(() => store.delete("2")); assert.ok(new StateStore(file).get("2"));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["state.json", "state.json.tmp." + process.pid]);
});

for (const stage of ["file_sync", "rename", "tamper", "replacement"] as const) test(`before commit: ${stage} preserves state and cleans only our temporary inode`, t => {
  const { file, dir } = fixture(t), store = new StateStore(file), sync = fs.fsyncSync;
  if (stage === "rename") t.mock.method(fs, "renameSync", () => { throw new Error("injected"); });
  else t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (stage === "file_sync") throw new Error("injected");
    sync(fd);
    const staged = join(dir, fs.readdirSync(dir).find(p => p.startsWith("state.json.tmp."))!);
    if (stage === "replacement") fs.unlinkSync(staged);
    fs.writeFileSync(staged, "replacement");
  });
  assert.throws(() => store.delete("1")); assert.equal(store.lastCommit, "not_committed");
  assert.deepEqual(store.get("1"), chat); assert.equal(fs.readFileSync(file, "utf8"), old);
  const leftovers = fs.readdirSync(dir).filter(name => name !== "state.json");
  assert.equal(leftovers.length, stage === "replacement" ? 1 : 0);
  if (leftovers.length) assert.equal(fs.readFileSync(join(dir, leftovers[0]!), "utf8"), "replacement");
});

test("directory fsync failure after rename is visible but uncertain; set, provider and delete keep caller semantics", t => {
  const { file, dir } = fixture(t), store = new StateStore(file), sync = fs.fsyncSync, logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error("private diagnostic");
    sync(fd);
  });
  store.set("2", chat); assert.equal(store.lastCommit, "uncertain");
  assert.deepEqual(store.entries(), new StateStore(file).entries());
  store.setActiveProvider("gemini_api"); assert.equal(store.activeProvider(), "gemini_api");
  assert.equal(new StateStore(file).activeProvider(), store.activeProvider());
  assert.equal(store.delete("1"), true); assert.equal(store.lastCommit, "uncertain");
  assert.deepEqual(store.entries(), [["2", chat]]); assert.deepEqual(store.entries(), new StateStore(file).entries());
  assert.deepEqual(logs.map(line => JSON.parse(line).event), Array(3).fill("state_commit_uncertain"));
  assert.doesNotMatch(logs.join(""), /private diagnostic|state\.json/);
  fault.mock.restore(); store.set("3", chat); assert.equal(store.lastCommit, "committed");
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]); assert.deepEqual(new StateStore(file).entries(), store.entries());
});

test("credential-bearing identifiers are refused rather than replaced", t => {
  const { file } = fixture(t), store = new StateStore(file), secret = "fake-state-test-identifier";
  registerSecret(secret);
  assert.throws(() => store.set("1", { ...chat, activeSessionId: secret }), /sensitive_state_rejected/);
  assert.equal(store.lastCommit, "not_committed"); assert.deepEqual(store.get("1"), chat);
  assert.equal(fs.readFileSync(file, "utf8"), old);
});
