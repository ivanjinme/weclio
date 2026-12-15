import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { AgentBackend, ProviderControl } from "../src/backend/types.js";
import type { ChatState } from "../src/bridge/state-store.js";
import { UiErrorCode } from "../src/i18n.js";
import { busySetup } from "./busy-helpers.js";
import { deferred } from "./fixture-helpers.js";
import { idleClock } from "./hibernation-helpers.js";

const iso = (ms: number) => new Date(ms).toISOString();
const batch = { text: "continue", images: [], documents: [] };
const task = { id: "job", text: "later", preview: "later", createdAt: 0 };

function setup(t: TestContext) {
  const h = busySetup(t), { manager, client, store, cwd } = h;
  Object.assign(manager["config"], { historyArchiveEnabled: false, sessionInstructions: false, sessionAutoResetIdleMs: 300_000 });
  manager["now"] = () => 1000;
  const seed = (key = "1", overrides?: Partial<ChatState>) => store.set(key, {
    defaultCwd: cwd, activeSessionCwd: cwd, activeSessionId: `old-${key}`, updatedAt: iso(0), lastInteractiveAt: iso(0), ...overrides,
  });
  seed();
  const resumed: Parameters<AgentBackend["resumeSession"]>[] = [];
  const gate = deferred();
  client.resumeSession = async (...args) => {
    resumed.push(args);
    await gate.promise;
    return { sessionId: args[0], configOptions: [] };
  };
  const queues = manager["controls"].queues;
  const start = async () => {
    manager.warmupSession("1");
    await flush();
    assert.equal(resumed.length, 1);
  };
  return { ...h, seed, resumed, gate, start, queues };
}

test("hibernated resume is strict and silent; only submission commits input and consumes handoff", async t => {
  const { manager, store, cwd, gate, resumed, prompts, events, queues, sessions } = setup(t);
  const advance = idleClock(manager);
  await manager.newSession("1");
  await manager.prompt("1", "first");
  prompts[0]!.resolve({ stopReason: "end_turn" }); await flush();
  await advance();
  assert.equal(manager.snapshot("1").sessionStatus, "hibernated");
  const r = manager["runtimes"].get("1")!, saved = store.get("1"), revision = r.inputRevision;
  const handoff = r.handoffPending = { reason: "session_rollover", previousSessionId: "previous" };
  r.retryOffered = true; events.length = 0;
  assert.equal(manager.warmupSession("1"), undefined);
  assert.equal(queues.get("1"), manager["warmupJobs"].get("1"));
  assert.ok(manager.isChatIdleForTurn("1"));
  gate.resolve(); await queues.get("1");
  assert.deepEqual(resumed, [["s1", cwd, { requireExisting: true }]]);
  assert.ok(r.session); assert.equal(r.handoffPending, handoff); assert.ok(r.retryOffered);
  assert.equal(r.inputRevision, revision); assert.equal(r.state.lastInteractiveAt, iso(0));
  assert.deepEqual(store.get("1"), saved); assert.deepEqual(events, []); assert.equal(prompts.length, 1);
  manager.warmupSession("1"); assert.equal(queues.size, 0);
  await manager.submitBatch("1", batch);
  assert.equal(resumed.length, 1); assert.equal(sessions.length, 1); assert.equal(prompts[1]?.id, "s1");
  assert.equal(store.get("1")?.lastInteractiveAt, iso(3000)); assert.equal(r.handoffPending, undefined); assert.ok(!r.retryOffered);
});

