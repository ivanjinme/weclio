import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Context } from "grammy";
import { isServiceMessage, isTopicServiceMessage } from "../src/telegram/topics.js";
import { t as text } from "../src/i18n.js";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./fixture-helpers.js";

const topics = ["forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden"];
const services = [...topics, "message_auto_delete_timer_changed", "pinned_message", "chat_background_set", "write_access_allowed",
  "connected_website", "boost_added", "gift", "gift_upgrade_sent", "unique_gift", "paid_message_price_changed",
  "paid_messages_waived", "direct_message_price_changed", "managed_bot_created", "users_shared", "chat_shared",
  "passport_data", "web_app_data", "successful_payment", "refunded_payment", "proximity_alert_triggered",
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited", "giveaway_created",
  "giveaway", "giveaway_winners", "giveaway_completed", "new_chat_members", "left_chat_member", "new_chat_title",
  "new_chat_photo", "delete_chat_photo", "group_chat_created", "supergroup_chat_created", "channel_chat_created",
  "migrate_to_chat_id", "migrate_from_chat_id", "chat_owner_left", "chat_owner_changed", "poll_option_added",
  "poll_option_deleted", "suggested_post_paid", "suggested_post_refunded", "ton_wallet_transfer", "invoice",
  "checklist_tasks_done", "checklist_tasks_added", "community_chat_added", "community_chat_removed", "community_chat_joined", "suggested_post_info", "suggested_post_approved",
  "suggested_post_approval_failed", "suggested_post_declined"];
const content = ["text", "photo", "document", "caption", "voice", "audio", "video", "video_note", "sticker", "animation",
  "location", "venue", "contact", "poll", "dice", "story", "paid_media", "game", "rich_message", "live_photo", "widget", "checklist"];
const message = (value: Record<string, unknown>) => value as unknown as Context["message"];

test("service detection requires a defined marker, not routing metadata or property existence", () => {
  assert.equal(isServiceMessage(undefined), false); assert.equal(isTopicServiceMessage(undefined), false);
  assert.equal(isServiceMessage(message({})), false);
  assert.equal(isServiceMessage(message({ message_id: 1, date: 0, chat: { id: 1, type: "private" },
    from: { id: 1 }, is_topic_message: true, message_thread_id: 10 })), false);
  for (const field of services) {
    assert.equal(isServiceMessage(message({ [field]: {} })), true, field);
    assert.equal(isServiceMessage(message({ [field]: undefined })), false, field + " undefined");
    // Values are tested for presence, not truthiness (e.g. a timer reset or empty title).
    for (const value of [false, 0, "", null]) assert.equal(isServiceMessage(message({ [field]: value })), true, field);
  }
  for (const field of topics) {
    assert.equal(isTopicServiceMessage(message({ [field]: {} })), true);
    assert.equal(isTopicServiceMessage(message({ [field]: undefined })), false);
  }
});
test("every user content field takes priority over both ordinary and topic service fields", () => {
  for (const field of content) for (const value of ["hello", "", [], {}, false, 0, null]) {
    assert.equal(isServiceMessage(message({ [field]: value, message_auto_delete_timer_changed: {}, forum_topic_created: {} })), false, field);
  }
  assert.equal(isServiceMessage(message({ text: undefined, message_auto_delete_timer_changed: {} })), true);
});

for (const threadId of [undefined, 10]) test("all service variants are silent before state, history or ACP: " + (threadId ?? "main"), async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  for (const field of services) await h.media({ [field]: {} }, 1, "private", threadId);
  assert.deepEqual(h.calls, []); assert.deepEqual(h.sent, []); assert.deepEqual(h.store.entries(), []);
  assert.equal(h.launches(), 0); assert.equal(h.manager["runtimes"].size, 0);
  assert.equal(existsSync(h.stateFile), false); assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
for (const threadId of [undefined, 10]) test("unsupported user media still receives the fallback, even with service markers: " + (threadId ?? "main"), async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  for (const field of ["sticker", "voice", "video", "location", "contact"]) {
    for (const service of [{}, { message_auto_delete_timer_changed: {} }, { forum_topic_created: {} }]) {
      const before = h.calls.length;
      await h.media({ [field]: {}, ...service }, 1, "private", threadId);
      const calls = h.calls.slice(before);
      assert.equal(calls.length, 1, field); assert.equal(calls[0]!.method, "sendMessage");
      assert.equal(calls[0]!.payload.text, text("zh", "unsupportedMessage"));
      assert.equal(calls[0]!.payload.message_thread_id, threadId);
    }
  }
  assert.equal(h.launches(), 0); assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
for (const threadId of [undefined, 10]) test("mixed service/user text is delivered and archived normally: " + (threadId ?? "main"), async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  const chatKey = threadId === undefined ? "1" : "1:" + threadId;
  for (const [index, service] of [{ message_auto_delete_timer_changed: {} }, { forum_topic_created: {} },
    { pinned_message: undefined, forum_topic_closed: undefined }].entries()) {
    await h.media({ text: "user content " + index, ...service }, 1, "private", threadId);
    await until(() => h.events.filter(e => e.kind === "turn-end").length === index + 1);
  }
  assert.equal(h.launches(), 1); assert.equal(existsSync(h.stateFile), true);
  const prompts = h.sent.filter(f => f.method === "session/prompt"); assert.equal(prompts.length, 3);
  const directory = resolve(h.cwd, "history");
  const users = readdirSync(directory).flatMap(file => readFileSync(resolve(directory, file), "utf8").trim().split("\n")
    .map(line => JSON.parse(line))).filter(row => row.role === "user");
  assert.deepEqual(users.map(row => row.text), ["user content 0", "user content 1", "user content 2"]);
  assert.ok(users.every(row => row.chatKey === chatKey));
  assert.ok(!h.calls.some(c => c.payload.text === text("zh", "unsupportedMessage")));
});
test("undefined service fields alone retain the ordinary unsupported-message fallback", async t => {
  const h = mockTelegram(t);
  await h.media({ message_auto_delete_timer_changed: undefined, forum_topic_created: undefined });
  assert.equal(h.calls.at(-1)?.payload.text, text("zh", "unsupportedMessage")); assert.equal(h.launches(), 0);
});
