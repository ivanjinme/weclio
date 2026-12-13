import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { reviewFixture, ok, err } from "./review-helpers.js";

test("only existing unlocked topics are supplied, body edits cannot change metadata", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const dir = resolve(f.brain, "memory"); fs.mkdirSync(dir);
  const path = resolve(dir, "work.md"), original = "---\nsummary: Work\n---\n# Work\n";
  fs.writeFileSync(path, original); fs.writeFileSync(resolve(dir, "secret.md"), "---\nlocked: true\n---\nlocked example\n");
  const patch = (oldText: string) => f.service(async ({ prompt }) => {
    assert.ok(!prompt.includes("locked example"));
    return { proposals: [{ ...f.candidate(["a"]), topic: "work", operation: { op: "patch", oldText, text: "changed" } }] };
  });
  err(await patch("summary: Work").run(), "invalid_response");
  const s = patch("# Work"), p = ok(await s.run()).proposals![0]!;
  ok(s.approve(p.proposalId));
  assert.equal(fs.readFileSync(path, "utf8"), original.replace("# Work", "changed"));
});

test("proactive topic memory nudge appears only when memory/ has valid topics (strict 0 extra bytes when absent)", t => {
  const f = reviewFixture(t);
  const withoutTopics = buildSessionInstructions(f.options).text;
  const emptyDirBaselineBytes = Buffer.byteLength(withoutTopics, "utf8");
  assert.doesNotMatch(withoutTopics, /brief closing line offering to update that memory\/<topic>\.md/);

  // Creating an empty memory/ directory also adds strictly 0 bytes.
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  assert.equal(Buffer.byteLength(buildSessionInstructions(f.options).text, "utf8"), emptyDirBaselineBytes);
  assert.equal(buildSessionInstructions(f.options).text, withoutTopics);

  fs.writeFileSync(resolve(memDir, "wanda.md"), "---\nsummary: Wanda project\n---\n- Context\n");
  const withTopics = buildSessionInstructions(f.options).text;
  assert.match(withTopics, /brief closing line offering to update that memory\/<topic>\.md/);
  assert.match(withTopics, /stay silent on routine turns; never write without confirmation; skip \[locked\] topics/);
});
