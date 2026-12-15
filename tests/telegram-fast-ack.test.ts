import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { t as text, UiError, UiErrorCode } from "../src/i18n.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { MAX_ATTACHMENT_BYTES } from "../src/telegram/attachments.js";
import { DeletedTopicError } from "../src/telegram/ui-host.js";
import { deferred, until } from "./fixture-helpers.js";
import { idleClock } from "./hibernation-helpers.js";
import { cardMessageId, elicit, mockTelegram } from "./telegram-helpers.js";

type Harness = ReturnType<typeof mockTelegram>;
const calls = (h: Harness, method: string) => h.calls.filter(c => c.method === method);
const sends = (h: Harness) => calls(h, "sendMessage").map(c => c.payload.text);
const processing = text("zh", "processing");
const doc = { document: { file_id: "doc", file_unique_id: "doc", file_name: "input.txt" } };
const missing = { error_code: 400, description: "message thread not found" };
function start(h: Harness) {
  const turn = new TurnTracker(() => {}, () => {}).register("fixture", 1);
  h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn });
  return turn;
}
function end(h: Harness, turn: ReturnType<typeof start>) {
  turn.currentSegmentText = "done";
  h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
}

test("idle probe creates nothing and respects foreground work, queues and pauses", async t => {
  const { manager, store } = mockTelegram(t);
  const idle = () => manager.isChatIdleForTurn("1");
  assert.ok(idle()); assert.equal(manager["runtimes"].size, 0); assert.equal(store.get("1"), undefined);
  const opening = manager.ensureSession("1"); assert.ok(!idle()); await opening;
  const r = manager["runtimes"].get("1")!;
  r.taskQueue.push({ id: "a", text: "a", preview: "a", createdAt: 0 }); assert.ok(!idle());
  r.queuePaused = true; assert.ok(idle());
  r.queueDrain = Symbol(); assert.ok(!idle()); r.queueDrain = undefined;
  const pending = t.mock.method(manager["interactions"], "hasForegroundPending", () => true);
  assert.ok(!idle()); pending.mock.restore();
  await manager.prompt("1", "hold"); assert.ok(!idle());
});

async function dormant(t: TestContext, messageBatchMs: number, chatKey = "1") {
  const download = deferred<Response>(), restore = deferred();
  const fetch = t.mock.fn(() => download.promise);
  const h = mockTelegram(t, { fetch }, "normal", { messageBatchMs, hasTopicsEnabled: true, historyArchiveEnabled: false });
  h.files.set("doc", { file_path: "input.txt" });
  const advance = idleClock(h.manager);
  h.manager["config"].sessionAutoResetIdleMs = 300_000;
  await h.manager.ensureSession(chatKey);
  const state = h.manager["runtimes"].get(chatKey)!.state;
  state.lastInteractiveAt = new Date(0).toISOString(); h.store.set(chatKey, state);
  await advance();
  assert.equal(h.manager.snapshot(chatKey).sessionStatus, "hibernated");
  const resume = h.client.resumeSession.bind(h.client);
  const resumed = t.mock.method(h.client, "resumeSession", async (id: string, cwd: string) => {
    await restore.promise;
    return resume(id, cwd);
  });
  const submit = t.mock.method(h.manager, "submitBatch"), warmup = t.mock.method(h.manager, "warmupSession");
  return { ...h, download, fetch, restore, resumed, submit, warmup, id: state.activeSessionId! };
}

