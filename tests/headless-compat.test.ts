import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKEND_CAPABILITY_MATRIX, SessionManager, StateStore, UiError, UiErrorCode, type AcpConfigOption, type AgentBackend,
  type BackendCapabilities, type SessionManagerOptions } from "../src/core-runtime.js";
import { temp } from "./fixture-helpers.js";
import { piSetup } from "./pi-helpers.js";
import { idleClock } from "./hibernation-helpers.js";

const current = { provider: "openai", id: "gpt-4o" };
const alternate = { provider: "openai", id: "family/mini" };
const foreign = { provider: "openrouter", id: "other" };
const available = [current, alternate, foreign];
const label = (model: typeof current) => model.provider + "/" + model.id;

// Construct a v2.4-style client through the public surface, without native adapter classes.
function headless(t: TestContext, capabilities: BackendCapabilities, overrides: Partial<AgentBackend> = {},
  options: Partial<SessionManagerOptions> = {}, root = temp(t)) {
  const cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd, { recursive: true });
  const prompts: string[] = [], changes: string[] = [], closed: string[] = [];
  let next = 0;
  const client: AgentBackend = {
    capabilities, ensureConnected: async () => {},
    newSession: async (_, opts) => ({ sessionId: String(++next), configOptions: [
      { id: "model", name: "Model", type: "select", currentValue: label(current),
        options: available.map(m => ({ value: label(m), name: m.id })) },
      { id: "mode", name: "Mode", type: "select", currentValue: opts?.approvalMode ?? "default", options: [] },
    ] }),
    resumeSession: async () => assert.fail("unexpected resume"),
    closeSession: async id => { closed.push(id); }, listSessions: async () => [],
    setConfigOption: async (_, id, value) => {
      changes.push(value);
      return [{ id, name: id, type: "select", currentValue: value, options: [] },
        { id: "mode", name: "Mode", type: "select", currentValue: "plan", options: [] }];
    },
    prompt: (_, text, opts) => {
      prompts.push(String(text)); opts?.onSent?.();
      return { rpcId: prompts.length, promise: Promise.resolve({ stopReason: "end_turn" }) };
    },
    cancel: async () => {}, respondPermission: async () => {}, respondElicitation: async () => {},
    onSessionUpdate: () => () => {}, onPermissionRequest: () => () => {}, onElicitationRequest: () => () => {},
    onDisconnect: () => () => {}, forceReset: async () => {}, dispose: async () => {}, ...overrides,
  };
  const store = new StateStore(stateFile);
  const manager = new SessionManager(client, store, { defaultCwd: cwd, allowedCwdRoots: [root], stateFile,
    cancelTimeoutMs: 100, quietNoticeMs: 0, channel: "headless", ...options });
  t.after(() => manager.dispose());
  const run = (cronModel?: string) => manager.runIsolatedTask({ id: "job", name: "job", chatKey: "1", cronModel,
    cwd, mode: "plan", prompt: "inspect", timeoutSeconds: 5, source: "scheduled" });
  return { client, manager, store, cwd, prompts, changes, closed, run };
}

const pi: BackendCapabilities = { kind: "pi", security: BACKEND_CAPABILITY_MATRIX.pi, steer: true, usageQuery: "session_stats",
  cancelResetScope: "session", listSessionsScope: "all", approval: "explicit" };

test("v2.4 Pi snapshots scope cold and live menus and reject foreign scheduled models", async t => {
  const h = headless(t, pi, { getModelSnapshot: () => ({ current, available }) });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(current), updatedAt: new Date().toISOString() });
  const menu = () => h.manager.listSubscriptionModelOptions("1");
  const cold = await menu();
  const run = await h.run(label(foreign));
  assert.equal(run.errorKind, "provider_unavailable");
  assert.deepEqual(cold?.models.map(m => m.value), [label(current), label(alternate)]);
  assert.equal(cold?.provider, "openai");
  await h.manager.ensureSession("1");
  assert.deepEqual((await menu())?.models, cold?.models);
  assert.equal(await h.manager.listSubscriptionModelOptions("1", { model: label(foreign) }), undefined);
  assert.deepEqual(h.changes, []);
  assert.deepEqual(h.prompts, []);
});

