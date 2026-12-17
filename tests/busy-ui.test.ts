import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { BackendRpcError } from "../src/backend/types.js";
import { createTelegramBot } from "../src/telegram/bot.js";
import { t as text } from "../src/i18n.js";
import { registerSecret } from "../src/logger.js";
import { busySetup } from "./busy-helpers.js";
import { until } from "./fixture-helpers.js";
function uiSetup(t: TestContext, kind: "agy" | "pi") {
  const h = busySetup(t, kind), calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const ui = createTelegramBot({ token: "42:offline-test-only", allowedIds: new Set([1]), locale: "en" }, h.manager,
    () => ({ version: "fixture", connected: true }));
  ui.bot.botInfo = { id: 42, is_bot: true, username: "fixture_bot", first_name: "fixture" } as Bot["botInfo"];
  let id = 100;
  ui.bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as unknown as Record<string, unknown>; calls.push({ method, payload: structuredClone(p) });
    return { ok: true, result: { message_id: ++id, date: 0, chat: { id: 1, type: "private" }, text: p.text } } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const updateFor = (text: string, thread = 7, user = 1) => ({ update_id: ++id, message: {
    message_id: id, date: 0, chat: { id: user, type: "private" }, from: { id: user, is_bot: false, first_name: "test", language_code: "en" },
    text, message_thread_id: thread, is_topic_message: true, entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0]!.length }],
  } } as Update);
  const message = (...args: Parameters<typeof updateFor>) => ui.bot.handleUpdate(updateFor(...args));
  const callback = (data: string, thread = 7) => ui.bot.handleUpdate({ update_id: ++id, callback_query: { id: String(id), chat_instance: "test", data,
    from: { id: 1, is_bot: false, first_name: "test" }, message: { message_id: 1, date: 0, chat: { id: 1, type: "private" }, text: "card", message_thread_id: thread, is_topic_message: true } } } as Update);
  return { ...h, ui, calls, updateFor, message, callback };
}
async function deniedBackground(t: TestContext, suffix = "") {
  const h = uiSetup(t, "agy");
  writeFileSync(resolve(h.cwd, "old.txt"), "stale artifact");
  await h.message("/bg task");
  await until(() => h.prompts.length === 1);
  const sessionId = h.prompts[0]!.id;
  const say = (body: string) => h.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } });
  say("Waiting…\n[[send-file:old.txt]]\n[[skill-proposal:deadbeef]]\n" + suffix);
  h.permission({ sessionId, rpcId: "p", toolCall: { title: "bash", kind: "execute", rawInput: { command: "sudo ls" } },
    options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }] });
  const a = h.events.find(e => e.kind === "approval")!.approval;
  await until(() => h.calls.some(c => String(c.payload.text).includes("Tool: bash")));
  await h.callback("p:" + a.token + ":1");
  assert.deepEqual(h.permissions, [{ id: "p", outcome: { outcome: "selected", optionId: "no" } }]);
  const done = async () => {
    await until(() => h.events.some(e => e.kind === "bg-done"));
    return h.events.find(e => e.kind === "bg-done")!.result;
  };
  return { h, say, done, taskId: a.bgTaskId! };
}

for (const reason of ["end_turn", "cancelled"]) test(`agy: /bg rejection then ${reason} stops without stale delivery`, async t => {
  const { h, say, done, taskId } = await deniedBackground(t);
  say(" \n[[send-file:old.txt]]\n[[skill-proposal:abcdef12]]");
  h.prompts[0]!.resolve({ stopReason: reason });
  const result = await done();
  assert.equal(result.status, "cancelled");
  assert.equal(result.terminationReason, "permission_denied");
  assert.equal(result.text, "");
  await until(() => h.calls.some(c => String(c.payload.text).includes(text("en", "permissionDeniedStop"))));
  assert.ok(h.calls.some(c => String(c.payload.text).includes(text("en", "bgCancelled", { id: taskId }))));
  assert.doesNotMatch(JSON.stringify(h.calls), /Waiting|old\.txt|deadbeef|abcdef12|sendDocument/);
});

