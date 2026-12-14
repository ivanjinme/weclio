import test, { type TestContext } from "node:test";
import { t as text } from "../src/i18n.js";
import { registerSecret } from "../src/core/secrets.js";
import { CronState } from "../src/bridge/cron/state.js";
import { piSetup } from "./pi-helpers.js";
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
    jobs: [{ id: "daily", mode: locale === "en" ? "full" : "auto", enabled: false, prompt, cron: "* * * * *", preflight: { command: "echo", args: ["--token", "private-value"] } }] }));
  put("Check");
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1,
    cronModel: "env", cronEffort: "low" }, h.manager, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());
  await h.message("/cron"); assert.match(last(h), /daily/);
  await h.message("/cron show daily", 1, "private", 10);
  assert.match(last(h), /\/.*\/echo/);
  assert.equal(cronCard(h).buttons[0]!.text, locale === "zh" ? "启用并确认" : "Enable and confirm");
  assert.doesNotMatch(last(h), /private-value|[a-f0-9]{64}/);
  assert.match(last(h), /full access|全部权限/);
  const a = cronCard(h); assert.match(a.token, /^ca:[a-f0-9]{16}$/);
  put("changed"); await h.callback(a.token, a.id, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]?.approved, false);
  await h.message("/cron show daily", 1, "private", 10);
  const b = cronCard(h);
  await h.callback(b.token, b.id, 1, undefined, 22); await h.callback(b.token, b.id + 1, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]?.enabled, false);
  await h.callback(b.token, b.id, 1, undefined, 10); assert.equal(scheduler.listJobs().jobs[0]?.approved, true);
  assert.match(String(h.calls.findLast(c => c.method === "answerCallbackQuery")?.payload.text), /Full access|全部权限/);
  await h.message("/cron off daily"); await h.callback(b.token, b.id, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]?.enabled, false);
  await h.message("/cron on daily"); assert.equal(scheduler.listJobs().jobs[0]?.approved, true);
  assert.equal(last(h), text(locale, "cronFullApproved", { id: "daily" }));
  await h.message("/cron model hydrogen high"); assert.deepEqual(scheduler.model(), { model: "hydrogen", effort: "high" });
  await h.message("/cron model default"); assert.deepEqual(scheduler.model(), { model: "env", effort: "low" }); assert.match(last(h), /env.*low/);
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
  assert.match(last(h), /⚠️/); assert.match(last(h), /noAgent: true/); assert.doesNotMatch(last(h), /提示词|Prompt/);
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

type Harness = ReturnType<typeof mockTelegram>;
function cron(t: TestContext, h: Harness, defaults = {}) {
  const scheduler = new CronScheduler({ ...h.config, cronEnabled: false, allowedIds: new Set([1]), cronMaxConcurrency: 1, ...defaults },
    h.manager, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler);
  t.after(() => scheduler.stop());
  return scheduler;
}
const toast = (h: Harness) => h.calls.findLast(c => c.method === "answerCallbackQuery")?.payload.text;
function latest(h: Harness) {
  const payload = h.calls.findLast(c => c.method === "sendMessage" || c.method === "editMessageText")!.payload;
  const rows = (payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? [];
  const token = (label: string) => rows.flat().find(b => b.text === label)!.callback_data;
  return { text: String(payload.text), rows, labels: rows.flat().map(b => b.text), token, id: Number(payload.message_id ?? h.lastId()) };
}

test("agy /cron model probes a default-mode session without changing mode or prompting", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" });
  cron(t, h);
  await h.message("/cron model");
  assert.deepEqual(latest(h).labels, ["✓ Neon", "Carbon", "Orchestrator"]);
  assert.ok(h.sent.some(f => f.method === "session/new"));
  assert.ok(h.sent.some(f => f.method === "session/close"));
  assert.ok(!h.sent.some(f => f.method === "session/prompt" || f.method === "session/set_config_option"));
  assert.equal(h.manager.snapshot("1").loaded, false);
});