for (const key of ["resolveModelSelection", "getModelSnapshot"] as const) test("Pi rejects a throwing " + key + " getter", async t => {
  const h = headless(t, pi, { getModelSnapshot: () => ({ current, available }) });
  Object.defineProperty(h.client, key, { get() { throw new Error("unreadable capability"); } });
  assert.equal(await h.manager.listSubscriptionModelOptions("1"), undefined);
  assert.equal((await h.run()).errorKind, "provider_unavailable");
  assert.deepEqual(h.prompts, []);
});

const simple = { provider: "alpha", id: "beta/family/4" };
const nested = { provider: "alpha/beta", id: "family/4" };
// Both catalogs expose the same flat labels, but different wire identities.
function snapshotCatalog(t: TestContext, root: string, model: typeof current, liveRebound = false) {
  const initial = { provider: "alpha", id: "default" };
  const catalog = (m: typeof current) => [initial, m, { ...m, id: m.id.replace("4", "5") }];
  const models = catalog(model);
  const isolated = liveRebound ? catalog(nested) : model === simple ? models.slice(1) : models;
  const sessions = new Map<string, { model: typeof current; available: typeof models; mode: string }>();
  const options = (id: string): AcpConfigOption[] => [
    { id: "model", name: "Model", type: "select", currentValue: label(sessions.get(id)!.model),
      options: sessions.get(id)!.available.map(m => ({ value: label(m), name: m.id })) },
    { id: "mode", name: "Mode", type: "select", currentValue: sessions.get(id)!.mode, options: [] },
  ];
  return headless(t, pi, {
    newSession: async (_, opts) => {
      const sessionId = "session-" + sessions.size;
      const available = opts?.ephemeral ? isolated : models;
      sessions.set(sessionId, { model: available[0]!, available, mode: opts?.approvalMode ?? "default" });
      return { sessionId, configOptions: options(sessionId) };
    },
    setConfigOption: async (id, key, value) => {
      assert.equal(key, "model");
      const session = sessions.get(id)!;
      session.model = session.available.find(m => label(m) === value)!;
      return options(id);
    },
    getModelSnapshot: id => {
      const { model, available } = sessions.get(id)!;
      return { current: liveRebound && model === simple ? nested : model, available };
    },
  }, {}, root);
}

