import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { safePath, sensitiveShell } from "../src/backend/approval-safety.js";
import { temp } from "./fixture-helpers.js";

test("approval targets are resolved from the tool cwd without normalizing away links or protected paths", t => {
  const root = temp(t), cwd = resolve(root, "work"), outside = resolve(root, "other"), dir = resolve(cwd, "dir");
  mkdirSync(dir, { recursive: true }); mkdirSync(outside);
  const file = resolve(dir, "file"), state = resolve(outside, "runtime.db");
  for (const path of [file, state, resolve(outside, ".env")]) writeFileSync(path, "ok");
  const states = [state, resolve("relative")];
  const check = (path: string, kind: "read" | "write" | "cwd" = "write") => safePath(path, cwd, kind, states);
  linkSync(file, resolve(cwd, "hard"));
  for (const [name, target] of Object.entries({ alias: dir, good: file, outside, dangling: "missing", loop: "loop",
    credential: resolve(outside, ".env"), protected: state })) symlinkSync(target, resolve(cwd, name));
  for (const path of ["relative", "dir/../note", "hard", "good", "alias/new/note", "dir/file"]) assert.ok(check(path), path);
  for (const path of ["dir", "alias", "alias/../note", "outside/../note", "outside/note", "dangling", "dangling/child",
    "loop/note", "dir/file/child", "dir/file/../note", "credential", "protected"]) assert.ok(!check(path), path);
  assert.ok(check("alias", "cwd")); assert.ok(!check("missing", "cwd")); assert.ok(!check("outside", "cwd"));
  assert.ok(check("outside", "read")); assert.ok(check("../other/ordinary", "read"));
  for (const path of ["credential", "protected", "dangling", "dangling/x", "outside/runtime.db-wal"]) assert.ok(!check(path, "read"), path);
  assert.ok(sensitiveShell(`bash -lc 'cat ${state}'`, { cwd, states }));
  if (process.getuid?.() !== 0) {
    chmodSync(dir, 0);
    try { assert.ok(!check("dir/hidden")); } finally { chmodSync(dir, 0o700); }
  }
});

test("a symlinked cwd resolves .. against its physical parent before checking targets", t => {
  const root = temp(t), parent = resolve(root, "actual"), cwd = resolve(parent, "work"), alias = resolve(root, "alias");
  mkdirSync(cwd, { recursive: true });
  symlinkSync(cwd, alias);
  const state = resolve(parent, "runtime.db");
  writeFileSync(state, "state");
  symlinkSync(resolve(parent, ".env"), resolve(parent, "public"));
  writeFileSync(resolve(parent, ".env"), "private");
  assert.equal(safePath("../runtime.db", alias, "read", [state]), false);
  assert.equal(safePath("../public", alias, "read", []), false);
  assert.equal(safePath("../ordinary", alias, "read", []), true);
  assert.equal(safePath("../work/note", alias, "write", []), true);
  assert.equal(safePath("../alias/note", alias, "write", []), false);
});

test("existing write targets must be ordinary files, not FIFOs or sockets", async t => {
  const cwd = temp(t);
  execFileSync("mkfifo", ["pipe"], { cwd });
  assert.equal(safePath("pipe", cwd, "write", []), false);
  const server = createServer();
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(resolve(cwd, "sock"), ok));
  try { assert.equal(safePath("sock", cwd, "write", []), false); }
  finally { server.close(); }
});