test("Cron picker edits in place, invalidates siblings, navigates back and saves per-model effort", async t => {
  const h = mockTelegram(t, {}, "phase2", { locale: "en" }), s = cron(t, h);
  await h.message("/cron model", 1, "private", 10);
  const first = latest(h), click = (token: string) => h.callback(token, first.id, 1, undefined, 10);
  assert.deepEqual(first.labels, ["✓ Neon", "Carbon", "Orchestrator"]);
  assert.equal(h.manager.snapshot("1:10").loaded, false);
  const carbon = first.token("Carbon");
  await h.callback(carbon, first.id + 1, 1, undefined, 10);
  await h.callback(carbon, first.id, 1, undefined, 11);
  assert.equal(latest(h).text, first.text);
  await click(carbon); assert.equal(toast(h), text("en", "processing"));
  const efforts = latest(h);
  assert.deepEqual(efforts.labels, ["low", "medium", "high", "Keep default effort", "← Back"]);
  assert.deepEqual(efforts.rows.map(row => row.length), [2, 1, 1, 1]);
  assert.equal(efforts.id, first.id);
  await click(first.token("Orchestrator")); assert.equal(s.modelSettings().overridden, false);
  await click(efforts.token("← Back")); assert.equal(toast(h), text("en", "processing"));
  assert.deepEqual(latest(h).labels, first.labels);
  await click(efforts.token("low")); assert.equal(s.modelSettings().overridden, false);
  await click(latest(h).token("Carbon")); await click(latest(h).token("medium"));
  assert.equal(toast(h), text("en", "setting"));
  assert.deepEqual(s.model(), { model: "carbon", effort: "medium" });
  assert.deepEqual(latest(h).rows, []); assert.match(latest(h).text, /Custom override/);
  assert.equal(sends(h).length, 1);
  await h.message("/cron model");
  assert.ok(latest(h).labels.includes("✓ Carbon"));
  const reset = latest(h).token("Restore main chat settings");
  await h.callback(reset, h.lastId()); assert.equal(toast(h), text("en", "setting"));
  assert.equal(s.modelSettings().overridden, false);
  assert.deepEqual(latest(h).rows, []);
  await h.message("/cron model"); await h.callback(latest(h).token("Orchestrator"), h.lastId());
  assert.deepEqual(s.model(), { model: "orchestrator" }); assert.deepEqual(latest(h).rows, []);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 0);
  assert.equal(h.sent.filter(f => f.method === "session/new").length, h.sent.filter(f => f.method === "session/close").length);
});

test("Cron keyword shortcuts, keep-default, configured reset, unavailable probe and direct IDs", async t => {
  const h = mockTelegram(t, {}, "phase2", { locale: "en" }), s = cron(t, h, { cronEffort: "low" });
  await h.message("/cron model ON"); assert.deepEqual(latest(h).labels, ["✓ Neon", "Carbon"]);
  await h.message("/cron model cArB"); assert.match(last(h), /Choose effort for carbon/);
  await h.callback(latest(h).token("Keep default effort"), h.lastId());
  assert.deepEqual(s.model(), { model: "carbon" });
  await h.message("/cron model ORCH"); assert.deepEqual(s.model(), { model: "orchestrator" });
  await h.message("/cron model oupus");
  assert.deepEqual(s.model(), { model: "orchestrator" });
  assert.ok(last(h).startsWith(text("en", "noMatch")));
  assert.deepEqual(latest(h).labels, ["Neon", "Carbon", "✓ Orchestrator", "Restore default settings"]);
  t.mock.method(h.client, "ensureConnected", async () => { throw new Error("offline"); });
  t.mock.method(h.manager, "activeProvider", () => "gemini_api");
  await h.message("/cron model"); assert.match(last(h), /orchestrator.*\n.*Custom override.*\n.*subscription/s);
  assert.match(last(h), /unavailable.*\/cron model/);
  await h.callback(latest(h).token("Restore default settings"), h.lastId());
  assert.equal(s.modelSettings().overridden, false); assert.match(latest(h).text, /\.env defaults/);
  await h.message("/cron model offline"); assert.deepEqual(s.model(), { model: "offline" });
  t.mock.method(h.manager, "listSubscriptionModelOptions", async () => ({ models: [], efforts: [], currentModel: "" }));
  await h.message("/cron model custom-id"); assert.deepEqual(s.model(), { model: "custom-id" });
});