test("agy: /bg rejection delivers only the alternative and redacts across the click", async t => {
  registerSecret("BG_SYNTHETIC_PREFIX_PRIVATE_SUFFIX");
  const { h, say, done } = await deniedBackground(t, "BG_SYNTHETIC_PREFIX_");
  say("PRIVATE_SUFFIX");
  say("Alternative reply.");
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
  const result = await done();
  assert.equal(result.status, "ok");
  assert.equal(result.text, "Alternative reply.");
  await until(() => h.calls.some(c => String(c.payload.text).includes("Alternative reply.")));
  assert.doesNotMatch(JSON.stringify(h.calls), /Waiting|old\.txt|deadbeef|sendDocument|PRIVATE_SUFFIX/);
});

for (const kind of ["rate_limited", "overloaded", "unknown", "cancelled"] as const) {
  test(`agy: /bg ${kind} takes precedence over a preceding rejection`, async t => {
    const { h, done, taskId } = await deniedBackground(t);
    if (kind === "cancelled") assert.equal(h.manager.cancelBackgroundTask("1:7", taskId), 1);
    else h.prompts[0]!.reject(kind === "unknown" ? new Error("failed") : new BackendRpcError(-32000, kind));
    const result = await done();
    assert.equal(result.status, kind === "cancelled" ? "cancelled" : "error");
    assert.equal(result.errorKind, kind === "cancelled" ? undefined : kind);
    assert.equal(result.terminationReason, undefined);
    assert.doesNotMatch(result.text, /Waiting|old\.txt|deadbeef/);
  });
}

