import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { t as text } from "../src/i18n.js";
import { registerSecret } from "../src/logger.js";
import { knowledgeCapture } from "../src/bridge/knowledge/capture.js";
import { mockTelegram } from "./telegram-helpers.js";

const replies = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage").map(c => c.payload.text);

for (const [arg, reply, quote, content, title, mode = "note"] of [
  ["plain text", undefined, undefined, "plain text"],
  ["-a one", undefined, undefined, "one", undefined, "append"],
  ["--append\ntwo", undefined, undefined, "two", undefined, "append"],
  ["--appendix body", undefined, undefined, "--appendix body"],
  ["-abc", undefined, undefined, "-abc"],
  ["", { text: " entire ", caption: "caption" }, " excerpt ", "excerpt"],
  ["-a", { text: " entire ", caption: "caption" }, " ", "entire", undefined, "append"],
  ["--append", { caption: " photo " }, undefined, "photo", undefined, "append"],
  ["x".repeat(80), { text: "reply" }, undefined, "reply", "x".repeat(80)],
  ["x".repeat(81), { text: "reply" }, undefined, "x".repeat(81) + "\n\nreply"],
  ["one\ntwo", { text: "reply" }, undefined, "one\ntwo\n\nreply"],
  ["one\ntwo | three", undefined, undefined, "one\ntwo | three"],
  ["Title | Body", undefined, undefined, "Body", "Title"],
  ["-a Title | Body | detail\n next\nlast", { caption: "pic" }, undefined, "Body | detail\n\nnext\nlast\n\npic", "Title", "append"],
] as const) test(`/note parses ${JSON.stringify(arg)} with ${quote ? "quote" : reply ? "reply" : "no context"}`, async t => {
  const inputs: unknown[] = [];
  const h = mockTelegram(t, { knowledgeCapture: (_, input) => {
    inputs.push(input); return { kind: "ok", mode, created: true, path: "Inbox/test.md", bytes: 1, inbox: "Inbox", inboxSource: "configured" };
  } }, "normal", { knowledgeWorkspace: true });
  await h.media({ text: "/note " + arg, entities: [{ type: "bot_command", offset: 0, length: 5 }],
    reply_to_message: reply, quote: quote && { text: quote, position: 0 } });
  assert.deepEqual(inputs, [{ content, mode, ...(title ? { title } : {}) }]);
  assert.equal(h.launches(), 0);
});

for (const enabled of [true, false]) test(`/note rejects missing ${enabled ? "content" : "workspace"} before capture`, async t => {
  const capture = t.mock.fn(knowledgeCapture);
  const h = mockTelegram(t, { knowledgeCapture: capture }, "normal", { knowledgeWorkspace: enabled, locale: "en" });
  for (const command of enabled ? ["/note", "/note -a ", "/note --append"] : ["/note idea"]) {
    await h.message(command);
    assert.equal(replies(h).at(-1), text("en", enabled ? "noteUsage" : "noteNoKnowledge"));
  }
  assert.equal(capture.mock.callCount(), 0); assert.equal(h.launches(), 0);
});

test("/note reports relative paths, distinguishes first append and leaves batched input pending", async t => {
  const paths: string[] = [];
  const h = mockTelegram(t, { knowledgeCapture: (options, input) => {
    const result = knowledgeCapture({ ...options, now: new Date("2026-01-10T12:00Z") }, input);
    if (result.kind === "ok") paths.push(result.path);
    return result;
  } }, "normal", { knowledgeWorkspace: true, messageBatchMs: 60_000, locale: "en" });
  await h.message("pending");
  for (const arg of ["Idea | separate", "-a first", "--append second"]) await h.message("/note " + arg);
  assert.equal(paths.length, 3); assert.notEqual(paths[0], paths[1]); assert.equal(paths[1], paths[2]);
  assert.deepEqual(replies(h), [text("en", "processing"), ...paths.map((path, i) => text("en", i === 2 ? "noteAppended" : "noteSaved", { path }))]);
  assert.ok(!JSON.stringify(replies(h)).includes(h.root));
  assert.match(readFileSync(resolve(h.config.knowledgeRoot!, paths[1]!), "utf8"), /first[\s\S]*second/);
  assert.equal(h.launches(), 0); assert.equal(h.manager.snapshot("1").state.activeSessionId, undefined);
});

for (const [error, key] of [
  ["sensitive_content", "noteSensitive"], ["invalid_input", "noteInvalid"], ["budget", "noteInvalid"],
  ["unavailable", "noteFailed"], ["conflict", "noteFailed"], ["lock_timeout", "noteFailed"],
  ["unknown", "noteFailed"], ["uncertain", "noteUncertain"],
] as const) test("/note never exposes capture diagnostics or retries: " + error, async t => {
  let calls = 0;
  const h = mockTelegram(t, { knowledgeCapture: () => {
    calls++; return { kind: "error", error, stopRetry: error === "uncertain", message: "/private/vault/inbox.md" };
  } }, "normal", { knowledgeWorkspace: true });
  for (const locale of ["zh", "en"] as const) {
    h.setLanguage(locale); await h.message("/note -a private");
    assert.equal(replies(h).at(-1), text(locale, key));
  }
  assert.equal(calls, 2); assert.equal(h.launches(), 0);
});

test("/note redacts credentials embedded in successful capture paths", async t => {
  const secret = "NOTE_PATH_FIXTURE_ONLY";
  registerSecret(secret);
  const h = mockTelegram(t, { knowledgeCapture: () => ({
    kind: "ok", mode: "append", created: false, path: "Inbox/" + secret + ".md", bytes: 5, inbox: "Inbox", inboxSource: "configured",
  }) }, "normal", { knowledgeWorkspace: true, locale: "en" });
  await h.message("/note -a hello");
  assert.deepEqual(replies(h), [text("en", "noteAppended", { path: "Inbox/[credential hidden].md" })]);
  assert.ok(!JSON.stringify(h.calls).includes(secret));
});