for (const mode of ["debounce", "download", "immediate"] as const)
  test(`hibernated ${mode} input keeps one ack and resumes exactly once`, async t => {
    const h = await dormant(t, mode === "debounce" ? 300 : 0);
    if (mode === "debounce") t.mock.timers.enable({ apis: ["setTimeout"] });
    if (mode === "download") await h.media(doc); else await h.message("continue");
    await tick();
    assert.deepEqual(sends(h), [processing]); assert.equal(calls(h, "sendChatAction").length, 1);
    assert.equal(h.warmup.mock.callCount(), Number(mode !== "immediate"));
    assert.equal(h.resumed.mock.callCount(), 1);
    assert.equal(h.submit.mock.callCount(), Number(mode === "immediate"));
    if (mode === "debounce") {
      // Submit while the warmup still owns control: the second idle check must keep the ack.
      t.mock.timers.tick(300); await tick(); t.mock.timers.reset();
      assert.equal(h.submit.mock.callCount(), 1); assert.equal(calls(h, "deleteMessage").length, 0);
    }
    if (mode === "download") {
      assert.equal(h.fetch.mock.callCount(), 1);
      h.restore.resolve(); await until(() => h.manager.snapshot("1").loaded);
      assert.equal(h.submit.mock.callCount(), 0);
      h.download.resolve(new Response("file"));
    } else h.restore.resolve();
    await until(() => h.events.some(e => e.kind === "turn-end") && calls(h, "editMessageText").length > 0);
    assert.equal(h.submit.mock.callCount(), 1); assert.equal(h.resumed.mock.callCount(), 1);
    assert.equal(h.sent.filter(f => f.method === "session/resume").length, 1);
    assert.deepEqual(h.sent.filter(f => f.method === "session/prompt").map(f => (f.params as { sessionId: string }).sessionId), [h.id]);
    assert.deepEqual(sends(h), [processing]); assert.equal(calls(h, "deleteMessage").length, 0);
    assert.equal(calls(h, "editMessageText").at(-1)?.payload.message_id, 100);
  });

test("zero text debounce still overlaps a single resume with the entire album window", async t => {
  const h = await dormant(t, 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const id of ["first", "second"]) {
    h.files.set(id, { file_path: id });
    await h.media({ media_group_id: "album", photo: [{ file_id: id, file_unique_id: id, width: 1, height: 1 }] });
    await tick(); assert.equal(h.resumed.mock.callCount(), 1);
  }
  t.mock.timers.tick(799); await tick();
  assert.deepEqual(sends(h), [processing]); assert.equal(h.warmup.mock.callCount(), 1);
  assert.equal(calls(h, "getFile").length, 0); assert.equal(h.submit.mock.callCount(), 0);
  t.mock.timers.tick(1); await tick(); t.mock.timers.reset();
  assert.equal(h.fetch.mock.callCount(), 1);
  h.fetch.mock.mockImplementation(async () => new Response("second"));
  h.download.resolve(new Response("first")); await tick();
  assert.equal(h.submit.mock.calls[0]?.arguments[1].images.length, 2);
  assert.equal(calls(h, "deleteMessage").length, 0);
  h.restore.resolve(); await until(() => h.events.some(e => e.kind === "turn-end"));
  assert.equal(h.resumed.mock.callCount(), 1); assert.equal(h.submit.mock.callCount(), 1);
  assert.equal(sends(h).filter(s => s === processing).length, 1);
});

for (const command of ["/cancel", "/new force"] as const)
  test(`${command} drops the collecting batch and its ack during resume`, async t => {
    const h = await dormant(t, 5000);
    await h.message("discard"); await tick();
    assert.deepEqual(sends(h), [processing]); assert.equal(h.resumed.mock.callCount(), 1);
    const action = h.message(command); await tick();
    assert.deepEqual(calls(h, "deleteMessage").map(c => c.payload.message_id), [100]);
    h.restore.resolve(); await action; await tick();
    assert.equal(h.submit.mock.callCount(), 0); assert.equal(h.warmup.mock.callCount(), 1);
    assert.equal(h.manager["warmupJobs"].size, 0); assert.equal(h.manager.snapshot("1").turn, undefined);
    assert.equal(h.store.get("1")?.activeSessionId === h.id, command === "/cancel");
    assert.equal(sends(h).length, 2);
    assert.ok(String(sends(h)[1]).startsWith(text("zh", command === "/cancel" ? "cancelled" : "newSession")));
  });

test("topic deletion fences both a late restore and a late attachment download", async t => {
  const h = await dormant(t, 0, "1:10");
  await h.media(doc, 1, "private", 10); await tick();
  assert.deepEqual(sends(h), [processing]); assert.equal(h.resumed.mock.callCount(), 1); assert.equal(h.fetch.mock.callCount(), 1);
  const deleting = h.message("/topic delete", 1, "private", 10); await tick();
  assert.ok(h.manager["controls"].isDeleting("1:10"));
  h.restore.resolve(); await deleting;
  const before = h.calls.length; h.download.resolve(new Response("late")); await tick();
  assert.equal(h.calls.length, before); assert.deepEqual(sends(h), [processing]); assert.equal(h.submit.mock.callCount(), 0);
  assert.equal(h.store.get("1:10"), undefined); assert.ok(!h.manager["runtimes"].has("1:10"));
  assert.equal(h.manager["warmupJobs"].size, 0);
  assert.equal(h.sent.filter(f => f.method === "session/close").length, 2);
});