for (const kind of ["native Pi", "v2.4 snapshots"] as const) {
  const open = (t: TestContext, root: string, model: typeof current) => kind === "native Pi"
    ? piSetup(t, { env: { PI_FIXTURE_MODE: model === nested ? "catalog-nested" : "catalog-simple" } }, root)
    : snapshotCatalog(t, root, model);
  const run = (h: ReturnType<typeof open>, cronModel?: string) => h.manager.runIsolatedTask({
    id: "daily", name: "daily", chatKey: "1", cronModel, cwd: h.cwd, mode: "plan", prompt: "inspect", timeoutSeconds: 5, source: "scheduled",
  });

  test(kind + ": a rejected live provider rebound cannot supply a menu or Cron identity", async t => {
    const h = kind === "native Pi"
      ? piSetup(t, { env: { PI_FIXTURE_MODE: "catalog-live-rebound" } })
      : snapshotCatalog(t, temp(t), simple, true);
    const saved = "alpha/beta/family/5";
    await h.manager.setConfig("1", "model", saved);
    await assert.rejects(h.manager.setConfig("1", "model", label(simple)), { code: UiErrorCode.UnsupportedOption });
    const { state, options } = h.manager.snapshot("1");
    assert.equal(state.preferredModel, saved);
    assert.equal(state.preferredModelProvider, simple.provider);
    assert.equal(options.find(o => o.id === "model")?.currentValue, label(simple));
    const snapshot = h.client.getModelSnapshot!(state.activeSessionId!);
    assert.deepEqual(snapshot.current, nested);
    assert.ok(snapshot.available.some(m => m.provider === simple.provider && m.id === simple.id));
    assert.ok(!snapshot.available.some(m => m.provider === nested.provider));

    const prompt = t.mock.method(h.client, "prompt"), change = t.mock.method(h.client, "setConfigOption");
    const start = t.mock.method(h.client, "newSession");
    const offset = "sent" in h ? h.sent().length : 0;
    const menu = await h.manager.listSubscriptionModelOptions("1");
    const runs = [await run(h), await run(h, saved)];
    assert.deepEqual({ menu, runs: runs.map(r => [r.status, r.errorKind]), changes: change.mock.callCount(),
      prompts: prompt.mock.callCount(), starts: start.mock.callCount() }, {
      menu: undefined, runs: [["error", "provider_unavailable"], ["error", "provider_unavailable"]],
      changes: 0, prompts: 0, starts: 0,
    });
    if ("sent" in h) assert.deepEqual(h.sent().slice(offset).filter(r => r.type === "set_model" || r.type === "prompt"), []);
  });

  async function rejectRebound(t: TestContext, root: string, saved: string, override: string) {
    const h = open(t, root, simple);
    assert.equal(h.store.get("1")?.preferredModel, saved);
    assert.equal(h.store.get("1")?.preferredModelProvider, nested.provider);
    const prompt = t.mock.method(h.client, "prompt"), change = t.mock.method(h.client, "setConfigOption");
    const menu = await h.manager.listSubscriptionModelOptions("1");
    const runs = [await run(h), await run(h, override)];
    assert.deepEqual(runs.map(r => [r.status, r.errorKind]), [["error", "provider_unavailable"], ["error", "provider_unavailable"]]);
    assert.equal(menu, undefined);
    await h.manager.newSession("1");
    assert.equal(h.manager.snapshot("1").options.find(o => o.id === "model")?.currentValue, "alpha/default");
    assert.equal(prompt.mock.callCount(), 0);
    assert.equal(change.mock.callCount(), 0);
  }

  test(kind + ": cold Cron rejects a shorter provider prefix after restart", async t => {
    const root = temp(t), first = open(t, root, nested);
    await first.manager.setConfig("1", "model", label(nested));
    await first.manager.dispose();
    await rejectRebound(t, root, label(nested), "alpha/beta/family/5");
  });

  for (const failure of ["ignore", "missing", "unreadable"]) {
    test(kind + ": unconfirmed model switch preserves the verified pair across restart: " + failure, async t => {
      const root = temp(t), saved = "alpha/beta/family/5", requested = label(nested);
      const first = kind === "native Pi"
        ? piSetup(t, { env: { PI_FIXTURE_MODE: "catalog-nested-" + failure } }, root)
        : snapshotCatalog(t, root, nested);
      await first.manager.setConfig("1", "model", saved);
      const before = readFileSync(first.store.file);
      const sessionId = first.manager.snapshot("1").state.activeSessionId!;
      const prior = first.client.getModelSnapshot!(sessionId);
      if (failure === "unreadable") {
        const key = kind === "native Pi" ? "resolveModelSelection" : "getModelSnapshot";
        t.mock.method(first.client, key, () => { throw new Error("native state unavailable"); });
      } else if (kind === "v2.4 snapshots") {
        t.mock.method(first.client, "getModelSnapshot", () => failure === "ignore" ? prior : { available: prior.available });
      }
      const change = t.mock.method(first.client, "setConfigOption");
      await assert.rejects(first.manager.setConfig("1", "model", requested),
        (error: unknown) => error instanceof UiError && error.code === UiErrorCode.UnsupportedOption);
      assert.equal(change.mock.callCount(), 1);
      const state = first.manager.snapshot("1").state;
      assert.equal(state.preferredModel, saved);
      assert.equal(state.preferredModelProvider, nested.provider);
      assert.deepEqual(readFileSync(first.store.file), before);
      await first.manager.dispose();
      await rejectRebound(t, root, saved, requested);
    });
  }

  test(kind + ": /new skips a rebound model and Cron stays on the safe live default", async t => {
    const root = temp(t), first = open(t, root, simple);
    await first.manager.setConfig("1", "model", label(simple));
    await first.manager.dispose();

    const h = open(t, root, nested);
    assert.equal(h.store.get("1")?.preferredModelProvider, simple.provider);
    const change = t.mock.method(h.client, "setConfigOption");
    const prompts: string[] = [], prompt = h.client.prompt.bind(h.client);
    t.mock.method(h.client, "prompt", (...args: Parameters<AgentBackend["prompt"]>) => {
      prompts.push(h.client.getModelSnapshot!(args[0]).current!.provider);
      return prompt(...args);
    });
    await h.manager.newSession("1");
    const session = h.manager.snapshot("1").state.activeSessionId!;
    assert.equal(label(h.client.getModelSnapshot!(session).current!), "alpha/default");
    assert.equal((await h.manager.listSubscriptionModelOptions("1"))?.provider, "alpha");
    assert.equal((await run(h)).status, "ok");
    assert.equal((await run(h, "alpha/beta/family/5")).errorKind, "provider_unavailable");
    assert.equal(change.mock.callCount(), 0);
    assert.deepEqual(prompts, ["alpha"]);
  });

  test(kind + ": exact nested provider survives hibernation, restart and /new", async t => {
    const root = temp(t), first = open(t, root, nested);
    const idle = idleClock(first.manager);
    await first.manager.setConfig("1", "model", label(nested));
    const disk = JSON.parse(readFileSync(first.store.file, "utf8"));
    assert.equal(disk.version, 1);
    assert.equal(disk.chats["1"].preferredModel, label(nested));
    assert.equal(disk.chats["1"].preferredModelProvider, nested.provider);
    await idle();
    assert.equal(first.manager.snapshot("1").sessionStatus, "hibernated");
    assert.equal((await first.manager.listSubscriptionModelOptions("1"))?.provider, nested.provider);
    await first.manager.dispose();

    const h = open(t, root, nested);
    assert.equal((await h.manager.listSubscriptionModelOptions("1"))?.provider, nested.provider);
    assert.equal((await run(h, "family/5")).status, "ok");
    await h.manager.newSession("1");
    const id = h.manager.snapshot("1").state.activeSessionId!;
    assert.deepEqual(h.client.getModelSnapshot!(id).current, nested);
    const child = h.manager.snapshot("1:7").state;
    assert.equal(child.preferredModel, label(nested));
    assert.equal(child.preferredModelProvider, nested.provider);
    assert.equal(child.activeSessionId, undefined);
  });
}

