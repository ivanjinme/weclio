import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CronScheduler } from "../src/bridge/cron/scheduler.js";
import { t as text, type Locale } from "../src/i18n.js";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
function cronCard(h: ReturnType<typeof mockTelegram>) {
  const buttons = (sends(h).at(-1)?.payload.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard?.flat() ?? [];
  return { id: h.lastId(), buttons, token: buttons.find(b => b.callback_data.startsWith("ca:"))?.callback_data ?? "" };
}
const answer = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "answerCallbackQuery").at(-1)?.payload.text;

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
  assert.equal(h.launches(), 0);
});