test("an expired binding acknowledges immediately but rolls over only on submission", async t => {
  const h = await dormant(t, 300);
  h.manager["now"] = () => 300_000;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await h.message("continue"); await tick();
  assert.deepEqual(sends(h), [processing]); assert.equal(h.submit.mock.callCount(), 0);
  assert.equal(h.resumed.mock.callCount(), 0); assert.equal(h.store.get("1")?.activeSessionId, h.id);
  t.mock.timers.tick(300); t.mock.timers.reset();
  await until(() => h.events.some(e => e.kind === "turn-end") && calls(h, "editMessageText").length > 0);
  assert.equal(h.resumed.mock.callCount(), 0); assert.notEqual(h.store.get("1")?.activeSessionId, h.id);
  assert.equal(h.sent.filter(f => f.method === "session/new").length, 2);
  assert.deepEqual(sends(h), [processing]); assert.equal(calls(h, "editMessageText").at(-1)?.payload.message_id, 100);
});

test("speculative failure is silent and only the real restore failure edits the ack", async t => {
  const h = await dormant(t, 300);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await h.message("continue"); await tick();
  h.restore.reject(Error("private resume failure")); await tick();
  assert.equal(h.resumed.mock.callCount(), 1); assert.deepEqual(sends(h), [processing]);
  assert.equal(calls(h, "editMessageText").length, 0); assert.equal(h.submit.mock.callCount(), 0);
  t.mock.timers.tick(300); await tick(); t.mock.timers.reset();
  assert.equal(h.resumed.mock.callCount(), 2); assert.equal(h.submit.mock.callCount(), 1);
  assert.deepEqual(calls(h, "editMessageText").map(c => [c.payload.message_id, c.payload.text]), [[100, text("zh", "genericError")]]);
  assert.deepEqual(sends(h), [processing]); assert.equal(calls(h, "deleteMessage").length, 0);
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated"); assert.equal(h.ui.outputQueueStats().pending, 0);
});

test("idle input acknowledges before 300ms debounce, counts batching and shares foreground typing", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 300 });
  let turn!: ReturnType<typeof start>;
  const submit = t.mock.method(h.manager, "submitBatch", async () => { turn = start(h); });
  await h.message("one"); await tick();
  assert.deepEqual(h.calls.map(c => c.method), ["sendMessage", "sendChatAction"]);
  assert.deepEqual(sends(h), [processing]); assert.equal(submit.mock.callCount(), 0);
  t.mock.timers.tick(299); await tick(); assert.equal(submit.mock.callCount(), 0);
  t.mock.timers.tick(1); await tick(); assert.equal(submit.mock.callCount(), 1);
  assert.equal(turn.startedAt, 10300); assert.equal(calls(h, "sendChatAction").length, 1);
  end(h, turn); await tick();
  assert.match(String(calls(h, "editMessageText")[0]?.payload.text), /^done\n\n<i>⏱ 0\.3s/);
  h.manager["emit"]({ kind: "async-typing", chatKey: "1" }); await tick();
  assert.equal(calls(h, "sendChatAction").length, 2);
});

test("first album photo acknowledges immediately but neither download nor submit begins before 800ms", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t, { fetch: async () => new Response("photo") }, "normal", { messageBatchMs: 300, albumDebounceMs: 800 });
  const submit = t.mock.method(h.manager, "submitBatch", async () => end(h, start(h)));
  const photo = (id: string) => ({ media_group_id: "album", photo: [{ file_id: id, file_unique_id: id, width: 1, height: 1 }] });
  for (const id of ["first", "second"]) h.files.set(id, { file_path: id });
  await h.media(photo("first")); await tick(); assert.deepEqual(sends(h), [processing]);
  t.mock.timers.tick(200); await h.media(photo("second"));
  t.mock.timers.tick(799); await tick();
  assert.deepEqual(sends(h), [processing]); assert.equal(calls(h, "getFile").length, 0); assert.equal(submit.mock.callCount(), 0);
  t.mock.timers.tick(1); await tick();
  assert.equal(calls(h, "getFile").length, 2); assert.equal(submit.mock.callCount(), 1);
  assert.equal(submit.mock.calls[0]!.arguments[1]!.images.length, 2);
});

