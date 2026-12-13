import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { reviewFixture, ok, err } from "./review-helpers.js";

test("Review can edit plain Markdown headings but cannot create an unknown topic", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const dir = resolve(f.brain, "memory"); fs.mkdirSync(dir);
  const path = resolve(dir, "work.md"), original = "# Work\n- Notes\n";
  fs.writeFileSync(path, original); fs.writeFileSync(resolve(dir, "secret.md"), "# Other\n- Other example\n");
  const patch = (oldText: string) => f.service(async ({ prompt }) => {
    assert.ok(prompt.includes("Other example"));
    return { proposals: [{ ...f.candidate(["a"]), topic: oldText === "missing" ? "missing" : "work", operation: { op: "patch", oldText, text: "changed" } }] };
  });
  err(await patch("missing").run(), "invalid_target");
  const s = patch("# Work"), p = ok(await s.run()).proposals![0]!;
  ok(s.approve(p.proposalId));
  assert.equal(fs.readFileSync(path, "utf8"), original.replace("# Work", "changed"));
});

test("topic memory index appears only when memory/ has valid topics (strict 0 extra bytes when absent)", t => {
  const f = reviewFixture(t);
  const withoutTopics = buildSessionInstructions(f.options).text;
  const emptyDirBaselineBytes = Buffer.byteLength(withoutTopics, "utf8");
  assert.doesNotMatch(withoutTopics, /Topic Memory Index/);

  // Creating an empty memory/ directory also adds strictly 0 bytes.
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  assert.equal(Buffer.byteLength(buildSessionInstructions(f.options).text, "utf8"), emptyDirBaselineBytes);
  assert.equal(buildSessionInstructions(f.options).text, withoutTopics);

  fs.writeFileSync(resolve(memDir, "wanda.md"), "# Wanda project\n- Context\n");
  const withTopics = buildSessionInstructions(f.options).text;
  assert.match(withTopics, /Topic Memory Index/);
  assert.match(withTopics, /memory\/wanda.md — Wanda project/);
});
