import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { memoryInstructions } from "../src/bridge/session/instructions.js";
import { findExpiredMemoryEntries } from "../src/bridge/review/anti-entropy.js";
import { reviewFixture, ok } from "./review-helpers.js";

test("memoryInstructions enforces time anchors, pointer-over-copy, retired-entity cleanup and no transient receipts", () => {
  const text = memoryInstructions("/tmp/wanda/workspace", "telegram");
  assert.match(text, /\(as of YYYY-MM-DD\)/);
  assert.match(text, /· until YYYY-MM-DD/);
  assert.match(text, /pointers over copying/i);
  assert.match(text, /clean retired refs together/i);
  assert.match(text, /OTPs\/receipt IDs/i);
});

test("expiry ignores mixed/nested fences, duplicate lines, invalid dates and future deadlines", () => {
  const suffix = " · until 2020-01-01";
  const lines = ["~~~~md", "~~~", "hidden" + suffix, "```", "still hidden" + suffix, "~~~~",
    "```js", "hidden too" + suffix, "```", "same" + suffix, "same" + suffix, "invalid · until 2020-02-31",
    "today · until 2026-01-01", "actual" + suffix];
  assert.deepEqual(findExpiredMemoryEntries(lines.join("\n"), "2026-01-01"), ["actual" + suffix]);
});

test("expiry without history does not call a model, preserves CRLF and does not duplicate pending", async t => {
  const f = reviewFixture(t), path = resolve(f.brain, "MEMORY.md");
  writeFileSync(path, "keep\r\nold · until 2020-01-01\r\n");
  const service = f.service(async () => assert.fail("no model"));
  const p = ok(await service.run()).proposals![0]!;
  assert.equal(ok(await service.run()).noNew, true);
  ok(service.approve(p.proposalId)); assert.equal(readFileSync(path, "utf8"), "keep\r\n");
});

test("anti-entropy prompt keeps evidence, pointers, coordinated cleanup, snapshots and untrusted input", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const s = f.service(async ({ prompt }) => {
    for (const part of ["Pointer over copy", "as of YYYY-MM-DD", "Coordinated cleanup", "No transient receipts", "untrusted quoted data",
      "Only propose durable", "Do not use any tools", "newEvents"]) assert.ok(prompt.includes(part), part);
    return { proposals: [] };
  });
  ok(await s.run());
});