for (const slow of [false, true]) test("a second batched message displaces one early ack only at finish, slow HTTP: " + slow, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const gate = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 300, api: async (method, payload) => {
    if (slow && method === "sendMessage" && payload.text === processing) await gate.promise;
  } });
  const submit = t.mock.method(h.manager, "submitBatch", async () => end(h, start(h)));
  await h.message("first"); await tick(); assert.deepEqual(sends(h), [processing]);
  t.mock.timers.tick(100); await h.message("second");
  t.mock.timers.tick(299); await tick();
  assert.equal(submit.mock.callCount(), 0); assert.equal(calls(h, "deleteMessage").length, 0);
  assert.equal(calls(h, "sendChatAction").length, slow ? 0 : 1);
  t.mock.timers.tick(1); await tick();
  assert.equal(submit.mock.callCount(), 1); assert.equal(submit.mock.calls[0]!.arguments[1]!.text, "first\n\nsecond");
  gate.resolve(); await tick();
  assert.deepEqual(calls(h, "deleteMessage").map(c => c.payload.message_id), [100]);
  assert.equal(sends(h).length, 2); assert.match(String(sends(h)[1]), /^done/);
  assert.equal(calls(h, "editMessageText").length, 0);
});

for (const phase of ["queued", "in-flight", "sent", "delete-failed"] as const)
  test("cancel drops only the collecting batch and retires its ack: " + phase, { timeout: 3000 }, async t => {
    const gate = Promise.withResolvers<void>();
    const h = mockTelegram(t, {}, "normal", { messageBatchMs: 5000, api: async (method, payload) => {
      if (method === "sendMessage" && (phase === "queued" && sends(h).length === 1 || phase === "in-flight" && payload.text === processing))
        await gate.promise;
      if (method === "deleteMessage" && phase === "delete-failed") return false;
    } });
    const submit = t.mock.method(h.manager, "submitBatch");
    if (phase === "queued") { h.manager["emit"]({ kind: "notice", chatKey: "1", code: "authNotice" }); await tick(); }
    await h.message("discard"); await tick();
    assert.equal(sends(h).includes(processing), phase !== "queued");
    await h.message("/cancel");
    if (phase === "in-flight") assert.equal(calls(h, "deleteMessage").length, 0);
    gate.resolve(); await tick();
    assert.equal(submit.mock.callCount(), 0); assert.equal(h.launches(), 0);
    const ack = calls(h, "sendMessage").find(c => c.payload.text === processing);
    assert.equal(!!ack, phase !== "queued");
    assert.deepEqual(calls(h, "deleteMessage").map(c => c.payload.message_id), ack ? [ack.resultId] : []);
    assert.deepEqual(calls(h, "editMessageText").map(c => [c.payload.message_id, c.payload.text]),
      phase === "delete-failed" ? [[ack!.resultId, text("zh", "cancelled")]] : []);
    assert.equal(h.ui.outputQueueStats().pending, 0);
  });

test("new force drops batch B without aborting the already flushed download or ack for A", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const download = Promise.withResolvers<Response>(), order: string[] = [];
  const h = mockTelegram(t, { fetch: () => { order.push("download"); return download.promise; } }, "normal", { messageBatchMs: 300 });
  h.files.set("doc", { file_path: "input.txt" });
  const submit = t.mock.method(h.manager, "submitBatch", async () => { order.push("submit"); start(h); });
  t.mock.method(h.manager, "newSession", async () => { order.push("new"); });
  await h.media({ ...doc, caption: "A" }); await tick(); t.mock.timers.tick(300); await tick();
  await h.message("B"); const switching = h.message("/new force"); await tick();
  assert.deepEqual(order, ["download"]); assert.deepEqual(sends(h), [processing]);
  download.resolve(new Response("file")); await switching; await tick();
  assert.deepEqual(order, ["download", "submit", "new"]);
  assert.equal(submit.mock.calls[0]!.arguments[1]!.text, "A");
  assert.equal(sends(h).filter(s => s === processing).length, 1); assert.equal(calls(h, "deleteMessage").length, 0);
});

test("a terminal ack during debounce skips download, releases the slot and lets the next batch acknowledge", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 300, api: method => {
    if (method === "sendMessage" && sends(h).length === 1) throw missing;
  } });
  const submit = t.mock.method(h.manager, "submitBatch", async () => {});
  await h.media(doc); await tick(); t.mock.timers.tick(300); await tick();
  assert.equal(calls(h, "getFile").length, 0); assert.equal(submit.mock.callCount(), 0);
  await h.message("next"); await tick();
  assert.deepEqual(sends(h), [processing, processing]); assert.equal(submit.mock.callCount(), 0);
});

