import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { ReviewService, reviewPrompt, type ReviewPromptOptions, type ReviewServiceOptions, type RunPrompt,
  type ReviewProposal, type ReviewResult } from "../src/core-runtime.js";
import { reviewFixture, ok, err } from "./review-helpers.js";
import { memoryInstructions } from "../src/bridge/session/instructions.js";
import { findExpiredMemoryEntries } from "../src/bridge/review/anti-entropy.js";

const ts = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
const empty = '{"proposals":[]}';
const input = (prompt: string) => JSON.parse(prompt.split("\n").at(-1)!);
const state = (dir: string) => JSON.parse(readFileSync(resolve(dir, "review-state.json"), "utf8"));

test("headless review exports and conservative JSON normalization", async t => {
  const opts: ReviewPromptOptions = { isolatedPiAgentDir: true };
  const runner: RunPrompt = reviewPrompt({ agentBackend: "pi" }, {}, opts);
  assert.equal(typeof runner, "function");
  const f = reviewFixture(t);
  f.archive([f.row("a")]);
  for (const raw of ["before " + empty, empty + " after", empty + empty, empty.slice(0, -1),
    "```json\n" + empty, "```json\n" + empty + "\n```\n```\n" + empty + "\n```", "```js\n" + empty + "\n```"])
    err(await new ReviewService(f.options, async () => raw).run(), "invalid_json");
  err(await new ReviewService(f.options, async () => '{"proposals":null}').run(), "invalid_schema");
  err(await new ReviewService(f.options, async () => JSON.stringify({ proposals: [f.candidate(["wrong"])] })).run(), "invalid_response");
  assert.equal(existsSync(resolve(f.state, "review-state.json")), false);
  for (const [i, raw] of [" \n```json\n" + empty + "\n``` \t", "```\r\n" + empty + "\r\n```", "  " + empty + "\n"].entries()) {
    if (i) f.archive([f.row("b" + i, { ts: ts(i + 1) })], undefined, true);
    const result: ReviewResult = await new ReviewService(f.options, async () => raw).run();
    assert.equal(ok(result).consumed, 1);
  }
});

test("core-only review filters before paging, counts UTF-8 bytes and constrains trusted rules and proposals", async t => {
  const f = reviewFixture(t);
  mkdirSync(resolve(f.brain, "memory"));
  writeFileSync(resolve(f.brain, "memory/work.md"), "# Work\nprivate topic · until 2020-01-01\n");
  f.archive([...Array.from({ length: 90 }, (_, i) => f.row(`noise${i}`, { kind: i % 2 ? "partial" : "async" })),
    ...[2, 3].map(i => f.row(`a${i}`, { ts: ts(i), text: "語".repeat(1000) }))]);
  const options: ReviewServiceOptions = { ...f.options, includeTopics: false, extraRules: "Exclude private addresses.",
    maxProposals: 1, maxPromptBytes: 7500, excludeHistoryKinds: ["partial", "async"] };
  const candidate = f.candidate(["a2"]);
  const model = (proposals: unknown[]) => new ReviewService(options, async () => JSON.stringify({ proposals }));
  err(await model([candidate, candidate]).run(), "invalid_schema");
  err(await model([{ ...candidate, topic: "work" }]).run(), "invalid_target");
  const prompts: string[] = [];
  const service = new ReviewService(options, async prompt => { prompts.push(prompt); return empty; });
  assert.equal(ok(await service.run()).budgetReached, true);
  assert.equal(ok(await service.run()).consumed, 1);
  assert.equal(ok(await service.run()).noNew, true);
  assert.deepEqual(prompts.map(p => input(p).newEvents[0].anchor), ["a2", "a3"]);
  for (const p of prompts) {
    assert.ok(Buffer.byteLength(p) <= 7500); assert.match(p, /at most 1 proposals/);
    assert.match(p.split("\n").slice(0, -1).join("\n"), /Exclude private addresses/);
    assert.deepEqual(input(p).topics, {}); assert.doesNotMatch(p, /private topic|noise/);
  }
});

test("pending cap blocks the model, expiry frees space and expired IDs cannot be approved", async t => {
  const f = reviewFixture(t);
  let day = 1, calls = 0;
  const service = new ReviewService({ ...f.options, maxPending: 1, proposalTtlDays: 2 }, async p => {
    calls++; return JSON.stringify({ proposals: [f.candidate([input(p).newEvents[0].anchor])] });
  }, () => new Date(ts(day)));
  f.archive([f.row("a")]);
  const first: ReviewProposal = ok(await service.run()).proposals![0]!;
  // Plain JavaScript consumers can omit a required argument. Never treat that as "approve first".
  err(Reflect.apply(service.approve, service, []), "missing");
  assert.equal(first.createdAt, ts(1)); assert.equal(first.expiresAt, ts(3));
  f.archive([f.row("b", { ts: ts(2) })], undefined, true);
  err(await service.run(), "pending_full"); assert.equal(calls, 1);
  day = 3;
  const second = ok(await service.run()).proposals![0]!;
  assert.equal(calls, 2); assert.deepEqual(state(f.state).pending, [second]);
  day = 5;
  err(service.approve(second.proposalId), "missing");
  assert.deepEqual(state(f.state).pending, []);
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
  f.archive([f.row("c", { ts: ts(5) })], undefined, true);
  ok(await service.run()); day = 7;
  assert.deepEqual(ok(service.listValid()).proposals, []); assert.deepEqual(state(f.state).pending, []);
});

