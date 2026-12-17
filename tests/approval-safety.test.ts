import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { assessSensitiveShell, safePath, sensitiveShell } from "../src/backend/approval-safety.js";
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

test("custom state protection follows shell directories and substitutions without leaking local cwd changes", () => {
  const scope = { cwd: "/work", states: ["/work/private/runtime.db", "/work/local file.db"] };
  for (const [command, line] of [
    ["echo $(\ncat private/runtime.db)", 2], ["cd private\ncat runtime.db", 2],
    ["pushd private && echo $(cat runtime.db)", 1], ["env -C private cat runtime.db", 1],
    ["cd private; sh -c 'pwd\ncat runtime.db'", 2], ["env --chdir=private sh -c 'cat runtime.db'", 1],
    ["sh -c 'cd private; echo $(cat runtime.db)'", 1], ["git -C private add runtime.db", 1],
    ["cd private; cat < runtime.db", 1], ["echo x > private/runtime.db", 1],
    ["env -C private echo $(cat private/runtime.db)", 1], ["env -C private cat < private/runtime.db", 1],
    ["cd private\npython3 - <<'PY'\nprint('hello')\nopen('runtime.db')\nPY", 4],
    ["cat <<'END'\nprivate/runtime.db\nEND", 2], ["node -e 'let x = 1;\nread(\"private/runtime.db\")'", 2],
    ["python -c 'open(\"local file.db\")'", 1], ["node - <<'JS'\nread('private/runtime.db')\nJS", 2],
  ] as const) {
    const result = assessSensitiveShell(command, scope);
    assert.ok(result.sensitive, command);
    assert.equal(result.risk.category, "protected_state", command);
    assert.equal(result.risk.line, line, command);
  }
  for (const command of ["env -C private ls; cat runtime.db", "git -C private log; cat runtime.db",
    "echo $(cd private; pwd); cat runtime.db", "env -C private echo $(cat runtime.db)",
    "env -C private cat < runtime.db", "python3 - <<'PY'\nopen('projects.json')\nPY"])
    assert.equal(sensitiveShell(command, scope), false, command);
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