for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: bg confirms with cancel card, redacts and sends artifact from captured cwd to original topic`, async t => {
    const h = uiSetup(t, kind); registerSecret("BUSY_UI_SYNTHETIC_SECRET");
    writeFileSync(resolve(h.cwd, "artifact.txt"), "artifact");
    await h.message("/bg make artifact"); await until(() => h.prompts.length === 1);
    assert.match(h.prompts[0]!.text, /Report final results and deliver any requested artifacts\./);
    assert.doesNotMatch(h.prompts[0]!.text, /send-file directives/);
    assert.ok(h.calls.some(c => String(c.payload.text).includes("Started:")));
    assert.match(JSON.stringify(h.calls), /bg:c:[a-f0-9]{4}/);
    const other = resolve(h.root, "other"); mkdirSync(other); await h.manager.setCwd("1:7", other);
    h.update(h.prompts[0]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done BUSY_UI_SYNTHETIC_SECRET\n[[send-file: artifact.txt]]" } });
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await until(() => h.calls.some(c => c.method === "sendDocument"));
    assert.ok(h.calls.filter(c => c.method === "sendMessage" || c.method === "sendDocument").every(c => c.payload.message_thread_id === 7));
    assert.ok(!JSON.stringify(h.calls).includes("BUSY_UI_SYNTHETIC_SECRET"));
    assert.ok(!h.calls.some(c => String(c.payload.text).includes("[[send-file:")));
    assert.equal(h.manager.snapshot("1:7").state.activeSessionId, undefined);
  });
  test(`${kind}: btw is tagged, authorization protected; queue callbacks are topic scoped`, async t => {
    const h = uiSetup(t, kind);
    await h.message("/bg unauthorized", 7, 2); assert.equal(h.sessions.length, 0);
    const asking = h.message("/btw quick question"); await until(() => h.prompts.length === 1);
    h.update(h.prompts[0]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await asking;
    await until(() => h.calls.some(c => String(c.payload.text).includes("[Quick Ask]")));
    await h.manager.prompt("1:7", "main");
    await h.message("/queue followup"); const item = h.manager.listQueue("1:7").items[0]!;
    assert.ok(h.calls.some(c => String(c.payload.text).includes("Queued #1")));
    await h.callback("qu:d:" + item.id, 8); assert.equal(h.manager.listQueue("1:7").items.length, 1);
    await h.callback("qu:d:" + item.id); assert.equal(h.manager.listQueue("1:7").items.length, 0);
  });
  test(`${kind}: bg approval cards carry job label and inline cancellation only cancels that job`, async t => {
    const h = uiSetup(t, kind); await h.manager.prompt("1:7", "main"); await h.message("/bg job");
    await until(() => h.prompts.length === 2);
    const task = h.manager.listBackgroundTasks("1:7")[0]!;
    h.permission({ sessionId: h.prompts[1]!.id, rpcId: 99, toolCall: { title: "bash", kind: "execute", rawInput: {} }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] });
    const header = `[Background Task #${task.id}]\nTool: bash\nReason:`;
    await until(() => h.calls.some(c => String(c.payload.text).includes(header)));
    await h.callback("bg:c:" + task.id);
    await until(() => h.manager.listBackgroundTasks("1:7").length === 0);
    assert.ok(h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes(header)));
    assert.ok(h.manager.snapshot("1:7").turn); assert.deepEqual(h.cancelled, [h.prompts[1]!.id]);
  });
  test(`${kind}: /compact --skip-flush with instructions skips flush and forwards instructions`, async t => {
    const h = uiSetup(t, kind);
    await h.manager.resumeSession("1:7", { sessionId: "existing", cwd: h.cwd });
    await h.message("/compact --skip-flush keep API decisions");
    assert.ok(!h.prompts.some(p => p.text.includes("Memory Flush")));
    if (kind === "pi") assert.deepEqual(h.compacts, ["keep API decisions"]);
    else assert.equal(h.prompts[0]!.text, "/compact keep API decisions");
  });
}
test("pi: skipped /compact shows friendly status without pausing queue, and Pi errors never reference agy", async t => {
  const h = uiSetup(t, "pi");
  await h.manager.resumeSession("1:7", { sessionId: "existing", cwd: h.cwd });
  let skipped: "nothing_to_compact" | "already_compacted" = "nothing_to_compact";
  h.client.compact = async () => ({ skippedReason: skipped });
  await h.message("/compact --skip-flush");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("Nothing to compact")));
  assert.equal(h.manager.listQueue("1:7").paused, false);
  skipped = "already_compacted";
  await h.message("/compact --skip-flush");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("just compacted")));
  h.client.compact = async () => { throw new Error("unexpected"); };
  await h.message("/compact --skip-flush");
  const errorText = String(h.calls.at(-1)?.payload.text ?? "");
  assert.match(errorText, /Pi configuration/);
  assert.doesNotMatch(errorText, /agy/i);
  for (const reason of ["authentication_required", "pipe_closed"]) {
    const before = h.calls.length;
    h.disconnect(undefined, reason);
    await until(() => h.calls.length > before);
    const noticeText = String(h.calls.at(-1)?.payload.text ?? "");
    assert.match(noticeText, /Pi/);
    assert.doesNotMatch(noticeText, /agy/i);
  }
});

test("grammY polling batch can cancel another topic before a slow quick ask completes", async t => {
  const h = uiSetup(t, "agy");
  await h.manager.prompt("1:8", "foreground"); await until(() => h.prompts.length === 1);
  const batch = h.ui.bot["handleUpdates"]([h.updateFor("/btw slow", 7), h.updateFor("/cancel", 8)]);
  await until(() => h.cancelled.includes(h.prompts[0]!.id));
  await batch; await until(() => h.prompts.length === 2);
  assert.ok(!h.calls.some(c => String(c.payload.text).includes("[Quick Ask]")));
  h.prompts[1]!.resolve({ stopReason: "end_turn" });
  await until(() => h.calls.some(c => String(c.payload.text).includes("[Quick Ask]")));
});