test("commands and oversized files never trigger speculative resume, even with a usable caption", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 5000 });
  const warmup = t.mock.method(h.manager, "warmupSession");
  await h.message("/help");
  await h.media({ document: { ...doc.document, file_size: MAX_ATTACHMENT_BYTES + 1 }, caption: "keep" });
  await tick();
  assert.equal(warmup.mock.callCount(), 0); assert.equal(sends(h).at(-1), processing);
  await h.message("/cancel");
  assert.equal(warmup.mock.callCount(), 0); assert.equal(calls(h, "getFile").length, 0);
});

test("a valid second item starts the ack after an oversized attachment, submitting only useful input", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 300 });
  const submit = t.mock.method(h.manager, "submitBatch", async () => {});
  const warmup = t.mock.method(h.manager, "warmupSession");
  await h.media({ document: { ...doc.document, file_size: MAX_ATTACHMENT_BYTES + 1 } }); await tick();
  assert.deepEqual(sends(h), []); assert.equal(warmup.mock.callCount(), 0);
  await h.message("keep"); await tick(); assert.deepEqual(sends(h), [processing]); assert.equal(warmup.mock.callCount(), 1);
  t.mock.timers.tick(300); await tick();
  assert.equal(calls(h, "getFile").length, 0); assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(submit.mock.calls[0]!.arguments[1], { images: [], documents: [], text: "keep" });
  assert.deepEqual(sends(h), [processing, text("zh", "attachmentTooLarge")]);
});

test("hung typing never occupies an output slot or blocks the ack, preview or final edit", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 300, api: method => {
    if (method === "sendChatAction") return new Promise(() => {});
  } });
  h.manager["emit"]({ kind: "async-typing", chatKey: "1" });
  let turn!: ReturnType<typeof start>;
  t.mock.method(h.manager, "submitBatch", async () => { turn = start(h); });
  await h.message("hello"); await tick();
  assert.deepEqual(sends(h), [processing]); assert.equal(h.ui.outputQueueStats().pending, 0);
  t.mock.timers.tick(300); await tick();
  turn.currentSegmentText = "preview"; h.manager["emit"]({ kind: "turn-update", chatKey: "1", turn });
  t.mock.timers.tick(900); await tick(); end(h, turn); await tick();
  assert.equal(calls(h, "sendChatAction").length, 1);
  const edits = calls(h, "editMessageText"); assert.equal(edits.length, 2);
  assert.match(String(edits[0]!.payload.text), /preview/); assert.match(String(edits[1]!.payload.text), /^done/);
});

for (const error of [missing, new DeletedTopicError()]) test("renderer stops on a terminal typing error: " + error.constructor.name, async t => {
  const h = mockTelegram(t, {}, "normal", { api: method => { if (method === "sendChatAction") throw error; } });
  h.manager.setLocale("1", "zh");
  const turn = start(h); await tick(); end(h, turn); await tick();
  assert.equal(calls(h, "sendChatAction").length, 1);
  assert.deepEqual(sends(h), [processing]); assert.equal(calls(h, "editMessageText").length, 0);
});

test("cold start shows the ack before registration and counts that time without changing the turn", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t), gate = Promise.withResolvers<void>();
  let turn: ReturnType<typeof start> | undefined;
  t.mock.method(h.manager, "submitBatch", async () => { await gate.promise; turn = start(h); });
  await h.message("cold"); await tick();
  assert.deepEqual(sends(h), [processing]); assert.equal(turn, undefined);
  t.mock.timers.tick(6200); gate.resolve(); await tick();
  assert.equal(turn!.startedAt, 16200);
  await tick(); t.mock.timers.tick(1); await tick();
  assert.match(String(calls(h, "editMessageText")[0]?.payload.text), /思考中…\n已运行 5s/);
  t.mock.timers.tick(99); end(h, turn!); await tick();
  assert.match(String(calls(h, "editMessageText").at(-1)?.payload.text), /done\n\n<i>⏱ 6\.3s/);
  assert.deepEqual(sends(h), [processing]); assert.equal(turn!.startedAt, 16200);
});

