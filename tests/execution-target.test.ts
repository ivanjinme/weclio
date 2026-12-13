import { AgyProviders } from "../src/backend/agy/providers.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AGENT_BACKENDS, BackendRpcError, capabilitiesFor, type AcpConfigOption, type AgentBackend,
  type AgentBackendKind, type PermissionOutcome, type PromptResult, type SessionOpenOptions } from "../src/backend/types.js";
import { backendCli, checkTaskBackendVersion } from "../src/backend/registry.js";
import { SessionManager, type BridgeEvent, type IsolatedTaskOptions } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { resolveExecutionIdentity } from "../src/bridge/session/execution-target.js";
import { parseBackgroundTask } from "../src/telegram/busy-ui.js";
import { temp, until } from "./helpers.js";

test("Pi rejects a whitespace-only model name after the provider separator", () => {
  assert.throws(() => resolveExecutionIdentity({ model: "openai/   " }, "pi"), { kind: "unsupported_model" });
});

function option(id: string, currentValue: string, ...values: string[]): AcpConfigOption {
  return { id, name: id, type: "select", currentValue, options: values.map(value => ({ value, name: value })) };
}
function backend(kind: AgentBackendKind) {
  const prompt = Promise.withResolvers<PromptResult>(), replies: PermissionOutcome[] = [];
  const calls: string[] = [], opens: SessionOpenOptions[] = [];
  let update!: Parameters<AgentBackend["onSessionUpdate"]>[0], permission!: Parameters<AgentBackend["onPermissionRequest"]>[0];
  let disconnect!: Parameters<AgentBackend["onDisconnect"]>[0], withdraw!: Parameters<NonNullable<AgentBackend["onRequestCancelled"]>>[0];
  let subscriptions = 0;
  const subscribe = () => { subscriptions++; return () => { subscriptions--; }; };
  const model = kind === "pi" ? "small/local" : "local";
  const native = { provider: "small", id: "local" };
  let current = { provider: "old", id: "old" };
  let menu = [option("model", "old", "old", model), option("thought_level", "high", "high")];
  const client: AgentBackend = {
    capabilities: capabilitiesFor(kind), ensureConnected: async () => {},
    newSession: async (_cwd, opts) => {
      opens.push(opts!);
      if (opts?.interactive && opts.approvalMode) menu.push(option("mode", opts.approvalMode, opts.approvalMode));
      return { sessionId: "same", configOptions: menu };
    },
    listSessions: async () => [], resumeSession: async () => assert.fail(), forceReset: async () => assert.fail(),
    getModelSnapshot: () => ({ current, available: [native] }),
    setConfigOption: async (_id, key, value) => {
      if (key === "model" && value === model) current = native;
      calls.push(`${key}:${value}`);
      const mode = menu.find(o => o.id === "mode");
      if (key === "model") menu = [option(key, value, value), option("thought_level", "", "low")];
      else menu = [menu[0]!, option(key, value, value)];
      if (mode && key !== "mode") menu.push(mode);
      return menu;
    },
    prompt: () => { calls.push("prompt"); return { rpcId: 1, promise: prompt.promise }; },
    cancel: async id => { calls.push(`cancel:${id}`); }, closeSession: async id => { calls.push(`close:${id}`); },
    dispose: async () => { calls.push("dispose"); }, respondElicitation: async () => {},
    respondPermission: async (_, outcome) => { replies.push(outcome); },
    onSessionUpdate: f => { update = f; return subscribe(); }, onPermissionRequest: f => { permission = f; return subscribe(); },
    onElicitationRequest: subscribe, onDisconnect: f => { disconnect = f; return subscribe(); },
    onRequestCancelled: f => { withdraw = f; return subscribe(); },
  };
  return { client, calls, opens, replies, model, subscriptions: () => subscriptions,
    send: (text: string) => update("same", { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    ask: () => permission({ sessionId: "same", rpcId: 9, toolCall: { title: "write", kind: "edit", rawInput: { path: ".env" } },
      options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] }),
    withdraw: () => withdraw("same", 9), disconnect: (reason = "lost") => disconnect(reason),
    finish: () => prompt.resolve({ stopReason: "end_turn" }), reject: prompt.reject };
}
function fixture(t: TestContext, checkVersion?: (kind: AgentBackendKind) => Promise<string>) {
  const root = temp(t), cwd = join(root, "work"), stateFile = join(root, "state/state.json"); mkdirSync(cwd);
  const main = backend("agy"), api = backend("agy"), fresh: ReturnType<typeof backend>[] = [], events: BridgeEvent[] = [];
  const store = new StateStore(stateFile);
  Object.assign(main.client, { providerControl: new AgyProviders(main.client, () => api.client) });
  const manager = new SessionManager(main.client, store, { defaultCwd: cwd, allowedCwdRoots: [root], stateFile,
    cancelTimeoutMs: 100, quietNoticeMs: 0, historyArchiveEnabled: false, geminiFallbackApiKey: "offline" },
    target => { const instance = backend(target.backend); fresh.push(instance); return instance.client; }, checkVersion);
  manager.onEvent(e => events.push(e));
  const options: IsolatedTaskOptions = { id: "daily", name: "daily", cwd, mode: "full", prompt: "job", timeoutSeconds: 20, source: "scheduled" };
  t.after(() => manager.dispose());
  return { main, api, manager, fresh, events, options, store };
}

test("task version admission coalesces probes and caches only successful (kind, binary) pairs", async t => {
  const gate = Promise.withResolvers<string>(), calls: string[] = [];
  for (const kind of ["codex", "pi"] as const) t.mock.method(backendCli[kind], "checkVersion", (binary: string) => {
    calls.push(kind + ":" + binary);
    return gate.promise;
  });
  const p = checkTaskBackendVersion("codex", "one"), q = checkTaskBackendVersion("codex", "one");
  assert.equal(p, q); assert.deepEqual(calls, ["codex:one"]);
  gate.resolve("9.0.0"); await Promise.all([p, q]);
  assert.equal(await checkTaskBackendVersion("codex", "one"), "9.0.0");
  await checkTaskBackendVersion("pi", "one"); await checkTaskBackendVersion("codex", "two");
  assert.deepEqual(calls, ["codex:one", "pi:one", "codex:two"]);
});

test("failed target check rejects Cron and bg without connecting, fallback or poisoning the primary", async t => {
  let checks = 0, outdated = true;
  const original = backendCli.codex.checkVersion;
  t.mock.method(backendCli.codex, "checkVersion", (binary: string) => {
    checks++;
    return original(binary, async () => outdated ? "codex-cli 0.0.1" : "codex-cli 9.0.0");
  });
  const h = fixture(t, kind => checkTaskBackendVersion(kind, "probe"));
  const cron = h.manager.runIsolatedTask({ ...h.options, backend: "codex" });
  h.manager.startBackgroundTask("1", "test", { backend: "codex" });
  const opens = h.fresh.map(c => t.mock.method(c.client, "ensureConnected"));
  assert.equal((await cron).errorKind, "backend_version_check_failed");
  await until(() => h.events.some(e => e.kind === "bg-done"));
  assert.ok(h.events.some(e => e.kind === "bg-done" && e.result.errorKind === "backend_version_check_failed"));
  assert.equal(checks, 1); assert.ok(opens.every(m => m.mock.callCount() === 0));
  assert.deepEqual(h.main.calls, []); assert.ok(h.fresh.every(c => c.subscriptions() === 0));
  const main = h.manager.runIsolatedTask(h.options);
  await until(() => h.main.calls.includes("prompt")); h.main.finish();
  assert.equal((await main).status, "ok"); assert.equal(checks, 1);
  outdated = false;
  const retry = h.manager.runIsolatedTask({ ...h.options, backend: "codex" });
  const fresh = h.fresh.at(-1)!;
  await until(() => fresh.calls.includes("prompt")); fresh.finish();
  assert.equal((await retry).status, "ok"); assert.equal(checks, 2);
});

test("same native IDs on four clients route text, approval, disconnect and cancellation independently", async t => {
  const h = fixture(t), controller = new AbortController();
  const running = AGENT_BACKENDS.map(kind => h.manager.runIsolatedTask({ ...h.options, backend: kind,
    ...(kind === "pi" ? { model: "small/local", signal: controller.signal } : {}) }));
  assert.equal(h.fresh.length, AGENT_BACKENDS.length);
  await until(() => h.fresh.every(c => c.calls.includes("prompt")));
  for (const c of h.fresh) {
    c.send(c.client.capabilities.kind); c.ask();
    const guarded = c.client.capabilities.approval === "guarded";
    assert.equal(c.opens[0]?.approvalMode, guarded ? "plan" : "auto");
    assert.equal(c.replies[0]?.outcome, guarded ? "cancelled" : "selected");
  }
  controller.abort(); h.fresh.find(c => c.client.capabilities.kind === "codex")!.disconnect("authentication_required");
  for (const c of h.fresh) c.finish();
  const results = await Promise.all(running);
  for (const [i, c] of h.fresh.entries()) {
    const kind = c.client.capabilities.kind, result = results[i]!;
    assert.equal(result.text, kind);
    assert.equal(result.status, kind === "pi" ? "cancelled" : kind === "codex" ? "error" : "ok");
    if (kind === "codex") assert.equal(result.errorKind, "authentication_required");
    assert.equal(c.calls.includes("cancel:same"), kind === "pi" || kind === "codex");
    assert.deepEqual(c.calls.slice(-2), ["close:same", "dispose"]); assert.equal(c.subscriptions(), 0);
  }
  assert.deepEqual(h.main.calls, []);
});

test("unbound scheduled Pi requests cannot bypass the scheduler via direct isolated execution", async t => {
  const h = fixture(t);
  const result = await h.manager.runIsolatedTask({ ...h.options, backend: "pi" });
  assert.equal(result.errorKind, "provider_unavailable");
  assert.equal(h.fresh.length, 0);
});

test("an ownerless foreground card cannot authorize the currently active client", async t => {
  const h = fixture(t);
  h.manager["approvals"].set("stale", { token: "stale", chatId: "1", sessionId: "same", text: "", request: {
    sessionId: "same", rpcId: 1, toolCall: { rawInput: {} }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } });
  assert.equal(await h.manager.approve("1", "stale", 0), false);
  assert.equal(h.main.replies.length, 0);
});

test("foreground switches in both directions leave background permissions on their owner", async t => {
  const h = fixture(t), first = h.manager.startBackgroundTask("1", "subscription");
  await until(() => h.main.calls.includes("prompt")); h.main.ask();
  await h.manager.switchProvider("gemini_api");
  const second = h.manager.startBackgroundTask("1", "API");
  await until(() => h.api.calls.includes("prompt")); h.api.ask();
  const approval = (id: string) => h.events.findLast(e => e.kind === "approval" && e.approval.bgTaskId === id);
  const a = approval(first.id), b = approval(second.id); assert.ok(a?.kind === "approval" && b?.kind === "approval");
  h.api.withdraw(); assert.equal(await h.manager.approve("1", b.approval.token, 0), false);
  assert.equal(await h.manager.approve("1", a.approval.token, 0), true);
  assert.equal(h.main.replies[0]?.outcome, "selected"); assert.equal(h.api.replies.length, 0);
  h.api.ask(); await h.manager.switchProvider("subscription"); assert.ok(!h.api.calls.includes("dispose"));
  const next = approval(second.id); assert.ok(next?.kind === "approval");
  assert.equal(await h.manager.approve("1", next.approval.token, 0), true);
  assert.equal(h.api.replies.at(-1)?.outcome, "selected");
  h.api.ask(); h.manager.cancelBackgroundTask("1", second.id);
  await until(() => h.api.calls.includes("dispose"));
  assert.equal(h.api.replies.at(-1)?.outcome, "cancelled"); assert.ok(h.api.calls.includes("cancel:same"));
  assert.ok(!h.main.calls.includes("cancel:same")); h.main.finish();
  await until(() => h.manager.listBackgroundTasks("1").length === 0);
});

for (const kind of AGENT_BACKENDS) test(`${kind}: explicit constraints use refreshed effort menu and fail closed`, async t => {
  const h = fixture(t), opts = { ...h.options, backend: kind, ...(kind === "pi" ? { provider: "small" } : {}) };
  for (const [model, effort, error] of [["other", "low", "unsupported_model"], ["local", "high", "unsupported_effort"]] as const) {
    const result = await h.manager.runIsolatedTask({ ...opts, model, effort });
    assert.equal(result.status, "error"); assert.equal(result.errorKind, error);
    assert.ok(!h.fresh.at(-1)!.calls.includes("prompt")); assert.equal(h.fresh.at(-1)!.subscriptions(), 0);
  }
  const run = h.manager.runIsolatedTask({ ...opts, model: "local", effort: "low" });
  const c = h.fresh.at(-1)!; await until(() => c.calls.includes("prompt"));
  assert.deepEqual(c.calls, [`model:${c.model}`, "thought_level:low", "prompt"]);
  c.reject(BackendRpcError.from(401, "private diagnostic"));
  const result = await run; assert.equal(result.errorKind, "authentication_required");
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
});

test("a fresh session cannot silently ignore a selected model or cross an inherited Pi provider boundary", async t => {
  const h = fixture(t);
  const stale = h.manager.runIsolatedTask({ ...h.options, backend: "codex", model: "local" });
  const c = h.fresh[0]!;
  c.client.setConfigOption = async () => [option("model", "old", "old", "local")];
  assert.equal((await stale).errorKind, "unsupported_model");
  assert.ok(!c.calls.includes("prompt"));
  const drift = await h.manager.runIsolatedTask({ ...h.options, backend: "pi", provider: "remote",
    backendDefaults: { model: "remote/missing" } });
  assert.equal(drift.errorKind, "provider_unavailable");
  assert.ok(!h.fresh[1]!.calls.includes("prompt"));
});

for (const reason of ["cancelled", "timeout"] as const) test(`late configuration authentication cannot replace ${reason}`, async t => {
  const h = fixture(t), controller = new AbortController(), pending = Promise.withResolvers<AcpConfigOption[]>();
  const configuring = Promise.withResolvers<void>();
  const task = h.manager.runIsolatedTask({ ...h.options, backend: "claude", model: "local",
    timeoutSeconds: reason === "timeout" ? 0.05 : 5, signal: controller.signal });
  const child = h.fresh[0]!;
  child.client.setConfigOption = () => { configuring.resolve(); return pending.promise; };
  child.client.cancel = async () => {
    child.disconnect("authentication_required");
    pending.reject(BackendRpcError.from(401, "late"));
  };
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await configuring.promise;
    if (reason === "cancelled") controller.abort();
    const result = await task;
    assert.equal(result.status, reason);
    assert.equal(result.errorKind, reason === "timeout" ? "timeout" : undefined);
    assert.ok(!child.calls.includes("prompt"));
  } finally { clearInterval(keepAlive); }
});

