import test from "node:test";
import assert from "node:assert/strict";
import { autoReview } from "../src/bridge/review/review.js";
import { loadConfig } from "../src/config.js";
import { temp } from "./helpers.js";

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
  const make = (enabled: boolean, history: boolean) => autoReview({ reviewAutoEnabled: enabled, historyArchiveEnabled: history,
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