for (const result of ["ok", "failed", "thread", "abort", "deleted"] as const)
  test(`hot turn finishes before ack HTTP: ${result}`, { timeout: 3000 }, async t => {
    const gate = Promise.withResolvers<void>();
    const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
      if (method !== "sendMessage" || payload.text !== processing) return;
      await gate.promise;
      if (result === "failed") throw { error_code: 429, parameters: { retry_after: 60 } };
      if (result === "thread") throw missing;
      if (result === "abort") throw new DOMException("cancelled", "AbortError");
      if (result === "deleted") throw new DeletedTopicError();
    } });
    t.mock.method(h.manager, "submitBatch", async () => end(h, start(h)));
    await h.message("hot"); assert.deepEqual(sends(h), [processing]);
    gate.resolve(); await tick();
    assert.equal(calls(h, "sendChatAction").length, 0);
    if (result === "ok") {
      assert.equal(calls(h, "editMessageText")[0]?.payload.message_id, 100);
      assert.match(String(h.calls.at(-1)?.payload.text), /^done/);
    } else assert.equal(calls(h, "editMessageText").length, 0);
    if (result === "failed") { assert.equal(sends(h).length, 2); assert.match(String(sends(h)[1]), /^done/); }
    else assert.deepEqual(sends(h), [processing]);
  });

test("an unclaimed ack still queued behind another output never sends", async t => {
  const gate = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "normal", { api: async method => { if (method === "sendMessage") await gate.promise; } });
  h.manager["emit"]({ kind: "notice", chatKey: "1", code: "authNotice" }); await tick();
  t.mock.method(h.manager, "submitBatch", async () => {});
  await h.message("steer"); gate.resolve(); await tick();
  assert.equal(sends(h).length, 1); assert.ok(!sends(h).includes(processing));
  assert.equal(h.ui.outputQueueStats().pending, 0);
});

test("a turn starting during download cannot claim the ack; busy submission never waits for cleanup", { timeout: 4000 }, async t => {
  const ack = Promise.withResolvers<void>(), download = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, { fetch: () => download.promise }, "phase2", { api: async (method, _, input) => {
    if (method === "sendMessage" && !signal) { signal = input; await ack.promise; }
  } });
  h.files.set("doc", { file_path: "input.txt" });
  const inbound = h.media(doc); await until(() => signal);
  await h.manager.prompt("1", "hold");
  const submit = t.mock.method(h.manager, "submitBatch", async () => {});
  download.resolve(new Response("file")); await inbound; await until(() => submit.mock.callCount() === 1);
  assert.equal(submit.mock.callCount(), 1); assert.equal(signal!.aborted, false);
  ack.resolve(); await tick();
  assert.deepEqual(sends(h), [processing, processing]);
  assert.deepEqual(calls(h, "deleteMessage").map(c => c.payload.message_id), [100]);
});

test("a previous turn finishing during download leaves the original ack for its own batch", async t => {
  const download = Promise.withResolvers<Response>();
  const h = mockTelegram(t, { fetch: () => download.promise }); h.files.set("doc", { file_path: "input.txt" });
  const inbound = h.media(doc); await tick();
  end(h, start(h)); await tick();
  assert.equal(calls(h, "editMessageText")[0]?.payload.message_id, 101);
  t.mock.method(h.manager, "submitBatch", async () => end(h, start(h)));
  download.resolve(new Response("file")); await inbound; await tick();
  assert.equal(calls(h, "deleteMessage")[0]?.payload.message_id, 100);
  assert.equal(sends(h).filter(v => v === processing).length, 2);
  assert.match(String(sends(h).at(-1)), /^done/);
});

for (const mode of ["attachment", "registration", "edit-missing", "ack-failed", "terminal"] as const)
  test(`before turn-start: ${mode} reports at most one localized error`, async t => {
    const h = mockTelegram(t, {}, "normal", { api: method => {
      if (method === "sendMessage" && mode === "terminal") throw missing;
      if (method === "sendMessage" && mode === "ack-failed" && sends(h).length === 1) throw new Error("network");
      if (method === "editMessageText" && mode === "edit-missing") throw { error_code: 400, description: "message to edit not found" };
    } });
    const submit = t.mock.method(h.manager, "submitBatch", async () => { throw new UiError(UiErrorCode.UploadFailed); });
    if (mode === "attachment") await h.media(doc); else await h.message("cold");
    await tick();
    assert.equal(submit.mock.callCount(), Number(mode !== "attachment"));
    const error = text("zh", mode === "attachment" ? "attachmentDownloadFailed" : "uploadFailed");
    assert.deepEqual(sends(h), mode === "ack-failed" || mode === "edit-missing" ? [processing, error] : [processing]);
    const edits = calls(h, "editMessageText");
    assert.deepEqual(edits.map(c => c.payload.text), mode === "terminal" || mode === "ack-failed" ? [] : [error]);
    if (edits.length) assert.equal(edits[0]!.payload.message_id, 100);
  });