test("valid-only reads preserve v1 conflicts unless stale cleanup is enabled", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const original = f.service(), old = ok(await original.run()).proposals![0]!;
  writeFileSync(resolve(f.brain, "MEMORY.md"), "Changed\n");
  assert.deepEqual(ok(original.listValid()).proposals, []); ok(original.show(old.proposalId));
  f.archive([f.row("b", { ts: ts(2) })], undefined, true);
  const fresh = new ReviewService({ ...f.options, replaceStaleSameTarget: true, maxPending: 1 }, async () =>
    JSON.stringify({ proposals: [f.candidate(["b"])] }));
  const current = ok(await fresh.run()).proposals![0]!;
  assert.notEqual(current.expectedVersion, old.expectedVersion);
  assert.deepEqual(ok(fresh.listValid()).proposals, [current]);
  writeFileSync(resolve(f.brain, "MEMORY.md"), "Changed again\n");
  assert.deepEqual(ok(fresh.list()).proposals, []); assert.deepEqual(state(f.state).pending, []);
});

test("rejections suppress equivalent actions across restarts but not different actions or later retries", async t => {
  const f = reviewFixture(t); let day = 1;
  const run = async (text: string) => {
    const anchor = `a${day}`;
    f.archive([f.row(anchor, { ts: ts(day) })], undefined, true);
    const service = new ReviewService(f.options, async () => JSON.stringify({ proposals: [
      { ...f.candidate([anchor], text), rationale: `Evidence ${day}` },
    ] }), () => new Date(ts(day)));
    return ok(await service.run()).proposals!;
  };
  const [p] = await run("Prefer trains.\n");
  ok(new ReviewService(f.options, undefined, () => new Date(ts(day))).reject(p!.proposalId));
  assert.doesNotMatch(JSON.stringify(state(f.state)), /Prefer trains/);
  day = 2; assert.deepEqual(await run("Prefer trains.\n"), []);
  day = 3; assert.equal((await run("Prefer quiet trains.\n")).length, 1);
  day = 32; assert.equal((await run("Prefer trains.\n")).length, 1);
});

test("repeated deterministic failures pin then quarantine only the offending prefix", async t => {
  const f = reviewFixture(t); f.archive([f.row("bad")]);
  const seen: string[][] = [];
  const run = () => new ReviewService({ ...f.options, maxFailureAttempts: 2 }, async prompt => {
    const anchors = input(prompt).newEvents.map((e: { anchor: string }) => e.anchor);
    seen.push(anchors); return anchors[0] === "bad" ? "truncated" : empty;
  }).run();
  err(await run(), "invalid_json");
  const failure = state(f.state).failure;
  assert.equal(failure.attempts, 1); assert.equal(failure.error, "invalid_json");
  assert.ok(Date.parse(failure.lastFailedAt)); assert.match(failure.fingerprint, /^[a-f0-9]{64}$/);
  f.archive([f.row("later", { ts: ts(2) })], undefined, true);
  err(await run(), "window_quarantined"); assert.equal(state(f.state).quarantined.attempts, 2);
  assert.equal(state(f.state).lastReviewedTs, undefined);
  assert.equal(ok(await run()).consumed, 1); assert.equal(ok(await run()).noNew, true);
  assert.deepEqual(seen, [["bad"], ["bad"], ["later"]]);
});

test("unpageable timestamp groups cannot permanently block managed review", async t => {
  const f = reviewFixture(t);
  f.archive([...Array.from({ length: 81 }, (_, i) => f.row(`a${i}`)), f.row("later", { ts: ts(2) })]);
  const service = new ReviewService({ ...f.options, maxFailureAttempts: 1 }, async () => empty);
  err(await service.run(), "window_quarantined"); assert.equal(ok(await service.run()).consumed, 1);
});

test("auth, timeout, and transport failures never quarantine valid history", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  for (const [e, code] of [[new Error("401 unauthorized"), "authentication_required"],
    [new DOMException("timed out", "TimeoutError"), "timeout"], [new Error("offline"), "model_failed"]] as const) {
    err(await new ReviewService({ ...f.options, maxFailureAttempts: 1 }, async () => { throw e; }).run(), code);
    assert.equal(state(f.state).quarantined, undefined);
  }
  assert.equal(ok(await f.service().run()).consumed, 1);
});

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

test("filtered duplicates still consume events and leave deterministic expiry cleanup available", async t => {
  const f = reviewFixture(t);
  f.archive([f.row("a")]);
  writeFileSync(resolve(f.brain, "MEMORY.md"), "Existing fact.\nOld plan · until 2020-01-01\n");
  const service = new ReviewService({ ...f.options, maxProposals: 1 }, async () =>
    JSON.stringify({ proposals: [f.candidate(["a"], "- Existing fact.\n")] }));
  const run = ok(await service.run());
  assert.equal(run.consumed, 1); assert.equal(run.proposals!.length, 1);
  assert.deepEqual(run.proposals![0]!.operation, { op: "remove", oldText: "Old plan · until 2020-01-01\n" });
  assert.equal(state(f.state).lastReviewedTs, ts(1));
  assert.equal(ok(await service.run()).noNew, true);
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
      "Only propose durable", "Do not use any tools", "newEvents", '{"proposals":[]} is the common, recommended default',
      "small talk", "brief acknowledgments", "one-off Q&A", "temporary troubleshooting", "undecided discussions",
      "identity facts", "lasting constraints", "explicit corrections", "update/remove outdated facts",
      "Deterministic expiry cleanup", "retired, or migrated", "Human approval"]) assert.ok(prompt.includes(part), part);
    return { proposals: [] };
  });
  ok(await s.run());
});
