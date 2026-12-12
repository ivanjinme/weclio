import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createAttentionSource } from "../src/bridge/attention.js";
import { readReviewSnapshot } from "../src/bridge/review/review.js";
import { SkillProposalService, readSkillProposalSnapshot } from "../src/bridge/skills/proposals.js";
import { readSchedulesSnapshot } from "../src/bridge/cron/schedules-store.js";
import { readCronStateSnapshot } from "../src/bridge/cron/state.js";
import { CronDeliveryStore, readCronDeliverySnapshot, createPendingDelivery } from "../src/bridge/cron/delivery.js";
import { readCronSnapshot, jobDigest } from "../src/bridge/cron/scheduler.js";
import { ok, reviewFixture } from "./review-helpers.js";

function disk(dir: string): unknown {
  const { mode, mtimeNs } = statSync(dir, { bigint: true });
  return { mode, mtimeNs, children: readdirSync(dir).sort().map(name => {
    const path = resolve(dir, name);
    return [name, statSync(path).isDirectory() ? disk(path) : [diskStat(path), readFileSync(path)]];
  }) };
}
function diskStat(path: string) {
  const { mode, mtimeNs, ino, ctimeNs } = statSync(path, { bigint: true });
  return { mode, mtimeNs, ino, ctimeNs };
}

test("cross-bot snapshots leave delivering, orphan state, expired proposals and non-private modes untouched", async t => {
  const f = reviewFixture(t), options = { ...f.options, allowedIds: new Set([1, 2]) };
  const time = Date.parse("2026-02-01T00:00:00Z"), now = () => new Date(time);
  f.archive([f.row("one")]);
  assert.equal(ok(await f.service(f.model, { now }).run()).proposals!.length, 1);
  assert.equal(new SkillProposalService(options, { now }).propose({
    name: "demo", action: "create", rationale: "private rationale",
    content: "---\nname: demo\ndescription: Reusable workflow\n---\nprivate content\n",
  }).kind, "ok");
  const jobs = [1, 2].map(chatId => ({ chatId, id: "private" + chatId, everyMinutes: 5, prompt: "private prompt" }));
  writeFileSync(resolve(f.brain, "schedules.json"), JSON.stringify({ version: 1, jobs }));
  const schedules = readSchedulesSnapshot(options);
  assert.equal(schedules.kind, "ok");
  const [first, second] = schedules.config.jobs;
  const record = createPendingDelivery(first!, { status: "ok", text: "private delivery", durationMs: 1, cwd: f.brain },
    "a".repeat(16), "manual", time);
  const delivery = { ...record, deliveryStatus: "delivering" };
  writeFileSync(resolve(f.state, "cron-deliveries.json"), JSON.stringify({ version: 1, deliveries: {
    private1: delivery, private2: { ...delivery, jobId: second!.id, deliveryStatus: "failed" },
  } }));
  writeFileSync(resolve(f.state, "cron-state.json"), JSON.stringify({ version: 1, jobs: {
    orphan: {}, private1: { incident: { executionDigest: jobDigest(first!), signature: "private", firstSeenAt: now(),
      lastSeenAt: now(), count: 1, acked: false } },
  } }));
  chmodSync(f.state, 0o755);
  for (const name of readdirSync(f.state)) chmodSync(resolve(f.state, name), 0o644);
  const before = disk(f.root);
  const later = time + 8 * 86400000;
  assert.equal(readReviewSnapshot(options, later).proposals[0]?.status, "expired");
  assert.equal(readSkillProposalSnapshot(options, later).proposals[0]?.status, "expired");
  assert.equal(readCronDeliverySnapshot(options.stateFile).private1?.deliveryStatus, "delivering");
  assert.deepEqual(readCronStateSnapshot(options.stateFile).jobs.orphan, {});
  const cron = readCronSnapshot(options, time);
  assert.equal(cron.kind, "ok");
  assert.equal(cron.jobs[0]?.deliveryStatus, "delivering");
  const live = { pendingInteractions: () => [
    { chatKey: "1:9", kind: "approval" as const, token: "private token" },
    { chatKey: "2", kind: "question" as const, question: "private question" },
    { chatKey: "1:bad", kind: "question" as const },
  ] };
  const source = createAttentionSource(options, live, () => time);
  const one = source.snapshot(1);
  assert.ok(Object.isFrozen(source) && Object.isFrozen(one) && one.every(Object.isFrozen));
  assert.deepEqual(one.map(i => i.kind), ["approval", "review", "skill", "cron-approval", "cron-incident"]);
  assert.deepEqual(source.snapshot(2).map(i => i.kind), ["question", "review", "skill", "cron-approval"]);
  assert.deepEqual(createAttentionSource(options, undefined, () => later).snapshot(2), [{ origin: "persistent", kind: "cron-approval" }]);
  assert.doesNotMatch(JSON.stringify(one), /private|token|prompt|proposalId|digest/);
  assert.deepEqual(disk(f.root), before);
  assert.equal(new CronDeliveryStore(options.stateFile, () => time).get("private1")?.deliveryStatus, "uncertain");
  assert.equal(readCronDeliverySnapshot(options.stateFile).private1?.deliveryStatus, "uncertain");
  assert.ok(source.snapshot(1).some(item => item.kind === "cron-delivery"));
  assert.ok(!source.snapshot(2).some(item => item.kind === "cron-delivery"));
});

test("denied viewers do not touch sources; missing state stays missing", t => {
  const f = reviewFixture(t), options = { ...f.options, stateFile: resolve(f.state, "missing/state.json"), allowedIds: new Set([1]) };
  let calls = 0;
  const source = createAttentionSource(options, { pendingInteractions() { calls++; return []; } });
  assert.deepEqual(source.snapshot(2), []);
  assert.equal(calls, 0);
  assert.deepEqual(source.snapshot(1), []);
  assert.equal(calls, 1);
  assert.equal(existsSync(resolve(f.state, "missing")), false);
});