test("unknown, unbound, incompatible, shared and unavailable chats never reserve a runtime", async t => {
  const { manager, seed, store, queues, resumed, client } = setup(t);
  seed("empty", { activeSessionId: undefined }); seed("other", { activeSessionBackend: "pi" });
  seed("provider", { activeSessionProvider: "gemini_api" }); seed("duplicate", { activeSessionId: "old-1" });
  const saved = store.entries();
  for (const key of ["missing", "empty", "other", "provider", "duplicate", "1"]) manager.warmupSession(key);
  assert.equal(queues.size, 0); assert.deepEqual(store.entries(), saved);
  seed("2");
  const finish = manager["controls"].beginDeletion("2"); manager.warmupSession("2"); finish();
  manager["switching"] = Promise.resolve(true); manager.warmupSession("2"); manager["switching"] = undefined;
  client.hasBackgroundWork = () => { throw Error("unavailable"); };
  assert.doesNotThrow(() => manager.warmupSession("2")); client.hasBackgroundWork = () => false;
  const existing = manager["controls"].control("2", async () => {});
  manager.warmupSession("2"); assert.equal(queues.get("2"), existing); await existing;
  manager["stopping"] = true; manager.warmupSession("2");
  assert.equal(queues.size, 0); assert.equal(manager["runtimes"].size, 0); assert.deepEqual(resumed, []);
});

type Harness = ReturnType<typeof setup>;
const blockers: Record<string, (h: Harness) => void> = {
  turn: h => h.manager["runtimes"].get("1")!.tracker.register("old-1", 1),
  approval: h => h.manager["interactions"].approvals.set("a", { token: "a", chatId: "1", sessionId: "old-1", text: "",
    request: { rpcId: 1, sessionId: "old-1", toolCall: { toolCallId: "t", rawInput: {} }, options: [] } }),
  question: h => h.manager["interactions"].questions.set("q", { token: "q", chatId: "1", sessionId: "old-1", text: "",
    selected: new Set(), seenCallbacks: new Set(), request: { rpcId: 1, sessionId: "old-1", mode: "form", message: "", requestedSchema: {} },
    form: { kind: "text", field: "answer", minLength: 0, maxLength: 100 } }),
  queue: h => h.manager["runtimes"].get("1")!.taskQueue.push(task),
  drain: h => { h.manager["runtimes"].get("1")!.queueDrain = Symbol(); },
  compact: h => { h.manager["runtimes"].get("1")!.compactFlushPending = { epoch: 0, gen: 0 }; },
  output: h => h.manager["asyncOutput"].observe("1", "old-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pending" } }),
  background: h => { h.client.hasBackgroundWork = () => true; },
  ownership: h => h.seed("2", { activeSessionId: "old-1" }),
  rollover: h => { h.manager["now"] = () => 240_000; },
};
for (const [name, block] of Object.entries(blockers)) test(`warmup checks ${name} before reservation and again inside control`, async t => {
  for (const queued of [false, true]) {
    const h = setup(t); h.manager["runtimes"].acquire("1");
    if (queued) h.manager.warmupSession("1");
    assert.equal(h.queues.has("1"), queued);
    block(h);
    if (!queued) { h.manager.warmupSession("1"); assert.equal(h.queues.size, 0); }
    h.gate.resolve(); await h.queues.get("1");
    assert.equal(h.resumed.length, 0); assert.equal(h.manager["warmupJobs"].size, 0);
  }
});

test("a real retry offer survives hibernation and a skipped warmup", async t => {
  const { manager, events, prompts, queues } = setup(t);
  const advance = idleClock(manager);
  await manager.newSession("1"); await manager.prompt("1", "retry me");
  prompts[0]!.reject(Error("failed")); await flush(); await advance();
  const end = events.find(e => e.kind === "turn-end"); assert.ok(end?.retryOffer);
  assert.equal(manager.snapshot("1").sessionStatus, "hibernated");
  manager.warmupSession("1"); assert.equal(queues.size, 0);
  assert.ok(manager.isRetryCurrent("1", end.retryOffer.failureId));
  assert.ok(!events.some(e => e.kind === "retry-invalidated"));
});

test("a paused task stays paused and intact across warmup", async t => {
  const { manager, gate, queues, prompts } = setup(t);
  const r = manager["runtimes"].acquire("1"); r.queuePaused = true; r.taskQueue.push(task);
  manager.warmupSession("1"); gate.resolve(); await queues.get("1");
  assert.ok(r.session); assert.deepEqual(manager.listQueue("1"), { items: [task], paused: true }); assert.deepEqual(prompts, []);
});