test("startup authentication failure stays structured and releases all dedicated subscriptions", async t => {
  const h = fixture(t);
  const run = h.manager.runIsolatedTask({ ...h.options, backend: "claude" });
  const c = h.fresh[0]!;
  c.client.ensureConnected = async () => { throw BackendRpcError.from(-1, "not logged in"); };
  assert.equal((await run).errorKind, "authentication_required");
  assert.deepEqual(c.calls, ["dispose"]); assert.equal(c.subscriptions(), 0);
});

test("inherited preferences may degrade, explicit /bg target flags never become task text", async t => {
  const h = fixture(t);
  h.store.set("1", { defaultCwd: h.options.cwd, preferredModel: "not-installed", updatedAt: new Date().toISOString() });
  h.manager.startBackgroundTask("1", "normal"); await until(() => h.main.calls.includes("prompt")); h.main.finish();
  const parsed = parseBackgroundTask("--backend pi --provider small --model local --effort low -- inspect");
  assert.deepEqual(parsed, { task: "inspect", selection: { backend: "pi", provider: "small", model: "local", effort: "low" } });
  assert.equal(parseBackgroundTask("--backend typo run"), undefined);
  const info = h.manager.startBackgroundTask("1", parsed.task, parsed.selection);
  await until(() => h.fresh[0]?.calls.includes("prompt")); h.fresh[0]!.finish();
  await until(() => h.manager.listBackgroundTasks("1").length === 0);
  assert.ok(h.events.some(e => e.kind === "bg-done" && e.task.id === info.id && e.result.status === "ok"));
});