test("v1 preferences without a native provider cannot replay a nested provider on /new", async t => {
  const h = snapshotCatalog(t, temp(t), nested);
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(nested), updatedAt: new Date().toISOString() });
  const change = t.mock.method(h.client, "setConfigOption");
  await h.manager.newSession("1");
  assert.equal(change.mock.callCount(), 0);
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "model")?.currentValue, "alpha/default");
  assert.equal(h.store.get("1")?.preferredModelProvider, undefined);
});

test("an unscoped backend saves a model and clears an unrelated native provider", async t => {
  const h = headless(t, { ...pi, kind: "agy" });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(current), preferredModelProvider: current.provider,
    updatedAt: new Date().toISOString() });
  await h.manager.setConfig("1", "model", label(foreign));
  const reloaded = new StateStore(h.store.file).get("1");
  assert.equal(reloaded?.preferredModel, label(foreign));
  assert.equal(reloaded?.preferredModelProvider, undefined);
});

test("a matching model label cannot override a native provider mismatch", async t => {
  const value = label(foreign);
  const h = headless(t, pi, { resolveModelSelection: () => ({ provider: foreign.provider, sameProvider: false,
    currentModel: value, models: new Map([[value, foreign.id]]) }) });
  await assert.rejects(h.manager.setConfig("1", "model", value), { code: UiErrorCode.UnsupportedOption });
  assert.equal(h.store.get("1")?.preferredModel, undefined);
});

