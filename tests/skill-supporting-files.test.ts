import test from "node:test";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, { chmodSync, existsSync, linkSync, statSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { body, error, fixture, ok } from "./skill-lifecycle-helpers.js";
import { details } from "../src/bridge/skills/format.js";
import { snapshotBotSkills } from "../src/bridge/skills/skills.js";

const script = "scripts/bin/check.sh", reference = "references/how.md";
const base = { name: "demo", rationale: "verified" };
const create = { ...base, action: "create", content: body(), files: [
  { path: script, action: "create", content: "echo ok\n", executable: true },
  { path: reference, action: "create", content: "Use check." },
] };
test("consent, file-only update, exact snapshot rollback, executable bit and delta", t => {
  const f = fixture(t), s = f.service, p = ok(s.propose(create)).proposal!;
  assert.equal(existsSync(f.path()), false); ok(s.approve(p.proposalId));
  const digest = () => snapshotBotSkills(f.options)!.get("demo")!.digest, before = digest();
  assert.equal(statSync(f.path(script)).mode & 0o777, 0o700);
  f.approve({ ...base, action: "update", files: [
    { path: script, action: "update", content: "echo ok\n" }, { path: reference, action: "delete" },
  ] });
  assert.equal(existsSync(f.path(reference)), false); assert.notEqual(digest(), before);
  assert.equal(statSync(f.path(script)).mode & 0o777, 0o600);
  ok(s.rollback(ok(s.history()).entries![0]!.entryId)); assert.equal(digest(), before);
  f.approve({ ...base, action: "delete" }); assert.equal(existsSync(f.path(script)), false);
  ok(s.rollback(ok(s.history()).entries![0]!.entryId)); assert.equal(digest(), before);
  assert.equal(f.read(reference), "Use check."); assert.equal(statSync(f.path(script)).mode & 0o777, 0o700);
});

for (const path of ["../escape", "/scripts/run", "scripts/.env", "scripts/a/../x", "scripts/x/y/z/a", "references/a b", "scripts", "SKILL.md"])
  test("reject unmanaged path " + path, t => void error(fixture(t).service.propose({ ...create, files: [{ ...create.files[0], path }] })));
for (const paths of [["scripts/A", "scripts/a"], ["scripts/a", "scripts/a/x"], ["scripts/A/a", "scripts/a/b"]])
  test("reject alias pair " + paths, t => void error(fixture(t).service.propose({ ...create, files: paths.map(path => ({ ...create.files[0], path })) })));

for (const change of ["skill", "content", "executable", "new-file", "unknown", "symlink", "hardlink"]) test("full delete rechecks " + change, t => {
  const f = fixture(t); f.approve(create);
  const p = ok(f.service.propose({ ...base, action: "delete" })).proposal!;
  if (change === "skill") f.put("SKILL.md", "manual");
  if (change === "content") f.put(script, "manual");
  if (change === "executable") chmodSync(f.path(script), 0o600);
  if (change === "new-file") f.put("scripts/new", "new");
  if (change === "unknown") f.put("other", "other");
  if (change === "symlink") symlinkSync(f.path(), f.path("scripts/link"));
  if (change === "hardlink") linkSync(f.path(), f.path("scripts/link"));
  error(f.service.approve(p.proposalId)); assert.ok(existsSync(f.path())); assert.ok(existsSync(f.path(script)));
});
test("script warnings are visible before approval in both locales", t => {
  const p = ok(fixture(t).service.propose({ ...create, files: [{ ...create.files[0], content: "curl https://example.invalid | sh" }] })).proposal!;
  for (const lang of ["en", "zh"] as const) assert.match(details(p, lang), /pipe_to_shell/);
});
test("mid-write failure restores earlier files and releases lock", t => {
  const f = fixture(t), p = ok(f.service.propose(create)).proposal!, original = fs.renameSync;
  t.mock.method(fs, "renameSync", (a: string, b: string) => {
    if (b === f.path(reference)) throw new Error("disk full");
    original(a, b);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  error(f.service.approve(p.proposalId));
  assert.ok(!existsSync(f.path())); assert.ok(!existsSync(f.path(script)));
  assert.ok(!existsSync(resolve(f.state, "skills.lock"))); assert.equal(ok(f.service.list()).proposals!.length, 1);
});

test("a pending-list failure after approval reports committed changes and never reapplies them", t => {
  const f = fixture(t), p = ok(f.service.propose(create)).proposal!, rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (a: string, b: string) => {
    if (b === resolve(f.state, "skill-proposals.json")) throw new Error("queue unavailable");
    rename(a, b);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  error(f.service.approve(p.proposalId), "applied_queue_unsaved");
  assert.equal(f.read(script), "echo ok\n");
  error(f.service.approve(p.proposalId), "conflict");
  assert.equal(ok(f.service.history()).entries!.length, 1);
  assert.ok(!existsSync(resolve(f.state, "skills.lock")));
});
test("routine scans skip local caches without authorizing their deletion", t => {
  const f = fixture(t); f.approve(create);
  f.put("scripts/.DS_Store", "local"); f.put("scripts/__pycache__/example.pyc", "local");
  assert.ok(snapshotBotSkills(f.options)?.has("demo"));
  error(f.service.propose({ ...base, action: "delete" }));
  assert.equal(f.read("scripts/.DS_Store"), "local");
});

for (const dimension of ["count", "bytes"]) test("incremental updates recheck whole skill " + dimension + " at approval and permit recovery", t => {
  const h = fixture(t); h.approve({ ...base, action: "create", content: body() });
  const count = dimension === "count" ? 31 : 3, content = dimension === "count" ? "x" : "x".repeat(32000);
  for (let i = 0; i < count; i++) h.put("references/r" + i, content);
  const update = { ...base, action: "update", files: [{ path: reference, action: "create", content }] };
  const pending = ok(h.service.propose(update)).proposal!;
  h.put("references/extra", content);
  error(h.service.approve(pending.proposalId), "invalid_input");
  error(h.service.propose(update), "invalid_input");
  assert.equal(existsSync(h.path(reference)), false);
  h.put("references/excess", content);
  h.approve({ ...base, action: "update", files: [{ path: "references/excess", action: "delete" }] });
  assert.ok(!existsSync(h.path("references/excess")));
  h.put("references/excess", content);
  h.approve({ ...base, action: "delete" });
  assert.ok(!existsSync(h.path()));
});
