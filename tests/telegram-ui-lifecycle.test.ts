import assert from "node:assert/strict";
import test from "node:test";
import { createOutputQueue } from "../src/telegram/output-queue.js";
import { DeletedTopicError, MEMORY_TTL, MENU_TTL } from "../src/telegram/ui-host.js";
import { createUiRegistry } from "../src/telegram/ui-registry.js";
import { mockTelegram } from "./telegram-helpers.js";

test("cancelled barriers retain their slot; topic deletion fences queued sends and late activity", async () => {
  const queue = createOutputQueue(), key = "1:10", cancel = new AbortController();
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const first = queue.ordered(key, async () => { started.resolve(); await gate.promise; });
  await started.promise;
  const cancelled = queue.ordered(key, async () => assert.fail("cancelled"), { signal: cancel.signal });
  const late = queue.ordered(key, async () => assert.fail("deleted topic"));
  cancel.abort(); await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(queue.stats().depths.get(key), 3);
  assert.equal(queue.bumpActivity(key), 1); queue.markTopicDeleted(key);
  assert.equal(queue.bumpActivity(key), 0); assert.equal(queue.activity(key), 0);
  assert.equal(await queue.ordered("1:20", async () => queue.bumpActivity("1:20")), 1);
  const rejected = assert.rejects(late, DeletedTopicError);
  gate.resolve(); await Promise.all([first, rejected]);
  assert.equal(queue.stats().pending, 0); assert.throws(() => queue.assertTopicOpen(key), DeletedTopicError);
});

test("late final cleanup cannot remove the next final; shutdown closes admission without starting work", async () => {
  const queue = createOutputQueue(), a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
  queue.trackFinal("1", a.promise); queue.trackFinal("1", b.promise);
  a.resolve(); await a.promise; assert.equal(queue.getFinalJob("1"), b.promise);
  queue.abort(); assert.equal(queue.deliver(async () => assert.fail()), false);
  await assert.rejects(queue.ordered("1", async () => assert.fail()), { name: "AbortError" });
  assert.ok(queue.pendingJobs().includes(b.promise)); b.resolve(); await b.promise;
  assert.equal(queue.getFinalJob("1"), undefined);
});

test("one on-demand bot timer prunes pending cwd cards and removes expired retry keyboards", async t => {
  const timers = t.mock.method(globalThis, "setInterval"), clears = t.mock.method(globalThis, "clearInterval");
  const active = () => timers.mock.calls.filter(c => c.arguments[1] === 60_000 &&
    !clears.mock.calls.some(clear => clear.arguments[0] === c.result));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, api: async method => {
    if (method === "sendMessage") { entered.resolve(); await release.promise; }
  } });
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  assert.equal(active().length, 0);
  const sending = h.message("/cwd"); await entered.promise;
  assert.equal(active().length, 1);
  const timer = active()[0]!;
  assert.equal(timer.result!.hasRef(), false);
  timer.arguments[0](); assert.equal(active().length, 1); // Card exists before tokens are bound.
  release.resolve(); await sending;
  await h.message("/cwd", 1, "private", 10);
  assert.equal(active().length, 1);
  now += MENU_TTL; timer.arguments[0](); assert.equal(active().length, 0);

  t.mock.method(h.manager, "isRetryCurrent", () => true);
  h.manager["emit"]({ kind: "rate-limit-detected", chatKey: "1", revision: 1, hadToolCalls: false,
    retryOffer: { failureId: "retry", reason: "rate_limited", expiresAt: now + 60_000, replayRisk: false, canSwitchModel: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active().length, 1);
  const id = h.lastId();
  now += 60_000; active()[0]!.arguments[0](); await new Promise(resolve => setImmediate(resolve));
  assert.equal(active().length, 0);
  assert.equal(h.calls.filter(c => c.method === "editMessageReplyMarkup" && c.payload.message_id === id).length, 1);
  await h.message("/cwd"); assert.equal(active().length, 1);
  await h.ui.dispose(); assert.equal(active().length, 0);
});

test("registry prunes on each TTL and fences late registrations after deletion or shutdown", t => {
  const h = mockTelegram(t), output = createOutputQueue();
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const registry = createUiRegistry({ bot: h.ui.bot, manager: h.manager, tr: () => "", send: async () => assert.fail(),
    removeProviderButtons: async () => assert.fail(), deliver: output.deliver,
    isTopicDeleted: output.isTopicDeleted, shutdownSignal: output.shutdownSignal });
  const add = (key: string) => {
    registry.rememberMenu(key, { version: 1, messageId: 1, choices: new Map() });
    registry.rememberSessions(key, { version: 1, messageId: 2, sessions: [] });
    registry.rememberMemory(key, { chatKey: key, messageId: 3, sessionId: "s", text: "warning" });
  };
  const empty = (key: string) => {
    assert.equal(registry.getMenu(key), undefined); assert.equal(registry.getSessions(key), undefined);
    assert.equal(registry.getMemory(key), undefined);
  };
  add("1:10"); add("1:20");
  output.markTopicDeleted("1:10"); registry.clearChat("1:10"); add("1:10"); empty("1:10");
  assert.ok(registry.getMenu("1:20")); assert.ok(registry.getSessions("1:20"));
  now += MENU_TTL; registry.prune();
  assert.equal(registry.getMenu("1:20"), undefined); assert.equal(registry.getSessions("1:20"), undefined);
  assert.ok(registry.getMemory("1:20"));
  now += MEMORY_TTL - MENU_TTL; registry.prune(); empty("1:20");
  add("1:20"); output.abort(); registry.dispose(); add("1:20"); empty("1:20");
});