for (const scenario of ["unreadable", "mismatch", "not in catalog"]) {
  test("Pi rejects an unconfirmed model without creating a preference: " + scenario, async t => {
    const h = headless(t, pi, { getModelSnapshot: () => {
      if (scenario === "unreadable") throw new Error("no snapshot");
      return scenario === "mismatch" ? { current, available } : { current: foreign, available: [current] };
    } });
    await assert.rejects(h.manager.setConfig("1", "model", label(foreign)), { code: UiErrorCode.UnsupportedOption });
    const reloaded = new StateStore(h.store.file).get("1");
    assert.equal(reloaded?.preferredModel, undefined);
    assert.equal(reloaded?.preferredModelProvider, undefined);
  });
}

for (const { scenario, main, target, live, blocked } of [
  { scenario: "live nested provider", main: nested, target: nested, live: true, blocked: false },
  { scenario: "cold ambiguous preference", main: simple, target: nested, live: false, blocked: true },
  { scenario: "longer provider prefix", main: simple, target: nested, live: true, blocked: true },
  { scenario: "shorter provider prefix", main: nested, target: simple, live: true, blocked: true },
  { scenario: "cold local ID with slashes", main: simple, target: simple, live: false, blocked: false },
  { scenario: "native default", main: undefined, target: nested, live: false, blocked: false },
]) {
  test("v2.4 Pi keeps native identities across sessions: " + scenario, async t => {
    const other = { provider: target.provider, id: "family/5" };
    let next = 0;
    const h = headless(t, pi, {
      newSession: async (_, options) => ({
        sessionId: options?.ephemeral ? "job-" + ++next : "main",
        configOptions: [
          { id: "model", name: "Model", type: "select", currentValue: label(main ?? target),
            options: (options?.ephemeral ? [target, other] : [main ?? target]).map(m => ({ value: label(m), name: m.id })) },
          { id: "mode", name: "Mode", type: "select", currentValue: options?.approvalMode ?? "default", options: [] },
        ],
      }),
      getModelSnapshot: id => id === "main" && main ? { current: main, available: [main] }
        : { current: h.changes.length ? other : target, available: [target, other] },
    });
    if (main) h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(main), updatedAt: new Date().toISOString() });
    if (live) await h.manager.ensureSession("1");
    const menu = await h.manager.listSubscriptionModelOptions("1");
    const runs = [await h.run(), await h.run(label(other))];
    if (blocked) {
      assert.deepEqual(runs.map(r => r.errorKind), ["provider_unavailable", "provider_unavailable"]);
      assert.equal(menu?.provider, live ? main?.provider : undefined);
      assert.equal(await h.manager.listSubscriptionModelOptions("1", { model: label(other) }), undefined);
      assert.deepEqual(h.changes, []);
      assert.deepEqual(h.prompts, []);
    } else {
      assert.equal(menu?.provider, target.provider);
      assert.deepEqual(runs.map(r => r.status), ["ok", "ok"]);
      assert.deepEqual(h.changes, [label(other)]);
      assert.equal(h.prompts.length, 2);
    }
  });
}

for (const { reason, invalid } of [
  { reason: "stale options", invalid: { currentModel: label(alternate) } },
  { reason: "wrong provider", invalid: { sameProvider: false } },
  { reason: "missing current model", invalid: { currentModel: undefined } },
]) {
  test("live model inheritance rejects " + reason + " before consulting another session", async t => {
    const valid = { provider: current.provider, sameProvider: true, currentModel: label(current),
      models: new Map([current, alternate].map(m => [label(m), m.id])) };
    const resolve = t.mock.fn((id: string) => id === "1" ? { ...valid, ...invalid } : valid);
    const h = headless(t, pi, { resolveModelSelection: resolve });
    await h.manager.ensureSession("1");
    await h.manager.ensureSession("2");
    resolve.mock.resetCalls();
    assert.equal(await h.manager.listSubscriptionModelOptions("1"), undefined);
    assert.equal((await h.run()).errorKind, "provider_unavailable");
    assert.deepEqual(resolve.mock.calls.map(call => call.arguments[0]), ["1", "1"]);
    assert.deepEqual(h.changes, []);
    assert.deepEqual(h.prompts, []);
  });
}