for (const mode of ["retry", "exhausted", "network", "deleted"] as const)
  test("failed submission preserves the error notice unless the topic is gone: " + mode, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;
    const h = mockTelegram(t, {}, "normal", { api: method => {
      if (method !== "editMessageText") return;
      attempts++;
      if (mode === "deleted") throw missing;
      if (mode === "network") throw new Error("connection reset");
      if (mode === "exhausted" || attempts === 1) throw { error_code: 429, parameters: { retry_after: 1 } };
    } });
    t.mock.method(h.manager, "submitBatch", async () => { throw new UiError(UiErrorCode.UploadFailed); });
    const inbound = h.message("cold");
    await tick();
    for (let i = 0; i < 4; i++) { t.mock.timers.tick(1000); await tick(); }
    await inbound;
    const error = text("zh", "uploadFailed");
    assert.equal(attempts, mode === "exhausted" ? 5 : mode === "retry" ? 2 : 1);
    assert.ok(calls(h, "editMessageText").every(c => c.payload.message_id === 100 && c.payload.text === error));
    assert.deepEqual(sends(h), mode === "exhausted" || mode === "network" ? [processing, error] : [processing]);
  });

test("unclaimed ack cleanup retries a rate-limited delete with the original message ID", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const h = mockTelegram(t, {}, "normal", { api: method => {
    if (method === "deleteMessage" && ++attempts === 1) throw { error_code: 429, parameters: { retry_after: 1 } };
  } });
  t.mock.method(h.manager, "submitBatch", async () => { await tick(); });
  await h.message("unclaimed"); await tick();
  t.mock.timers.tick(999); await tick(); assert.equal(attempts, 1);
  t.mock.timers.tick(1); await tick();
  assert.deepEqual(calls(h, "deleteMessage").map(c => c.payload.message_id), [100, 100]);
  assert.deepEqual(sends(h), [processing]); assert.equal(h.ui.outputQueueStats().pending, 0);
});

test("topic deletion during download aborts an unclaimed HTTP send and drops late bytes", async t => {
  const download = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined, downloading = false;
  const h = mockTelegram(t, { fetch: async () => { downloading = true; return download.promise; } }, "normal", {
    hasTopicsEnabled: true, api: async (method, _, input) => {
      if (method === "sendMessage") { signal = input; return new Promise(() => {}); }
    },
  });
  h.files.set("doc", { file_path: "input.txt" });
  const inbound = h.media(doc, 1, "private", 10); await until(() => downloading && signal);
  await h.message("/topic delete force", 1, "private", 10); assert.ok(signal!.aborted);
  const before = h.calls.length;
  download.resolve(new Response("late")); await inbound; await tick();
  assert.equal(h.calls.length, before); assert.equal(h.manager["runtimes"].has("1:10"), false);
  assert.equal(h.launches(), 0);
});

test("a transient ack failure falls back only while the turn is still live", async t => {
  const h = mockTelegram(t, {}, "normal", { api: method => {
    if (method === "sendMessage" && sends(h).length === 1) throw new Error("offline");
  } });
  let turn!: ReturnType<typeof start>;
  t.mock.method(h.manager, "submitBatch", async () => { turn = start(h); });
  await h.message("retry"); await tick();
  assert.deepEqual(sends(h), [processing, processing]);
  end(h, turn); await tick();
  assert.equal(calls(h, "editMessageText")[0]?.payload.message_id, 100);
  assert.equal(calls(h, "deleteMessage").length, 0);
});

test("dispose aborts the claimed ack even when its ready promise is not cooperative", async () => {
  let aborted = false;
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  const renderer = new ProgressRenderer({ send: async () => assert.fail(), edit: async () => assert.fail() },
    turn, 1500, "en", 0, Date.now, undefined, { initialAck: { startedAt: turn.startedAt, initialText: "Processing…",
      ready: new Promise(() => {}), abort: () => { aborted = true; } } });
  await renderer.dispose(); assert.ok(aborted); await renderer["work"];
});