type BusyHarness = ReturnType<typeof uiSetup>;
const messages = (h: BusyHarness) => h.calls.filter(c => c.method === "sendMessage").map(c => c.payload);
const lastMessage = (h: BusyHarness) => messages(h).at(-1)!;
const buttons = (h: BusyHarness) => (lastMessage(h).reply_markup as { inline_keyboard: { callback_data: string }[][] })
  .inline_keyboard.flat().map(b => b.callback_data);

test("/bg list, explicit task separator, case-insensitive cancellation and empty state", async t => {
  const h = uiSetup(t, "agy");
  for (const arg of ["", " list", " --"]) {
    await h.message("/bg" + arg); assert.equal(lastMessage(h).text, text("en", "bgEmpty"));
  }
  await h.message("/bg -- cancel all"); await h.message("/bg -- list");
  const tasks = h.manager.listBackgroundTasks("1:7");
  assert.deepEqual(tasks.map(item => item.promptPreview).sort(), ["cancel all", "list"]);
  await h.message("/bg list");
  assert.deepEqual(buttons(h), tasks.map(task => "bg:c:" + task.id));
  for (const task of tasks) assert.match(String(lastMessage(h).text), new RegExp("#" + task.id + " · \\d+s · " + task.promptPreview));
  for (const [i, arg] of ["#" + tasks[0]!.id.toUpperCase(), "ALL"].entries()) {
    await h.message("/bg cancel " + arg);
    assert.equal(messages(h).filter(c => c.text === text("en", "bgCancelResult", { count: 1 })).length, i + 1);
  }
  await until(() => !h.manager.listBackgroundTasks("1:7").length);
  await h.message("/bg cancel all"); assert.equal(lastMessage(h).text, text("en", "bgCancelResult", { count: 0 }));
});

test("/queue lists and removes by position or stable id, ignores stale ids and clears", async t => {
  const h = uiSetup(t, "agy");
  await h.message("/queue"); assert.equal(lastMessage(h).text, text("en", "queueEmpty"));
  await h.message("/queue start"); assert.match(h.prompts[0]!.text, /\n\nstart$/);
  for (const body of ["one", "two", "three"]) await h.message("/queue " + body);
  const list = () => h.manager.listQueue("1:7").items;
  const ids = list().map(item => "qu:d:" + item.id);
  await h.callback("qu:l"); assert.deepEqual(buttons(h), [...ids, "qu:c"]);
  assert.match(String(lastMessage(h).text), /waiting\n1\. one\n2\. two\n3\. three/);
  await h.message("/queue del 2"); await h.callback(ids[1]!); await h.message("/queue remove 0");
  assert.deepEqual(list().map(i => i.text), ["one", "three"]);
  await h.message("/queue remove 1"); assert.deepEqual(buttons(h), [ids[2], "qu:c"]);
  await h.callback("qu:c"); assert.deepEqual(list(), []);
  await h.message("/queue extra"); await h.message("/queue clear");
  assert.equal(lastMessage(h).text, text("en", "queueEmpty")); assert.deepEqual(list(), []);
});

for (const via of ["button", "command"]) test("paused queue resumes once via " + via + " and announces dispatch", async t => {
  const h = uiSetup(t, "agy");
  await h.manager.prompt("1:7", "first"); await h.message("/queue retained");
  h.prompts[0]!.reject(new Error("offline"));
  await until(() => messages(h).some(c => c.text === text("en", "queuePausedNotice", { count: 1 })));
  await h.message("/queue list"); assert.match(String(lastMessage(h).text), /paused/);
  assert.deepEqual(buttons(h).slice(1), ["qu:r", "qu:c"]);
  if (via === "button") await h.callback("qu:r"); else await h.message("/queue resume");
  await until(() => h.prompts.length === 2 && messages(h).some(c => c.text === text("en", "queueDispatched", { preview: "retained", remaining: 0 })));
  assert.equal(h.prompts[1]!.text, "retained");
  assert.deepEqual(h.manager.listQueue("1:7"), { items: [], paused: false });
});

