import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { body, fixture } from "./skill-lifecycle-helpers.js";
import { mockTelegram } from "./telegram-helpers.js";
import { t as text } from "../src/i18n.js";

for (const locale of ["en", "zh"] as const) test("history binds list/detail decisions to topic and message: " + locale, async t => {
  const f = fixture(t), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, hasTopicsEnabled: true });
  f.approve({ name: "demo", action: "create", rationale: "verified", content: body() });
  const last = () => h.calls.findLast(c => c.method === "sendMessage")!.payload;
  const button = () => (last().reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
  await h.message("/skills history", 1, "private", 10);
  const show = button(), list = h.lastId(); assert.match(show, /^sh:s:/);
  await h.callback(show.replace(":s:", ":r:"), list, 1, undefined, 10); assert.ok(existsSync(f.path()));
  await h.callback(show, list, 1, undefined, 10); const undo = button(), message = h.lastId(); assert.match(undo, /^sh:r:/);
  await h.callback(undo, message, 1, undefined, 20); await h.callback(undo, message + 1, 1, undefined, 10);
  assert.ok(existsSync(f.path()));
  await h.callback(undo, message, 1, undefined, 10); await h.callback(undo, message, 1, undefined, 10);
  assert.equal(last().text, text(locale, "skillRollbackDone")); assert.ok(!existsSync(f.path())); assert.equal(h.launches(), 0);
});
