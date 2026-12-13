import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fixture, body, epoch, ok, error, sha } from "./skill-lifecycle-helpers.js";

test("inline history retains the 50 newest snapshots and supports undo of undo", t => {
  const f = fixture(t), file = resolve(f.state, "skill-history.json");
  for (let i = 0; i < 51; i++) f.approve({ action: i ? "update" : "create", name: "demo", rationale: "verified", content: body("demo", String(i)) });
  const entries = ok(f.service.history()).entries!;
  assert.equal(entries.length, 50); assert.equal(entries.at(-1)!.kind, "update");
  assert.equal(entries[0]!.before.files["SKILL.md"]!.content, body("demo", "49"));
  assert.equal(statSync(file).mode & 0o777, 0o600); assert.equal("blobs" in JSON.parse(readFileSync(file, "utf8")), false);
  const undo = ok(f.service.rollback(entries[0]!.entryId)).entry!;
  assert.equal(f.read(), body("demo", "49")); error(f.service.rollback(entries[0]!.entryId), "conflict");
  ok(f.service.rollback(undo.entryId)); assert.equal(f.read(), body("demo", "50"));
  f.put("SKILL.md", "manual"); error(f.service.rollback(entries[0]!.entryId), "conflict"); assert.equal(f.read(), "manual");
});

test("old blob history remains readable; rollback imports inline history, not the blob table", t => {
  const f = fixture(t), old = resolve(f.state, "skill-ledger.json"), original = body().replaceAll("\n", "\r\n");
  const raw = JSON.stringify({ version: 1, blobs: { [sha(original)]: original, [sha("echo ok")]: "echo ok" },
    entries: [{ name: "demo", kind: "delete", rationale: "obsolete", recordedAt: epoch.toISOString(), entryId: "a".repeat(64),
      beforeHash: sha(original), afterHash: "missing", files: [{ path: "scripts/run", beforeHash: sha("echo ok"), afterHash: "missing", beforeExecutable: true }] }] });
  writeFileSync(old, raw);
  assert.equal(ok(f.service.history()).entries![0]!.entryId, "aaaaaaaa");
  assert.equal(existsSync(resolve(f.state, "skill-history.json")), false);
  ok(f.service.rollback("aaaaaaaa")); assert.equal(f.read(), original);
  assert.equal(statSync(f.path("scripts/run")).mode & 0o777, 0o700);
  assert.equal(readFileSync(old, "utf8"), raw);
  assert.equal(ok(f.service.history()).entries!.length, 2);
});