async function requestApproval(h: Harness, rpcId: string) {
  const turn = h.manager.snapshot("1").turn!;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id: "request-" + rpcId, method: "test/permission", params: {
    sessionId: turn.sessionId, rpcId, toolCall: { title: "Delete file", kind: "delete", rawInput: { path: "fixture" } },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  } });
  await until(() => turn.pendingApprovals.size);
  return h.manager["interactions"].approvals.get([...turn.pendingApprovals][0]!)!;
}

test("three foreground denials cancel the actual turn and deliver the final during a preview cooldown", async t => {
  let throttled = false;
  const h = mockTelegram(t, {}, "phase2", { api: (method, payload) => {
    if (method === "editMessageText" && !throttled && String(payload.text).includes("partial")) {
      throttled = true;
      throw { error_code: 429, parameters: { retry_after: 60 } };
    }
  } });
  await h.message("hold"); await until(() => throttled);
  for (let i = 0; i < 3; i++) {
    const approval = await requestApproval(h, "deny-" + i);
    assert.ok(await h.manager.approve("1", approval.token, 1));
  }
  await until(() => h.events.some(e => e.kind === "turn-end" && e.outcome === "cancelled"));
  await until(() => h.calls.some(c => String(c.payload.text).includes(text("zh", "cancelled"))));
  assert.equal(h.manager.snapshot("1").turn, undefined);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === "permissionCircuitBreak"));
});

test("invalidating an approval wakes an otherwise paused renderer even without a backend chunk", async t => {
  const h = mockTelegram(t);
  await h.startHeldTurn(); const approval = await requestApproval(h, "stale");
  await until(() => calls(h, "editMessageText").some(c => String(c.payload.text).includes(text("zh", "waitingApproval"))));
  h.manager["interactions"].invalidateApprovals("1", { code: "cancelled" });
  await until(() => calls(h, "deleteMessage").length);
  assert.equal(approval.status?.code, "cancelled");
  assert.ok(h.manager.snapshot("1").turn);
  await until(() => sends(h).length === 3);
  assert.doesNotMatch(String(sends(h)[2]), /审批/);
});

test("a foreground approval during ack keeps the card last and resumes without a backend update", async t => {
  const gate = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "phase2", { api: async (method, payload) => {
    if (method === "sendMessage" && payload.text === processing) await gate.promise;
  } });
  const turn = await h.startHeldTurn("hold");
  const approval = await requestApproval(h, "approval-1"); gate.resolve();
  await until(() => calls(h, "editMessageText").some(c => String(c.payload.text).includes(text("zh", "waitingApproval"))));
  assert.equal(sends(h).length, 2); assert.equal(calls(h, "sendChatAction").length, 0);
  await h.callback(`p:${approval.token}:0`, cardMessageId(h, approval)!);
  await until(() => sends(h).length === 3); assert.equal(calls(h, "deleteMessage")[0]?.payload.message_id, 100);
  assert.ok(!String(sends(h)[2]).includes(text("zh", "waitingApproval")));
  const sync = t.mock.method(ProgressRenderer.prototype, "syncInteractionState");
  const bg = { ...approval, bgTaskId: "bg", status: undefined };
  h.manager["emit"]({ kind: "approval", chatKey: "1", approval: bg });
  h.manager["emit"]({ kind: "approval-end", chatKey: "1", approval: bg });
  assert.equal(sync.mock.callCount(), 0); assert.equal(turn.pendingApprovals.size, 0);
});

test("text response during ack consumes the question, never submits another batch or stale card", async t => {
  const gate = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "phase2", { api: async method => { if (method === "sendMessage") await gate.promise; } });
  const sync = t.mock.method(ProgressRenderer.prototype, "syncInteractionState");
  await h.startHeldTurn("hold"); await elicit(h, { kind: "text" });
  const before = sync.mock.callCount(); assert.ok(before > 0);
  await h.message("answer"); assert.ok(sync.mock.callCount() > before);
  gate.resolve(); await tick();
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
  assert.deepEqual(sends(h), [processing]); assert.equal(h.manager.hasPendingTextQuestion("1"), false);
});

test("an expired session permission button cannot flush debounced input", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 5000 });
  const submit = t.mock.method(h.manager, "submitBatch");
  await h.message("pending"); await h.callback("p:12345678:s", 99);
  assert.equal(calls(h, "answerCallbackQuery")[0]?.payload.text, text("zh", "approvalExpired"));
  assert.deepEqual(sends(h), [processing]); assert.equal(submit.mock.callCount(), 0); assert.equal(h.launches(), 0);
});