for (const at of [239_999, 240_000, 299_999, 300_000]) test(`rollover margin at ${at} ms never advances the idle baseline`, async t => {
  const { manager, store, gate, resumed, sessions, queues } = setup(t);
  manager["now"] = () => at;
  const saved = store.get("1"); manager.warmupSession("1"); gate.resolve(); await queues.get("1");
  assert.equal(resumed.length, at < 240_000 ? 1 : 0); assert.deepEqual(store.get("1"), saved);
  assert.equal(manager["runtimes"].size, resumed.length); assert.equal(sessions.length, 0);
  manager["now"] = () => 300_000; await manager.submitBatch("1", batch);
  assert.equal(sessions.length, 1); assert.equal(store.get("1")?.activeSessionId, "s1");
  assert.equal(store.get("1")?.lastInteractiveAt, iso(300_000));
});

test("simultaneous reservations deduplicate by chat and drop excess topics without a backlog", async t => {
  const { manager, seed, resumed, gate, queues } = setup(t);
  for (const key of ["2", "3", "4"]) seed(key);
  for (const key of ["1", "1", "2", "3", "4"]) manager.warmupSession(key);
  assert.deepEqual([...queues.keys()], ["1", "2", "3"]); await flush();
  manager.warmupSession("1"); manager.warmupSession("4");
  assert.deepEqual(resumed.map(([id]) => id), ["old-1", "old-2", "old-3"]);
  gate.resolve(); await Promise.all(queues.values());
  assert.equal(manager["warmupJobs"].size, 0); assert.ok(!manager["runtimes"].has("4"));
  manager.warmupSession("4"); await queues.get("4"); assert.equal(resumed.length, 4);
});

test("a symlinked default directory can resume a binding without an explicit session directory", async t => {
  const { manager, seed, cwd, root, gate, queues, resumed, store } = setup(t);
  const alias = join(root, "alias");
  symlinkSync(cwd, alias, "dir");
  seed("1", { defaultCwd: alias, activeSessionCwd: undefined });
  const saved = store.get("1");
  manager.warmupSession("1"); gate.resolve(); await queues.get("1");
  assert.deepEqual(resumed, [["old-1", cwd, { requireExisting: true }]]);
  assert.ok(manager.snapshot("1").loaded); assert.deepEqual(store.get("1"), saved);
});

test("a changed durable directory invalidates a reservation before runtime acquisition", async t => {
  const { manager, seed, root, gate, queues, resumed } = setup(t);
  manager.warmupSession("1");
  seed("1", { activeSessionCwd: root });
  gate.resolve(); await queues.get("1");
  assert.deepEqual(resumed, []); assert.equal(manager["runtimes"].size, 0);
});

test("a later control supersedes warmup before the restore starts", async t => {
  const { manager, resumed, gate, closed } = setup(t);
  manager.warmupSession("1"); const next = manager.newSession("1");
  assert.ok(!manager.isChatIdleForTurn("1")); gate.resolve(); await next;
  assert.deepEqual(resumed, []); assert.deepEqual(closed, []); assert.equal(manager.snapshot("1").state.activeSessionId, "s1");
});

for (const action of ["submit", "new", "cancel", "delete"] as const) test(`${action} queues behind an in-flight resume and immediately owns the tail`, async t => {
  const { manager, start, gate, resumed, store, closed, prompts, sessions, cancelled, queues } = setup(t);
  await start(); assert.ok(manager.isChatIdleForTurn("1"));
  const next = action === "submit" ? manager.submitBatch("1", batch) : action === "new" ? manager.newSession("1") :
    action === "cancel" ? manager.cancel("1") : manager.deleteChat("1");
  assert.ok(!manager.isChatIdleForTurn("1")); await flush();
  assert.equal(prompts.length + sessions.length + closed.length, 0); assert.equal(store.get("1")?.activeSessionId, "old-1");
  gate.resolve(); const result = await next;
  assert.equal(resumed.length, 1); assert.equal(queues.size, 0); assert.equal(manager["warmupJobs"].size, 0);
  assert.deepEqual(closed, action === "new" || action === "delete" ? ["old-1"] : []);
  if (action === "submit") assert.deepEqual(prompts.map(p => p.id), ["old-1"]);
  if (action === "new") assert.equal(store.get("1")?.activeSessionId, "s1");
  if (action === "cancel") { assert.equal(result, false); assert.equal(cancelled.length, 0); assert.ok(manager.snapshot("1").loaded); }
  if (action === "delete") { assert.equal(store.get("1"), undefined); assert.ok(!manager["runtimes"].has("1")); }
});

