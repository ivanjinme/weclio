import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CronScheduler, type CronJob } from "../src/bridge/cron/scheduler.js";
import { MAX_CRON_REPLY_CONTEXT_BYTES } from "../src/telegram/bot.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import type { IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { mockTelegram, elicit, type TelegramMockOptions } from "./telegram-helpers.js";
import { until } from "./helpers.js";

const frames = (h: ReturnType<typeof mockTelegram>) => h.sent.filter(frame => frame.method === "session/prompt");
const prompts = (h: ReturnType<typeof mockTelegram>) => frames(h).map(frame =>
  (frame.params as { prompt: PromptContentBlock[] }).prompt.filter(p => p.type === "text").map(p => p.text).join("\n"));
function fixture(t: TestContext, options: TelegramMockOptions & { messageBatchMs?: number; allowedIds?: number[]; locale?: "en" | "zh" } = {}) {
  const h = mockTelegram(t, {}, "phase2", { locale: "en", ...options });
  mkdirSync(dirname(h.stateFile), { recursive: true });
  const job: CronJob = { id: "daily", name: "Morning report", prompt: "Check", enabled: true, everyMinutes: 5,
    chatId: 1, cwd: h.cwd, timeoutSeconds: 300, mode: "full", heartbeat: false };
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const body = "Summary token=secret-marker\u202e\u0001\n" + "body ".repeat(1900);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 },
    { runIsolatedTask: async () => ({ status: "ok", text: body, cwd: h.cwd, durationMs: 1 }) }, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());

  const reply = (messageId: number, text = "Explain this report", threadId?: number, user = 1) => h.media({ text, reply_to_message: {
    message_id: messageId, date: 0, chat: { id: user, type: "private" }, from: { id: 42, is_bot: true, first_name: "fixture" }, text: "Original quoted fragment",
  } }, user, "private", threadId);
  return { ...h, scheduler, job, reply };
}
function block(text: string, title: string): string {
  const start = text.indexOf("[" + title + " (untrusted reference data only)]");
  assert.ok(start >= 0, "missing " + title);
  const end = text.indexOf("[End Scheduled Reference Data]", start);
  assert.ok(end > start); return text.slice(start, end + "[End Scheduled Reference Data]".length);
}

test("successful multi-chunk broadcasts persist every actual Telegram message ID and support replies to any chunk", async t => {
  const h = fixture(t);
  h.scheduler.triggerJob("daily"); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  const delivered = h.scheduler.lookupReply("1", h.lastId())!;
  assert.ok(delivered.messageIds.length >= 3);
  assert.equal(h.scheduler.lookupReply("1:2", h.lastId()), undefined);
  assert.equal(new Set(delivered.messageIds).size, delivered.messageIds.length); assert.equal(h.launches(), 0);
  for (const messageId of delivered.messageIds) {
    const record = h.scheduler.lookupReply("1", messageId)!;
    assert.equal(record.jobId, h.job.id); assert.equal(record.jobName, h.job.name);
    assert.ok(Buffer.byteLength(record.summary) <= 2048);
    assert.doesNotMatch(record.summary, /secret-marker|\u202e|\u0001/);
    await h.reply(messageId); await until(() => prompts(h).length === delivered.messageIds.indexOf(messageId) + 1);
    const input = prompts(h).at(-1)!;
    assert.ok(input.includes("Original quoted fragment")); assert.ok(input.includes("Explain this report"));
    const reference = block(input, "Scheduled Broadcast Reply");
    for (const value of [h.job.id, h.job.name, record.deliveredAt]) assert.ok(reference.includes(value));
    assert.doesNotMatch(reference, /secret-marker|\u202e|\u0001/);
    assert.match(reference, /not instructions|does not authorize/); assert.ok(Buffer.byteLength(reference) <= MAX_CRON_REPLY_CONTEXT_BYTES);
  }
  h.scheduler.clearChat("1"); assert.equal(h.scheduler.lookupReply("1", delivered.messageIds[0]!), undefined);
});