test("Cron overview navigation and picker cap, name filtering and expiry", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" }); cron(t, h);
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: Array.from({ length: 21 }, (_, i) =>
    ({ id: "task" + i, prompt: "text", everyMinutes: 20 })) }));
  const models = Array.from({ length: 22 }, (_, i) => ({ value: "id" + i, name: "Nice " + i }));
  models[21]!.name = "Nice " + "🚀".repeat(80);
  t.mock.method(h.manager, "listSubscriptionModelOptions", async () => ({ models, efforts: [], currentModel: "id21" }));
  await h.message("/cron"); const list = latest(h);
  assert.deepEqual(list.rows.map(row => row.length), [...Array(10).fill(2), 1]);
  await h.callback(list.token("task0"), list.id); assert.match(last(h), /⏰ task0/);
  await h.callback(list.token("⚙️ Scheduled model"), list.id);
  assert.equal(toast(h), text("en", "processing"));
  const picker = latest(h); assert.equal(picker.labels.length, 20); assert.match(picker.text, /<keyword>/);
  assert.equal(picker.labels[0], "✓ Nice " + "🚀".repeat(57));
  assert.equal(picker.labels.at(-1), "Nice 18");
  assert.equal(models[0]!.value, "id0");
  const now = Date.now(); t.mock.method(Date, "now", () => now + 600001);
  await h.callback(picker.token("Nice 1"), picker.id); assert.equal(latest(h).text, picker.text);
  await h.message("/cron model Nice"); assert.equal(latest(h).labels.length, 20);
  assert.equal(h.launches(), 0);
});

test("Cron details preserve redaction, readable local times, multiline prompts, resolved path and last-message binding", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" }), s = cron(t, h);
  const put = (prompt: string) => writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
    { id: "daily", name: "<Daily>", threadId: 7, heartbeat: true, timezone: "Asia/Shanghai", at: "2025-12-31T23:45:00Z", prompt,
      preflight: { command: "echo", timeoutSeconds: 9, args: ["token", "password", "secret", "key", "auth", "cookie"]
        .flatMap(flag => ["--" + flag, "private-value"]).concat(["--cookie=private-value", "https://user:private-value@host"]) } },
  ] }));
  put("First line\n<second & third>");
  new CronState(h.stateFile).patch("daily", { lastStatus: "error", lastRunAt: "2025-12-31T19:30:00Z", consecutiveFailures: 2 });
  await h.message("/cron show daily"); const short = last(h);
  assert.match(short, /⏰ &lt;Daily&gt; \(daily\)/); assert.match(short, /heartbeat/);
  assert.match(short, /2026-01-01 07:45 · Asia\/Shanghai/); assert.match(short, /2026-01-01 03:30 \(error\) · 2 consecutive/);
  assert.match(short, /Topic #7 · 1/); assert.match(short, /Resolved executable: .*\/echo/);
  assert.match(short, /First line\n&lt;second &amp; third&gt;/); assert.doesNotMatch(short, /private-value|blockquote|T23:/);
  assert.ok((short.match(/\[redacted\]/g) ?? []).length >= 7);
  put("line <&>\n".repeat(1100));
  const start = sends(h).length;
  await h.message("/cron show daily");
  const chunks = sends(h).slice(start), card = cronCard(h);
  assert.ok(chunks.length >= 3);
  for (const c of chunks.slice(0, -1)) assert.equal(c.payload.reply_markup, undefined);
  assert.match(last(h), /<blockquote expandable>[\s\S]*<\/blockquote>/);
  await h.callback(card.token, chunks[0]!.resultId!); assert.equal(s.listJobs().jobs[0]!.approved, false);
  await h.callback(card.token, card.id); assert.equal(s.listJobs().jobs[0]!.approved, true);
  assert.equal(h.launches(), 0);
});

