import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { autoReview, ReviewService, type AutoReviewOptions, type RunPrompt } from "../src/core-runtime.js";
import { ok, reviewFixture } from "./review-helpers.js";
import { autoReview as scheduleReview } from "../src/bridge/review/review.js";
import { loadConfig } from "../src/config.js";
import { BOT_AUTO_REVIEW_THRESHOLDS } from "../src/app.js";
import { temp } from "./fixture-helpers.js";

const interval = 900000;
const empty = '{"proposals":[]}';
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = reviewFixture(t), path = resolve(f.state, "review-state.json");
  const clock = { now: Date.parse("2026-01-08T00:00:00Z") };
  const schedule = (run: RunPrompt, options?: AutoReviewOptions, reviewAutoMaxRunsPerDay = 1) => {
    const service = new ReviewService({ ...f.options, excludeHistoryKinds: ["partial", "async"] }, run, () => new Date(clock.now));
    const scheduler = autoReview({ reviewAutoEnabled: true, historyArchiveEnabled: true, reviewAutoIntervalMinutes: 15,
      reviewAutoMaxRunsPerDay }, service, async () => assert.fail("unexpected delivery"), () => false, options);
    scheduler.start();
    return { ...scheduler, service };
  };
  const tick = async (ms = interval) => { t.mock.timers.tick(ms); await new Promise(r => setImmediate(r)); };
  return { ...f, path, read: () => JSON.parse(readFileSync(path, "utf8")), clock, schedule, tick };
}

test("bot thresholds require ten events and four user messages without jitter; SDK defaults remain ungated", async t => {
  const f = fixture(t), ts = new Date(f.clock.now).toISOString();
  let calls = 0;
  const run = async () => { calls++; return empty; };
  const bot = f.schedule(run, BOT_AUTO_REVIEW_THRESHOLDS);
  const rows = Array.from({ length: 10 }, (_, i) => f.row("m" + i, { ts, role: i < 4 ? "user" : "assistant" }));
  f.archive(rows.slice(0, 9)); await f.tick();
  f.archive([...rows.slice(1), f.row("extra", { ts, role: "assistant" })]); await f.tick();
  assert.equal(calls, 0); assert.equal(existsSync(f.path), false);
  f.archive(rows); await f.tick(interval - 1); assert.equal(calls, 0);
  await f.tick(1); assert.equal(calls, 1); assert.equal(f.read().lastReviewedTs, ts);
  await bot.stop();

  f.clock.now += 86400000;
  f.archive([f.row("single", { ts: new Date(f.clock.now).toISOString() })], undefined, true);
  const sdk = f.schedule(run);
  await f.tick(); assert.equal(calls, 2);
  await sdk.stop();
});

test("bot waits three days for a low-volume user message, not an older assistant reply", async t => {
  const f = fixture(t);
  const ts = new Date(f.clock.now - 3 * 86400000 + 1).toISOString();
  f.archive([f.row("old", { role: "assistant" }), f.row("user", { ts })]);
  const bot = f.schedule(async () => empty, BOT_AUTO_REVIEW_THRESHOLDS);
  await f.tick(); assert.equal(existsSync(f.path), false);
  f.clock.now++; await f.tick();
  assert.equal(f.read().lastReviewedTs, ts);
  await bot.stop();
});

test("thresholds count eligible events and user messages, manual runs remain ungated", async t => {
  const f = fixture(t), seen: string[][] = [];
  const scheduler = f.schedule(async prompt => {
    seen.push(JSON.parse(prompt.split("\n").at(-1)!).newEvents.map((e: { anchor: string }) => e.anchor));
    return empty;
  }, { minEvents: 3, minUserMessages: 2 });
  f.archive([f.row("user"), f.row("noise", { kind: "partial" }), f.row("noise2", { kind: "async" })]);
  await f.tick();
  f.archive([f.row("bot1", { role: "assistant" }), f.row("bot2", { role: "assistant" })], undefined, true);
  await f.tick(); assert.equal(existsSync(f.path), false);
  f.archive([f.row("user2")], undefined, true); await f.tick();
  assert.deepEqual(seen, [["user", "bot1", "bot2", "user2"]]);
  f.archive([f.row("manual", { ts: "2026-01-02T00:00:00Z" })], undefined, true);
  assert.equal(ok(await scheduler.service.run()).consumed, 1);
  await scheduler.stop();
});

test("maximum wait needs an old eligible user message; positive jitter cannot shorten the interval", async t => {
  const f = fixture(t); let calls = 0;
  t.mock.method(Math, "random", () => 0.5);
  const scheduler = f.schedule(async () => { calls++; return empty; },
    { minEvents: 20, minUserMessages: 8, maxWaitDays: 7, jitterRatio: 0.2 });
  f.archive([f.row("bot", { role: "assistant" }), f.row("recent", { ts: "2026-01-07T00:00:00Z" })]);
  await f.tick(990000); assert.equal(calls, 0);
  f.archive([f.row("old")], undefined, true);
  await f.tick(989999); assert.equal(calls, 0);
  await f.tick(1); assert.equal(calls, 1);
  await scheduler.stop();
});

test("attempts reserve UTC quota before dispatch; restart and midnight cannot bypass the minimum interval", async t => {
  const f = fixture(t); let calls = 0;
  f.clock.now = Date.parse("2026-01-01T23:50:00Z");
  const restart = async () => {
    const scheduler = f.schedule(async () => {
      const saved = f.read().auto;
      assert.equal(saved.count, 1); assert.equal(saved.lastAttemptAt, new Date(f.clock.now).toISOString());
      calls++;
      return empty;
    });
    await f.tick(); await scheduler.stop();
  };
  f.archive([f.row("a")]); await restart(); assert.equal(calls, 1);
  f.archive([f.row("b", { ts: "2026-01-01T23:51:00Z" })], undefined, true);
  await restart(); assert.equal(calls, 1);
  f.clock.now += 10 * 60000; await restart(); assert.equal(calls, 1);
  f.clock.now += 5 * 60000; await restart(); assert.equal(calls, 2);
  f.archive([f.row("c", { ts: "2026-01-02T00:06:00Z" })], undefined, true);
  f.clock.now += 2 * interval; await restart(); assert.equal(calls, 2);
});

