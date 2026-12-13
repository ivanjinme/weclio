import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { reviewFixture, ok, err } from "./review-helpers.js";

test("aborted generation and concurrent run cannot consume messages or clear pending state", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const pending = Promise.withResolvers<void>(), controller = new AbortController();
  const s = f.service(async () => { await pending.promise; return { proposals: [] }; });
  const run = s.run({ signal: controller.signal });
  err(await f.service().run(), "busy"); err(s.rejectAll(), "busy");
  controller.abort(); pending.resolve(); err(await run, "cancelled");
  assert.equal(ok(await f.service().run()).consumed, 1);
});

for (const kind of ["link", "invalid", "duplicate"]) test("refuse unsafe state without overwriting: " + kind, async t => {
  const f = reviewFixture(t), path = resolve(f.state, "review-state.json"), other = path + ".other";
  f.archive([f.row("a")]);
  if (kind === "link") { writeFileSync(other, "private"); symlinkSync(other, path); }
  else if (kind === "duplicate") {
    const p = ok(await f.service().run()).proposals![0]!;
    writeFileSync(path, JSON.stringify({ version: 1, pending: [p, p] }));
  } else writeFileSync(path, "{");
  const bytes = readFileSync(path);
  err(await f.service().run(), "state_invalid"); err(f.service().list(), "state_invalid");
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(existsSync(resolve(f.state, "review.lock")), false);
});

test("old private state imports the last event and live proposals once without replay or mutating the old file", async t => {
  const f = reviewFixture(t), path = resolve(f.state, "review-state.json"), old = resolve(f.state, "review-proposals.json");
  f.archive([f.row("a")]);
  writeFileSync(path, JSON.stringify({ version: 1, files: {}, context: [f.row("a")] }));
  const pending = { ...f.candidate(["a"]), proposalId: "a".repeat(64), baseMemoryHash: "missing",
    expiresAt: "2099-01-01T00:00:00Z", status: "pending" };
  const bytes = JSON.stringify({ version: 1, proposals: [pending, { ...pending, status: "rejected" }] });
  writeFileSync(old, bytes);
  const review = f.service(async () => assert.fail("must not replay old events"));
  assert.equal(ok(await review.run()).noNew, true);
  assert.equal(ok(review.list()).proposals![0]!.proposalId, "aaaaaaaa");
  ok(review.approve("aaaaaaaa"));
  assert.equal(readFileSync(old, "utf8"), bytes);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, pending: [], lastReviewedTs: f.row("a").ts });
});
