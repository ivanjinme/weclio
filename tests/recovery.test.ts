import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Recovery, continuationPrompt, type RecoveryOptions } from "../src/backend/agy/recovery.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { Watch } from "../src/bridge/session/watch.js";
import { setup, until } from "./helpers.js";
import type { PromptResult } from "../src/backend/types.js";
import { mockTelegram } from "./telegram-helpers.js";

function harness(t: TestContext, options: RecoveryOptions & { mode?: string; cancelTimeoutMs?: number } = {}) {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0, ...options });
  const owner = () => h.client.sessions.turns.values().next().value?.recovery;
  return { ...h, owner, tick: () => owner()!.tick(Date.now() + 1100),
    prompts: () => h.sent.filter(f => f.method === "session/prompt"),
    notices: () => h.events.filter(e => e.kind === "notice"),
    ends: () => h.events.filter(e => e.kind === "turn-end"),
  };
}
test("recovery defaults off; enabling a threshold alone never starts a timer", async t => {
  const h = harness(t, { stallRecoveryEnabled: false });
  await h.manager.prompt("1", "silent-hold");
  assert.equal(h.owner(), undefined);
  await h.manager.cancel("1"); assert.equal(h.prompts().length, 1);
});

test("silence -> clean cancel -> backoff -> deduplicated continuation -> completed", async t => {
  const h = harness(t);
  await h.manager.prompt("1", "silent-hold");
  h.tick();
  assert.equal(h.notices()[0]?.code, "stallRecovering");
  assert.deepEqual(h.notices()[0]?.values, { seconds: 1, attempt: 1, max: 3 });
  await until(() => h.ends().length === 1);
  assert.deepEqual(h.ends().map(e => e.outcome), ["completed"]);
  const prompts = h.prompts().map(f => (f.params as { prompt: { text: string }[] }).prompt[0]!.text);
  assert.deepEqual(prompts, ["silent-hold", continuationPrompt(1)]);
  assert.doesNotMatch(prompts[1]!, /silent-hold/);
  for (const phrase of ["existing tool outputs", "current disk state", "do not repeat completed", "Verify any uncertain side effects", "ask the user", "same language"])
    assert.ok(prompts[1]!.includes(phrase));
  assert.equal(h.owner(), undefined);
});

