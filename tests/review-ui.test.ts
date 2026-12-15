import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
import { t as text } from "../src/i18n.js";
import { formatProposalDetails } from "../src/bridge/review/format.js";
import { reviewFixture, ok } from "./review-helpers.js";

type Harness = ReturnType<typeof mockTelegram>;
const sends = (h: Harness) => h.calls.filter(c => c.method === "sendMessage");
function card(h: Harness) {
  const { payload, method } = h.calls.findLast(c => c.method === "sendMessage" || c.method === "editMessageText")!;
  const buttons = (payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard.flat() ?? [];
  return { method, body: String(payload.text), id: Number(payload.message_id ?? h.lastId()), buttons,
    token: (op: string) => buttons.find(b => b.callback_data.startsWith("rv:" + op + ":"))!.callback_data };
}

for (const locale of ["en", "zh"] as const) test("manual progress, direct detail, auto delivery and bound approval: " + locale, async t => {
  const f = reviewFixture(t); f.archive([f.row("idem-private"), f.row("another-id")]);
  const review = f.service(), h = mockTelegram(t, { review }, "normal", { locale, languageCode: locale });
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  const result = ok(review.list()), p = result.proposals![0]!;
  assert.equal(sends(h).length, 1); assert.equal(sends(h)[0]!.payload.text, text(locale, "reviewAnalyzing", { count: 2 }));
  const manual = card(h);
  assert.equal(manual.method, "editMessageText"); assert.equal(manual.id, sends(h)[0]!.resultId);
  assert.ok(manual.body.includes(p.proposalId)); assert.ok(manual.body.includes(text(locale, "reviewSources", { count: 2 })));
  assert.match(manual.body, /<pre>\+ The user prefers plain text\.<\/pre>/); assert.doesNotMatch(manual.body, /idem-private|another-id|\\n/);
  await h.ui.deliverAutoReview(result, new AbortController().signal);
  assert.ok(card(h).token("a")); assert.match(card(h).body, /Automatic|自动/);
  await h.message("/review");
  const detail = card(h), approve = detail.token("a"), path = resolve(f.brain, "MEMORY.md");
  assert.deepEqual(detail.buttons.map(b => b.text), [text(locale, "reviewApproveButton"), text(locale, "reviewRejectButton")]);
  await h.callback(approve, manual.id); await h.callback(approve, detail.id, 1, undefined, 7);
  assert.equal(existsSync(path), false);
  await h.callback(approve, detail.id);
  const done = card(h);
  assert.equal(done.method, "editMessageText"); assert.equal(done.id, detail.id); assert.deepEqual(done.buttons, []);
  assert.equal(done.body, detail.body + "\n\n" + text(locale, "reviewApproved", { target: "MEMORY.md" }));
  await h.callback(detail.token("r"), detail.id); assert.equal(card(h).body, done.body);
  assert.equal(readFileSync(path, "utf8"), "The user prefers plain text.\n");
  assert.equal(h.launches(), 0);
});

test("no history and deterministic expiry never announce model progress", async t => {
  const f = reviewFixture(t), review = f.service(async () => assert.fail("no model"));
  const h = mockTelegram(t, { review }, "normal", { locale: "en" });
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  assert.equal(sends(h).length, 1); assert.equal(card(h).body, text("en", "reviewNoNew"));
  writeFileSync(resolve(f.brain, "MEMORY.md"), "old · until 2020-01-01\n");
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  assert.equal(sends(h).length, 2); assert.match(card(h).body, /Remove.*\n[\s\S]*automatic expiry cleanup/);
  assert.ok(card(h).token("r")); assert.equal(h.calls.some(c => c.method === "editMessageText"), false);
});

test("review progress counts the actual input, multiline batches preserve markdown without leaking anchors", async t => {
  const f = reviewFixture(t), anchor = "idem-12345678-1234-1234-1234-123456789abc";
  f.archive([f.row(anchor)]);
  writeFileSync(resolve(f.brain, "MEMORY.md"), "first\nsecond\nold · until 2020-01-01\n");
  const progress: unknown[] = [];
  const review = f.service(async () => {
    assert.deepEqual(progress, [{ stage: "analyzing", events: 1, expired: 1 }]);
    return { proposals: [{ ...f.candidate([anchor]), uncertainty: "", rationale: "Keep <notes> & links",
      operation: { op: "patch", oldText: "first\nsecond", text: "# title\n**bold** <tag>" } }] };
  });
  const p = ok(await review.run({ onProgress: info => progress.push(info) })).proposals![0]!;
  const plain = formatProposalDetails(p);
  assert.match(plain, /Batch update[\s\S]*1\. Update\n- first\n- second\n\+ # title\n\+ \*\*bold\*\* <tag>\n\n2\. Remove/);
  assert.doesNotMatch(plain, /idem-|\\n|Uncertainty/); assert.match(plain, /--json/);
  const h = mockTelegram(t, { review }, "normal", { locale: "zh" });
  await h.message("/review show " + p.proposalId);
  const body = card(h).body;
  assert.match(body, /MEMORY.md · 批量修改[\s\S]*Keep &lt;notes&gt; &amp; links[\s\S]*<pre>1\. 修改\n- first\n- second/);
  assert.match(body, /\+ \*\*bold\*\* &lt;tag&gt;[\s\S]*2\. 删除[\s\S]*依据：1 条近期对话/);
  assert.doesNotMatch(body, /idem-|不确定性|\\n/);
  assert.deepEqual(ok(review.show(p.proposalId)).proposal!.sourceAnchors, [anchor]);
});

function distinctProposals(f: ReturnType<typeof reviewFixture>) {
  return f.service(async ({ events }) => {
    const anchor = events[0]!.anchor;
    return { proposals: [f.candidate([anchor], "Preference " + anchor + "\n")] };
  });
}

test("numbered list, next pending and failed decision edit with status fallback", async t => {
  const f = reviewFixture(t), review = distinctProposals(f);
  f.archive([f.row("a")]); ok(await review.run());
  f.archive([f.row("b", { ts: "2026-01-02T00:00:00Z" })], "2026-01", true); ok(await review.run());
  let failEdit = false;
  const h = mockTelegram(t, { review }, "normal", { locale: "en", api: method => {
    if (method === "editMessageText" && failEdit) throw new Error("edit failed");
  } });
  await h.message("/review list"); const list = card(h);
  assert.match(list.body, /1\. MEMORY.md · Add \(#[a-f0-9]{8}\)/);
  assert.deepEqual(list.buttons.map(b => b.text), ["1. MEMORY.md · Add", "2. MEMORY.md · Add", "Reject all (2)"]);
  await h.callback(list.token("s"), list.id); const first = card(h);
  await h.callback(first.token("r"), first.id); const status = card(h);
  assert.ok(status.body.endsWith(text("en", "reviewRejected"))); assert.equal(status.id, first.id);
  assert.deepEqual(status.buttons.map(b => b.text), ["Next pending (1 left)"]);
  await h.callback(status.token("s"), status.id); const second = card(h);
  assert.notEqual(second.body, first.body); failEdit = true;
  await h.callback(second.token("r"), second.id);
  assert.equal(card(h).method, "sendMessage"); assert.equal(card(h).body, text("en", "reviewRejected"));
  assert.deepEqual(ok(review.list()).proposals, []);
});

test("reject-all applies only to the displayed IDs; later proposals survive", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const review = distinctProposals(f); ok(await review.run());
  f.archive([f.row("b", { ts: "2026-01-02T00:00:00Z" })], "2026-01", true); ok(await review.run());
  const h = mockTelegram(t, { review });
  await h.message("/review list"); const list = card(h);
  f.archive([f.row("c", { ts: "2026-01-03T00:00:00Z" })], "2026-01", true);
  const next = ok(await review.run()).proposals!;
  await h.callback(list.token("x"), list.id);
  assert.deepEqual(ok(review.list()).proposals, next);
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
});

test("a failed progress edit is removed before a new, actionable result; model errors replace progress", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  let failEdit = true;
  const review = f.service(async input => {
    if (input.events[0]!.anchor === "b") throw new Error("model error");
    return { proposals: [f.candidate(["a"])] };
  });
  const h = mockTelegram(t, { review }, "normal", { locale: "en", api: method => {
    if (method === "editMessageText" && failEdit) throw new Error("edit failed");
  } });
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  assert.equal(h.calls.find(c => c.method === "deleteMessage")!.payload.message_id, sends(h)[0]!.resultId);
  assert.equal(card(h).method, "sendMessage"); assert.ok(card(h).token("a"));
  failEdit = false; f.archive([f.row("b", { ts: "2026-01-02T00:00:00Z" })], "2026-01", true);
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  assert.equal(card(h).method, "editMessageText"); assert.equal(card(h).body, text("en", "reviewFailed"));
  assert.deepEqual(card(h).buttons, []);
});

test("multi-message review removes transient progress, escapes HTML and binds the final chunk only", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const review = f.service(async () => ({ proposals: [f.candidate(["a"], "<tag> & content\n".repeat(350))] }));
  const h = mockTelegram(t, { review }, "normal", { locale: "en" });
  await h.message("/review run"); await until(() => !h.ui.isReviewBusy());
  const messages = sends(h), last = card(h);
  assert.ok(messages.length >= 3); assert.equal(h.calls.find(c => c.method === "deleteMessage")!.payload.message_id, messages[0]!.resultId);
  for (const message of messages.slice(0, -1)) assert.equal(message.payload.reply_markup, undefined);
  assert.match(messages.map(m => m.payload.text).join(""), /<pre>\+ &lt;tag&gt; &amp; content/);
  await h.callback(last.token("r"), messages[1]!.resultId!); assert.equal(ok(review.list()).proposals!.length, 1);
  await h.callback(last.token("r"), last.id); assert.deepEqual(ok(review.list()).proposals, []);
});
