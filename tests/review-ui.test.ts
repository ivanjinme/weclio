import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
import { t as text } from "../src/i18n.js";
import { reviewFixture, ok } from "./review-helpers.js";

const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
const keyboardRows = (h: ReturnType<typeof mockTelegram>) =>
  ((sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []);
const viewButton = (h: ReturnType<typeof mockTelegram>) => keyboardRows(h).flat().find(b => b.callback_data.startsWith("rv:s:"))!;

for (const locale of ["en", "zh"] as const) test("review list, details and single-use approval: " + locale, async t => {
  const f = reviewFixture(t); f.archive([f.row("event")]);
  const review = f.service(), h = mockTelegram(t, { review }, "normal", { locale, languageCode: locale });
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  const p = ok(review.list()).proposals![0]!;
  assert.ok(last(h).includes(p.proposalId));
  await h.message("/review");
  const view = viewButton(h).callback_data, listId = h.lastId();
  await h.callback(view, listId, 1);
  assert.ok(last(h).includes("plain text"));
  const approve = keyboardRows(h)[0]![0]!.callback_data, messageId = h.lastId(), path = resolve(f.brain, "MEMORY.md");
  await h.callback(approve, listId, 1);
  await h.callback(approve, messageId, 2);
  assert.equal(existsSync(path), false);
  await h.callback(approve, messageId, 1);
  assert.equal(last(h), text(locale, "reviewApproved"));
  await h.callback(approve, messageId, 1);
  assert.equal(readFileSync(path, "utf8"), "The user prefers plain text.\n");
  assert.equal(h.launches(), 0);
});

test("reject-all applies only to the displayed IDs; later proposals survive", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const review = f.service(); ok(await review.run());
  const h = mockTelegram(t, { review });
  await h.message("/review list"); const message = h.lastId();
  const reject = keyboardRows(h).at(-1)![0]!.callback_data;
  f.archive([f.row("b", { ts: "2026-01-02T00:00:00Z" })], "2026-01", true);
  const next = ok(await review.run()).proposals!;
  await h.callback(reject, message, 1);
  assert.deepEqual(ok(review.list()).proposals, next);
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
});