for (const mode of ["recovery-no-progress", "recovery-text", "recovery-tool"]) test("bounded continuation with " + mode, async t => {
  const h = harness(t, { mode, stallMaxRetries: 2 });
  await h.manager.prompt("1", "silent-hold");
  for (let i = 1; i <= 3; ++i) {
    await until(() => h.prompts().length === i);
    h.tick();
  }
  await until(() => h.ends().length === 1);
  assert.equal(h.prompts().length, 3); assert.equal(h.owner(), undefined);
  assert.equal(h.notices().at(-1)?.code, "stallExhausted");
});
for (const mode of ["cancel-error", "cancel-completed", "recovery-error", "normal"]) test("unclean cancel, continuation failure or zero retries: " + mode, async t => {
  const h = harness(t, { mode, stallMaxRetries: mode === "normal" ? 0 : 1 });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  await until(() => h.ends().length === 1);
  assert.equal(h.prompts().length, mode === "recovery-error" ? 2 : 1);
  assert.equal(h.notices().at(-1)?.code, mode === "normal" ? "stallCancelOnly" : "stallAborted");
  assert.equal(h.ends()[0]?.retryOffer, undefined);
});
for (const input of ["tool-hold", "permission", "question:text"]) test("busy gates suppress stalls: " + input, async t => {
  const h = harness(t);
  await h.manager.prompt("1", input);
  await until(() => h.manager["runtimes"]["busy"](h.manager["runtimes"].get("1")!));
  h.tick(); assert.equal(h.notices().length, 0);
  assert.ok(!h.sent.some(f => f.method === "session/cancel"));
});
test("clock jumps reset observation; steering suspends detection for this turn", async t => {
  const h = harness(t); await h.manager.prompt("1", "silent-hold");
  h.owner()!.tick(Date.now() + 6000); h.owner()!.tick(Date.now() - 100);
  assert.equal(h.notices().length, 0);
  await h.manager.prompt("1", "silent-hold"); h.tick();
  assert.equal(h.notices().length, 0);
});
test("automatic cancellation timeout resets once, never reconnects or replays", async t => {
  const h = harness(t, { cancelTimeoutMs: 100 });
  await h.manager.prompt("1", "hang-cancel");
  await until(() => h.manager.snapshot("1").turn?.substantiveProgress);
  h.tick(); await until(() => h.notices().some(e => e.code === "cancelTimeoutNotice"));
  assert.equal(h.manager.snapshot("1").loaded, false);
  assert.equal(h.prompts().length, 1); assert.equal(h.launches(), 1);
});
for (const action of ["input", "cancel", "disconnect", "dispose", "background"]) test("backoff fenced by " + action, async t => {
  const h = harness(t, { stallBackoffBaseMs: action === "background" ? 50 : 60_000 });
  await h.manager.prompt("1", "silent-hold");
  const turn = h.manager.snapshot("1").turn!, owner = h.owner()!;
  h.tick(); await until(() => !!owner["wake"]);
  assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(h.manager["lifecycle"]["canHibernate"]("1", h.manager["runtimes"].get("1")!), false);
  if (action === "cancel") await h.manager.cancel("1");
  if (action === "disconnect") await h.client.forceReset("offline");
  if (action === "dispose") await h.manager.dispose();
  if (action === "input") h.manager.userInput("1");
  if (action === "background") h.client.sessions.update(turn.sessionId, {
    sessionUpdate: "tool_call", toolCallId: "late", name: "invoke_subagent", status: "completed",
  });
  await until(() => !h.owner()); assert.equal(h.prompts().length, 1);
});
for (const code of ["stallRecovering", "stallContinuing"]) test("synchronous input in notice prevents stale work: " + code, async t => {
  const h = harness(t); await h.manager.prompt("1", "silent-hold");
  const owner = h.owner()!;
  h.manager.onEvent(e => { if (e.kind === "notice" && e.code === code) h.manager.userInput("1"); });
  h.tick(); await until(() => owner["stopped"]);
  assert.equal(h.prompts().length, 1);
  assert.equal(h.sent.some(f => f.method === "session/cancel"), code === "stallContinuing");
});
test("read-only Telegram queries do not supersede the active prompt; unauthorized input is ignored", async t => {
  const h = mockTelegram(t, {}, "normal",
    { stallRecoveryEnabled: true, stallTimeoutMs: 1000 });
  await h.message("silent-hold");
  const owner = h.client.sessions.turns.values().next().value!.recovery!;
  for (const query of ["/status", "/help", "/sessions", "/cwd", "/model"]) await h.message(query);
  await h.message("new text", 2);
  assert.equal(owner["stopped"], false);
  await h.message("/cancel"); assert.equal(owner["stopped"], true);
});
test("continuations use exponential delays capped at 60 seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [], first = Promise.withResolvers<PromptResult>();
  let active = first;
  const recovery = new Recovery({ busy: () => false, sessionId: "id", cancel: async () => active.resolve({ stopReason: "cancelled" }),
    notice: () => {}, reset: () => assert.fail() }, { stallTimeoutMs: 1000, stallMaxRetries: 6 });
  const done = recovery.run(first.promise, prompt => { calls.push(prompt); active = Promise.withResolvers(); return active.promise; });
  for (const ms of [2000, 4000, 8000, 16000, 32000, 60000]) {
    const before = calls.length;
    recovery.tick(Date.now() + 1100); await Promise.resolve();
    t.mock.timers.tick(ms - 1); await Promise.resolve(); assert.equal(calls.length, before);
    t.mock.timers.tick(1); await Promise.resolve(); assert.equal(calls.length, before + 1);
  }
  active.resolve({ stopReason: "end_turn" }); await done;
});
test("terminal tool states alone count as substantive progress; metadata and thoughts do not", () => {
  for (const status of ["completed", "failed", "cancelled", "canceled"]) {
    const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
    for (const sessionUpdate of ["agent_message_chunk", "agent_thought_chunk", "usage_update"])
      tracker.update({ sessionUpdate, content: { type: "text", text: "  " } });
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "t", status: "pending" });
    assert.equal(turn.substantiveProgress, false);
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "t", status });
    assert.equal(turn.substantiveProgress, true);
  }
});