test("a missing live Pi identity cannot be replaced by a temporary session's provider", async t => {
  const h = headless(t, pi, { getModelSnapshot: id => {
    if (id === "1") throw new Error("live session is gone");
    return { current, available };
  } });
  await h.manager.ensureSession("1");
  assert.equal(await h.manager.listSubscriptionModelOptions("1"), undefined);
  assert.equal((await h.run()).errorKind, "provider_unavailable");
  assert.deepEqual(h.prompts, []);
});

test("v2.4 Pi without a snapshot cannot fall back to unscoped config options", async t => {
  const h = headless(t, pi);
  const menu = await h.manager.listSubscriptionModelOptions("1");
  assert.equal((await h.run()).errorKind, "provider_unavailable");
  assert.equal(menu, undefined);
  assert.deepEqual(h.prompts, []);
  assert.equal(h.closed.length, 2);
});

test("v2.4 Pi fails closed on unreadable or malformed native identities", async t => {
  const h = headless(t, pi, { getModelSnapshot: () => { throw new Error("session gone"); } });
  assert.equal((await h.run()).errorKind, "provider_unavailable");
  h.client.getModelSnapshot = () => ({ current: { provider: "openai", id: "" }, available });
  assert.equal((await h.run()).errorKind, "provider_unavailable");
  assert.deepEqual(h.prompts, []);
});

test("v2.4 Pi accepts a slash-containing local ID after pinning a saved provider", async t => {
  const h = headless(t, pi, { getModelSnapshot: () => ({ current: h.changes.length ? alternate : current, available }) });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(current), updatedAt: new Date().toISOString() });
  assert.equal((await h.run(alternate.id)).status, "ok");
  assert.deepEqual(h.changes, [label(alternate)]);
  assert.equal(h.prompts.length, 1);
});

test("v2.4 Pi cannot reinterpret an expired preference even when the local ID matches", async t => {
  const routed = { provider: foreign.provider, id: label(current) };
  const h = headless(t, pi, { getModelSnapshot: () => ({ current: foreign, available: [foreign, routed] }) });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(current), updatedAt: new Date().toISOString() });
  assert.equal(await h.manager.listSubscriptionModelOptions("1"), undefined);
  assert.equal((await h.run(label(foreign))).errorKind, "provider_unavailable");
  assert.deepEqual(h.changes, []);
  assert.deepEqual(h.prompts, []);
});

test("an explicit backend refusal takes precedence over a usable legacy snapshot", async t => {
  const h = headless(t, pi, { resolveModelSelection: () => undefined, getModelSnapshot: () => ({ current, available }) });
  assert.equal(await h.manager.listSubscriptionModelOptions("1"), undefined);
  assert.equal((await h.run(label(current))).errorKind, "provider_unavailable");
  assert.deepEqual(h.prompts, []);
});

test("v2.4 Pi rechecks native provider after a successful config reply", async t => {
  const h = headless(t, pi, { getModelSnapshot: () => ({ current: h.changes.length ? foreign : current, available }) });
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: label(current), updatedAt: new Date().toISOString() });
  assert.equal((await h.run(alternate.id)).errorKind, "provider_unavailable");
  assert.deepEqual(h.changes, [label(alternate)]);
  assert.deepEqual(h.prompts, []);
});

for (const explicit of [undefined, false]) test("legacy Claude local skill indexing: " + (explicit ?? "default"), async t => {
  const h = headless(t, { kind: "claude", security: BACKEND_CAPABILITY_MATRIX.claude, steer: false, usageQuery: "session_stats", cancelResetScope: "session",
    listSessionsScope: "cwd", approval: "guarded", ...(explicit === undefined ? {} : { indexLocalSkills: explicit }) });
  assert.equal(h.manager.backendCapabilities(), h.client.capabilities);
  assert.equal(h.manager.backendCapabilities().indexLocalSkills, explicit);
  await h.manager.prompt("1", "hello");
  assert.equal((await h.run()).status, "ok");
  assert.equal(h.prompts.length, 2);
  for (const prompt of h.prompts) assert.equal(prompt.includes("refresh the skill index"), explicit ?? true);
});