test("transient backoff survives restarts and success clears the failure record", async t => {
  const f = fixture(t); let calls = 0;
  f.archive([f.row("a")]);
  const attempt = async () => {
    const scheduler = f.schedule(async () => {
      if (++calls <= 2) throw new Error("offline");
      return empty;
    }, {}, 4);
    await f.tick(); await scheduler.stop(); f.clock.now += interval;
  };
  await attempt(); await attempt(); await attempt();
  assert.equal(calls, 2); assert.equal(f.read().failure.attempts, 2);
  await attempt(); assert.equal(calls, 3); assert.equal(f.read().failure, undefined);
});

test("default automatic failure quarantine leaves new events for a fresh window", async t => {
  const f = fixture(t); let calls = 0;
  f.archive([f.row("bad")]);
  const scheduler = f.schedule(async () => ++calls <= 3 ? "broken" : empty, {}, 4);
  await f.tick();
  f.archive([f.row("later", { ts: "2026-01-02T00:00:00Z" })], undefined, true);
  for (let i = 0; i < 2; i++) { f.clock.now += interval; await f.tick(); }
  assert.equal(f.read().quarantined.through, f.row("bad").ts);
  f.clock.now += interval; await f.tick();
  assert.equal(f.read().lastReviewedTs, "2026-01-02T00:00:00.000Z");
  await scheduler.stop();
});

test("abortActive preempts only the active review and leaves the next tick live", async t => {
  const f = fixture(t); let calls = 0, aborted = false;
  const scheduler = f.schedule(async (_, signal) => {
    calls++;
    if (calls === 1) await new Promise<void>(resolve => signal.addEventListener("abort", () => {
      aborted = true; resolve();
    }, { once: true }));
    return empty;
  }, {}, 2);
  f.archive([f.row("a")]); await f.tick();
  scheduler.abortActive(); await new Promise(r => setImmediate(r)); assert.equal(aborted, true);
  const first = f.read();
  assert.equal(first.auto.count, 1); assert.equal(first.lastReviewedTs, undefined); assert.equal(first.failure, undefined);
  f.clock.now += interval; await f.tick();
  assert.equal(calls, 2); assert.equal(f.read().lastReviewedTs, f.row("a").ts);
  await scheduler.stop(); await f.tick(); assert.equal(calls, 2);
});

test("REVIEW_AUTO configuration defaults, strict booleans and inclusive integer bounds", t => {
  const home = temp(t), env = { TELEGRAM_BOT_TOKEN: "42:offline-test-only", TELEGRAM_ALLOWED_USER_IDS: "1" };
  const load = (extra: Record<string, string> = {}) => loadConfig({ ...env, ...extra }, home, { readOnly: true });
  const defaults = load(); assert.equal(defaults.reviewAutoEnabled, false);
  assert.equal(defaults.reviewAutoIntervalMinutes, 360); assert.equal(defaults.reviewAutoMaxRunsPerDay, 4);
  for (const value of ["true", "false"]) assert.equal(load({ REVIEW_AUTO_ENABLED: value }).reviewAutoEnabled, value === "true");
  for (const value of ["", "yes", "1", "TRUE", " true "]) assert.throws(() => load({ REVIEW_AUTO_ENABLED: value }));
  for (const [key, field, min, max] of [
    ["REVIEW_AUTO_INTERVAL_MINUTES", "reviewAutoIntervalMinutes", 15, 10080],
    ["REVIEW_AUTO_MAX_RUNS_PER_DAY", "reviewAutoMaxRunsPerDay", 1, 24],
  ] as const) {
    for (const value of [min, max]) assert.equal(load({ [key]: String(value) })[field], value);
    for (const value of ["", String(min - 1), String(max + 1), "-1", "1.5", "NaN", "Infinity", "1e2", " 15 ", "0x10", "9".repeat(400)])
      assert.throws(() => load({ [key]: value }), key + "=" + value);
  }
  assert.equal(load({ REVIEW_AUTO_ENABLED: "true", HISTORY_ARCHIVE_ENABLED: "false" }).historyArchiveEnabled, false);
});

test("automatic review observes both switches, interval, busy guard, quota and stop", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let runs = 0, busy = true;
  const make = (enabled: boolean, history: boolean) => scheduleReview({ reviewAutoEnabled: enabled, historyArchiveEnabled: history,
    reviewAutoIntervalMinutes: 15, reviewAutoMaxRunsPerDay: 1 }, {
    run: async () => { runs++; return { kind: "ok", consumed: 1, proposals: [] }; },
  }, async () => assert.fail("no delivery"), () => busy);
  const disabled = make(false, true), noHistory = make(true, false), active = make(true, true);
  disabled.start(); noHistory.start(); active.start(); active.start();
  t.mock.timers.tick(900000); assert.equal(runs, 0); busy = false;
  t.mock.timers.tick(899999); assert.equal(runs, 0);
  t.mock.timers.tick(1); await new Promise(r => setImmediate(r)); assert.equal(runs, 1);
  t.mock.timers.tick(900000); assert.equal(runs, 1); await active.stop();
  t.mock.timers.tick(900000); assert.equal(runs, 1);
});