for (const [status, errorKind, side, bg] of [
  ["timeout", undefined, "sideTimeout", "bgTimeout"], ["cancelled", undefined, "sideCancelled", "bgCancelled"],
  ["error", "tool_loop", "sideToolLoop", "bgToolLoop"], ["error", "overloaded", "sideFailed", "bgError"],
] as const) test("side and background failure rendering: " + (errorKind ?? status), async t => {
  const h = uiSetup(t, "agy");
  const result = { status, errorKind, text: "private side details", durationMs: 1600, cwd: h.cwd };
  const run = t.mock.method(h.manager, "runSideQuestion", async () => result);
  await h.message("/btw"); assert.equal(lastMessage(h).text, text("en", "btwUsage")); assert.equal(run.mock.callCount(), 0);
  await h.message("/btw question");
  await until(() => messages(h).some(m => String(m.text).includes(text("en", side))));
  assert.ok(!JSON.stringify(h.calls).includes(result.text));
  writeFileSync(resolve(h.cwd, "private.txt"), "not for delivery");
  const task = { id: "abcd", chatKey: "1:7", promptPreview: "task", cwd: h.cwd, startedAt: Date.now() };
  h.manager["emit"]({ kind: "bg-done", chatKey: task.chatKey, task, result: { ...result, text: "[[send-file: private.txt]]" } });
  const expected = text("en", bg, { id: task.id, seconds: 2 }) + (errorKind === "overloaded" ? " (overloaded)" : "");
  await until(() => messages(h).some(m => m.text === expected));
  assert.ok(!h.calls.some(c => c.method === "sendDocument")); assert.ok(!JSON.stringify(h.calls).includes("private.txt"));
});

test("chat deletion invalidates pending side and background output without dropping another topic", async t => {
  const h = uiSetup(t, "agy");
  const result = { status: "ok" as const, text: "late side", durationMs: 10, cwd: h.cwd };
  const done = Promise.withResolvers<typeof result>();
  t.mock.method(h.manager, "runSideQuestion", () => done.promise);
  await h.message("/btw slow");
  const emit = (chatKey: string, body: string) => h.manager["emit"]({ kind: "bg-done", chatKey,
    task: { id: "abcd", chatKey, promptPreview: "task", cwd: h.cwd, startedAt: Date.now() }, result: { ...result, text: body } });
  emit("1:7", "late bg"); h.manager["emit"]({ kind: "chat-deleted", chatKey: "1:7" }); done.resolve(result);
  emit("1:8", "still live");
  await until(() => messages(h).some(m => String(m.text).includes("still live") && m.message_thread_id === 8));
  assert.doesNotMatch(JSON.stringify(h.calls), /late side|late bg/);
});

test("background file delivery rejects a captured cwd that became a symlink", async t => {
  const h = uiSetup(t, "agy"), alias = resolve(h.root, "old-work");
  symlinkSync(h.cwd, alias, "dir"); writeFileSync(resolve(h.cwd, "wrong.txt"), "not the original cwd");
  const task = { id: "abcd", chatKey: "1:7", promptPreview: "test", cwd: alias, startedAt: Date.now() };
  for (const body of ["summary\n[[send-file: wrong.txt]]", "delivery barrier"]) {
    h.manager["emit"]({ kind: "bg-done", chatKey: task.chatKey, task,
      result: { status: "ok", text: body, durationMs: 100, cwd: alias } });
  }
  await until(() => messages(h).some(m => String(m.text).includes("delivery barrier")));
  assert.ok(messages(h).some(m => String(m.text).includes("summary")));
  assert.ok(!h.calls.some(c => c.method === "sendDocument")); assert.ok(!JSON.stringify(h.calls).includes("wrong.txt"));
});