class Guarded implements BackendCapabilities {
  readonly security = BACKEND_CAPABILITY_MATRIX.claude;
  readonly kind = "claude";
  readonly steer = false;
  readonly usageQuery = "session_stats";
  readonly cancelResetScope = "session";
  readonly listSessionsScope = "cwd";
  get approval(): "guarded" { return "guarded"; }
}

for (const bad of ["string", "getter"]) for (const kind of ["claude", "codex"] as const) {
  test(kind + " uses its skill indexing default for a malformed " + bad, async t => {
    const caps = Object.defineProperty({ ...new Guarded(), kind, security: BACKEND_CAPABILITY_MATRIX[kind], approval: "guarded" as const }, "indexLocalSkills",
      bad === "string" ? { value: "false" } : { get() { throw new Error("unavailable"); } });
    const h = headless(t, caps);
    await h.manager.prompt("1", "hello");
    assert.equal((await h.run()).status, "ok");
    assert.equal(h.prompts.length, 2);
    for (const prompt of h.prompts) assert.equal(prompt.includes("refresh the skill index"), kind === "claude");
  });
}

const base = new Guarded();
const guarded: Record<string, BackendCapabilities> = {
  getter: base,
  inherited: Object.create({ ...base, approval: "guarded" }),
  plain: { ...base, approval: "guarded" },
  missing: Object.create({ ...base }),
  invalid: Object.create({ ...base, approval: "other" }),
  unreadable: { ...base, get approval(): "guarded" { throw new Error("approval unavailable"); } },
};
for (const [shape, caps] of Object.entries(guarded)) for (const source of ["manual", "scheduled"] as const) {
  test("unapproved full " + source + " tasks stay read-only with " + shape + " capabilities", async t => {
    const modes: Array<string | undefined> = [], replies: unknown[] = [];
    let request!: Parameters<AgentBackend["onPermissionRequest"]>[0];
    const h = headless(t, caps, {
      onPermissionRequest: handler => { request = handler; return () => {}; },
      newSession: async (_, options) => {
        modes.push(options?.approvalMode);
        return { sessionId: "isolated", configOptions: [
          { id: "mode", name: "Mode", type: "select", currentValue: options?.approvalMode ?? "default", options: [] },
        ] };
      },
      prompt: sessionId => {
        request({ sessionId, rpcId: 1, toolCall: { toolCallId: "edit", kind: "edit", title: "Write file", rawInput: { path: "note.md" } },
          options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] });
        return { rpcId: 1, promise: Promise.resolve({ stopReason: "end_turn" }) };
      },
      respondPermission: async (_, reply) => { replies.push(reply); },
    });
    const result = await h.manager.runIsolatedTask({ id: "job", name: "job", cwd: h.cwd, mode: "full", approvedFull: false,
      prompt: "write", timeoutSeconds: 5, source });
    assert.equal(result.status, "ok");
    assert.deepEqual({ modes, replies }, { modes: ["plan"], replies: [{ outcome: "cancelled" }] });
    assert.equal(h.manager.backendCapabilities(), caps);
  });
}

for (const custom of [false, true]) test("v2.4 agy provider defaults: " + (custom ? "configured" : "builtin"), async t => {
  const h = headless(t, { kind: "agy", security: BACKEND_CAPABILITY_MATRIX.agy, steer: true, usageQuery: "quota", cancelResetScope: "transport",
    listSessionsScope: "cwd", approval: "explicit" }, { providerControl: {
    get current(): AgentBackend { return h.client; }, active: "gemini_api", available: true,
    bind() {}, switchTo: async () => {}, dispose: async () => {},
  } }, custom ? { geminiFallbackModel: "custom-model", geminiFallbackEffort: "high" } : {});
  assert.deepEqual(h.manager.providerPreferences(undefined), custom
    ? { model: "custom-model", effort: "high" } : { model: "gemini-4-neon", effort: "medium" });
  assert.deepEqual(h.manager.providerPreferences(undefined, "subscription"), { model: undefined, effort: undefined });
  assert.deepEqual(h.manager.providerPreferences({ defaultCwd: h.cwd, updatedAt: new Date().toISOString(),
    apiPreferredModel: "saved", apiPreferredEffort: "low" }), { model: "saved", effort: "low" });
});