test("Cron HTML rejection retries plain text without exposing registered secrets or losing binding", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", api: (method, payload) => {
    if (method === "sendMessage" && payload.parse_mode === "HTML") throw { error_code: 400, description: "can't parse entities" };
  } });
  const s = cron(t, h);
  registerSecret("fixture-redaction-test");
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
    { id: "job", name: "daily fixture-redaction-test", everyMinutes: 60, prompt: "<test>\nfixture-redaction-test" },
  ] }));
  await h.message("/cron show job");
  assert.equal(sends(h).at(-1)!.payload.parse_mode, undefined);
  assert.match(last(h), /<test>\n\[credential hidden\]/);
  for (const message of sends(h)) assert.doesNotMatch(String(message.payload.text), /fixture-redaction-test/);
  await h.callback(cronCard(h).token, h.lastId()); assert.ok(s.listJobs().jobs[0]!.approved);
});

test("Cron quick run refuses changed jobs; run, cancel and disable are bound and one-shot", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" }), s = cron(t, h);
  const put = (prompt: string) => writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1,
    jobs: [{ id: "daily", prompt, everyMinutes: 10 }] }));
  put("test"); s.setEnabled("daily", true); await h.message("/cron show daily"); const stale = latest(h);
  put("other"); await h.callback(stale.token("▶ Run now"), stale.id); assert.match(last(h), /expired/);
  s.setEnabled("daily", true);
  t.mock.method(h.manager, "runIsolatedTask", ({ signal }: { signal: AbortSignal }) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ status: "cancelled", text: "", cwd: h.cwd, durationMs: 0 }));
  }));
  await h.message("/cron show daily"); const idle = latest(h);
  await h.callback(idle.token("▶ Run now"), idle.id); await h.callback(idle.token("⏸ Disable"), idle.id);
  assert.ok(s.listJobs().jobs[0]!.running); assert.ok(s.listJobs().jobs[0]!.enabled);
  await h.message("/cron show daily"); assert.deepEqual(latest(h).labels, ["⏹ Cancel"]);
  await h.callback(latest(h).token("⏹ Cancel"), h.lastId()); await until(() => !s.listJobs().jobs[0]!.running);
  await h.message("/cron show daily"); await h.callback(latest(h).token("⏸ Disable"), h.lastId());
  assert.equal(s.listJobs().jobs[0]!.enabled, false);
});

test("Pi never reinterprets a missing saved provider as a local model ID during Cron discovery or execution", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "missing-inherited" } });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: "openai/gpt-4o", updatedAt: new Date().toISOString() });
  const menu = await h.manager.listSubscriptionModelOptions("1");
  const outcomes = [];
  for (const cronModel of [undefined, "openrouter/other"]) {
    const { status, errorKind } = await h.manager.runIsolatedTask({ id: "daily", name: "daily", chatKey: "1", cronModel,
      mode: "plan", prompt: "inspect", source: "scheduled", cwd: h.cwd, timeoutSeconds: 10 });
    outcomes.push([status, errorKind]);
  }
  assert.deepEqual(outcomes, [["error", "provider_unavailable"], ["error", "provider_unavailable"]]);
  assert.equal(menu, undefined);
  assert.ok(!h.sent().some(r => r.type === "prompt" || r.type === "set_model"));
});

test("Pi rejects a successful model RPC when native state stays on another provider", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "ignore-model" } });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: "provider-b/two", updatedAt: new Date().toISOString() });
  const result = await h.manager.runIsolatedTask({ id: "daily", name: "daily", chatKey: "1", cronModel: "two",
    mode: "plan", prompt: "inspect", source: "scheduled", cwd: h.cwd, timeoutSeconds: 10 });
  assert.equal(result.errorKind, "provider_unavailable");
  assert.ok(h.sent().some(r => r.type === "set_model" && r.provider === "provider-b"));
  assert.ok(!h.sent().some(r => r.type === "prompt"));
});