test("provider switching is fenced until resume settles, then retires the loaded handle", async t => {
  const { manager, client, start, gate, queues, closed } = setup(t);
  let active: ProviderControl["active"] = "subscription";
  const control: ProviderControl = { current: client, get active() { return active; }, available: true, bind() {},
    switchTo: async (provider, commit) => { await Promise.all(commit()); active = provider; }, dispose: async () => {} };
  Object.assign(client, { providerControl: control });
  await start(); await assert.rejects(manager.switchProvider("gemini_api"), { code: UiErrorCode.TaskRunning });
  gate.resolve(); await queues.get("1"); await manager.switchProvider("gemini_api");
  assert.deepEqual(closed, ["old-1"]); assert.ok(!manager.snapshot("1").loaded);
  manager.warmupSession("1"); assert.equal(queues.size, 0);
});

for (const change of ["activeSessionId", "activeSessionCwd", "activeSessionBackend", "activeSessionProvider", "stopping"] as const)
  test(`a late ${change} change discards the resumed handle without adopting it`, async t => {
    const { manager, start, gate, queues, closed, store, events } = setup(t);
    await start(); const saved = store.get("1"), r = manager["runtimes"].get("1")!;
    if (change === "stopping") manager["stopping"] = true;
    else Object.assign(r.state, { [change]: change === "activeSessionBackend" ? "pi" : change === "activeSessionProvider" ? "gemini_api" : "changed" });
    gate.resolve(); await queues.get("1");
    assert.deepEqual(closed, ["old-1"]); assert.equal(r.session, undefined); assert.deepEqual(store.get("1"), saved); assert.deepEqual(events, []);
  });

test("a queued submission reports its own restore error, not the speculative failure", async t => {
  const { manager, client, start, gate, events, store } = setup(t);
  await start();
  client.resumeSession = async () => { throw Error("submission failed"); };
  const submit = manager.submitBatch("1", batch);
  gate.reject(Error("speculative failure"));
  await assert.rejects(submit, /submission failed/);
  assert.deepEqual(events, []); assert.equal(store.get("1")?.activeSessionId, "old-1");
});

for (const failure of ["reject", "wrong-id", "disconnect"] as const) test(`silent warmup failure (${failure}) leaves recovery to the next submit`, async t => {
  const { manager, client, store, closed, events, prompts, queues, disconnect } = setup(t);
  const saved = store.get("1"), attempts: Array<boolean | undefined> = [];
  client.resumeSession = async (id, _cwd, options) => {
    attempts.push(options?.requireExisting);
    if (attempts.length === 1) {
      if (failure === "wrong-id") return { sessionId: "unexpected", configOptions: [] };
      if (failure === "disconnect") disconnect();
      throw Error("resume failed");
    }
    return { sessionId: id, configOptions: [] };
  };
  manager.warmupSession("1"); await flush(); // Deliberately do not attach a rejection handler to the job.
  assert.deepEqual(events, []); assert.deepEqual(store.get("1"), saved); assert.ok(!manager.snapshot("1").loaded);
  assert.deepEqual(closed, failure === "wrong-id" ? ["unexpected"] : []);
  assert.equal(queues.size, 0); assert.equal(manager["warmupJobs"].size, 0);
  await manager.submitBatch("1", batch);
  assert.deepEqual(attempts, [true, undefined]); assert.equal(prompts[0]?.id, "old-1");
});
