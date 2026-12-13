import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { CronScheduler } from "../src/bridge/cron/scheduler.js";
import { until } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
function cronCard(h: ReturnType<typeof mockTelegram>) {
  const buttons = (sends(h).at(-1)?.payload.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard?.flat() ?? [];
  return { id: h.lastId(), buttons, token: buttons.find(b => b.callback_data.startsWith("ca:"))?.callback_data ?? "" };
}

for (const locale of ["en", "zh"] as const) test("bound one-shot confirmation and Bot model settings: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale });
  const put = (prompt: string) => writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1,
    jobs: [{ id: "daily", enabled: false, prompt, cron: "* * * * *", preflight: { command: "echo", args: ["--token", "private-value"] } }] }));
  put("Check");
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1,
    cronModel: "env", cronEffort: "low" }, h.manager, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());
  await h.message("/cron"); assert.match(last(h), /daily/);
  await h.message("/cron show daily", 1, "private", 10);
  assert.match(last(h), /"resolved": "\/.*\/echo"/);
  assert.doesNotMatch(last(h), /private-value|[a-f0-9]{64}/);
  const a = cronCard(h); assert.match(a.token, /^ca:[a-f0-9]{16}$/);
  put("changed"); await h.callback(a.token, a.id, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]?.approved, false);
  await h.message("/cron show daily", 1, "private", 10);
  const b = cronCard(h);
  await h.callback(b.token, b.id, 1, undefined, 22); await h.callback(b.token, b.id + 1, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]?.enabled, false);
  await h.callback(b.token, b.id, 1, undefined, 10); assert.equal(scheduler.listJobs().jobs[0]?.approved, true);
  await h.message("/cron off daily"); await h.callback(b.token, b.id, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]?.enabled, false);
  await h.message("/cron on daily"); assert.equal(scheduler.listJobs().jobs[0]?.approved, true);
  await h.message("/cron model"); assert.match(last(h), /env.*low/);
  await h.message("/cron model hydrogen high"); assert.deepEqual(scheduler.model(), { model: "hydrogen", effort: "high" });
  await h.message("/cron model default"); assert.deepEqual(scheduler.model(), { model: "env", effort: "low" });
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
    { id: "daily", prompt: "private-value", cron: "* * * * *", backend: "private-value", contextFrom: "private-value" }] }));
  await h.message("/cron");
  assert.match(last(h), /daily.*backend.*contextFrom/); assert.doesNotMatch(last(h), /private-value/);
  assert.equal(h.launches(), 0);
});

test("preflight approval, pending card and dequeued run all bind the resolved PATH target", async t => {
  const h = mockTelegram(t), old = process.env.PATH;
  const first = resolve(h.cwd, "first"), bin = resolve(h.cwd, "bin");
  mkdirSync(first); mkdirSync(bin);
  process.env.PATH = [first, bin, old].join(delimiter);
  t.after(() => { if (old === undefined) delete process.env.PATH; else process.env.PATH = old; });
  const install = (dir: string) => writeFileSync(resolve(dir, "report-check"), "#!/bin/sh\necho ran > marker\n", { mode: 0o700 });
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
    { id: "daily", cron: "* * * * *", preflight: { command: "report-check", noAgent: true } },
  ] }));
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 },
    h.manager, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());
  const job = () => scheduler.listJobs().jobs[0]!;
  await h.message("/cron show daily"); assert.equal(cronCard(h).token, "");
  await h.message("/cron on daily"); assert.equal(job().approved, false);
  install(bin);
  await h.message("/cron show daily"); assert.match(last(h), /\/bin\/report-check/);
  const stale = cronCard(h); assert.ok(stale.token);
  assert.ok(scheduler.setEnabled("daily", true));
  unlinkSync(resolve(bin, "report-check")); assert.equal(job().approved, false);
  install(bin); assert.equal(job().approved, true); // replacement at same path
  scheduler.tick(); assert.ok(job().running);
  install(first); // after tick, before the queued execution microtask
  assert.equal(job().approved, false);
  await until(() => !job().running);
  await h.callback(stale.token, stale.id);
  assert.equal(job().approved, false); assert.equal(job().lastRunAt, undefined);
  scheduler.tick(); assert.equal(job().running, false);
  assert.equal(existsSync(resolve(h.cwd, "marker")), false);
  await h.message("/cron show daily"); assert.match(last(h), /\/first\/report-check/);
  const fresh = cronCard(h); await h.callback(fresh.token, fresh.id); assert.ok(job().approved);
  scheduler.tick(); await until(() => !job().running); assert.ok(existsSync(resolve(h.cwd, "marker")));
});