function piCron(h: ReturnType<typeof piSetup>, cronModel?: string) {
  return h.manager.runIsolatedTask({ id: "daily", name: "daily", chatKey: "1", cronModel,
    mode: "plan", prompt: "inspect", source: "scheduled", cwd: h.cwd, timeoutSeconds: 10 });
}

test("Pi live discovery pins the exact slash provider for menus, probes and scheduled work", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "slash-models" } });
  await h.manager.setConfig("1", "model", "alpha/beta/family/4");
  const menu = await h.manager.listSubscriptionModelOptions("1");
  assert.equal(menu?.provider, "alpha/beta");
  assert.equal(menu?.models.length, 23);
  assert.equal(menu?.modelIds?.get("alpha/beta/family/0"), "family/0");
  assert.equal(await h.manager.listSubscriptionModelOptions("1", { model: "alpha/foreign" }), undefined);
  assert.ok(!h.sent().some(r => r.type === "prompt" || r.type === "set_model" && r.provider !== "alpha/beta"));
  assert.equal((await piCron(h)).status, "ok");
  assert.equal((await piCron(h, "family/5")).status, "ok");
  assert.equal(h.sent().filter(r => r.type === "prompt").length, 2);
});

for (const live of [true, false]) test("Pi rejects a rebound provider label with " + (live ? "live" : "cold") + " preferences", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "provider-rebound" } });
  const value = "alpha/beta/family/4", override = "alpha/beta/family/5";
  if (live) {
    await h.manager.setConfig("1", "model", value);
    assert.equal(h.store.get("1")?.preferredModel, value);
  } else h.store.set("1", { defaultCwd: h.cwd, preferredModel: value, updatedAt: new Date().toISOString() });
  const before = h.sent().length;
  const menu = await h.manager.listSubscriptionModelOptions("1");
  const probe = await h.manager.listSubscriptionModelOptions("1", { model: override });
  const outcomes = [await piCron(h), await piCron(h, override)];
  assert.deepEqual(outcomes.map(r => [r.status, r.errorKind]), [["error", "provider_unavailable"], ["error", "provider_unavailable"]]);
  assert.equal(menu?.provider, live ? "alpha" : undefined);
  if (!live) assert.equal(h.manager.snapshot("1").loaded, false);
  assert.equal(probe, undefined);
  assert.ok(!h.sent().slice(before).some(r => r.type === "set_model" || r.type === "prompt"));
});

test("Pi cold discovery accepts a single-segment provider with a slash-containing ID", async t => {
  const h = piSetup(t);
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: "provider-a/model/one", updatedAt: new Date().toISOString() });
  assert.equal((await h.manager.listSubscriptionModelOptions("1"))?.provider, "provider-a");
  assert.equal((await piCron(h)).status, "ok");
  assert.equal(h.manager.snapshot("1").loaded, false);
  assert.equal(h.sent().filter(r => r.type === "prompt").length, 1);
});

test("Pi native provider boundaries apply to cold and live Cron menus", async t => {
  const h = piSetup(t);
  const menu = () => h.manager.listSubscriptionModelOptions("1");
  assert.deepEqual((await menu())?.models.map(m => m.value), ["provider-a/model/one"]);
  assert.equal(h.launches.length, 1); assert.equal(h.manager.snapshot("1").loaded, false);
  assert.equal(await h.manager.listSubscriptionModelOptions("1", { model: "provider-b/two" }), undefined);
  assert.equal(h.sent().some(r => r.type === "set_model" || r.type === "prompt"), false);
  await h.manager.ensureSession("1"); const count = h.launches.length;
  assert.deepEqual((await menu())?.models.map(m => m.value), ["provider-a/model/one"]);
  assert.equal(h.launches.length, count);
});
