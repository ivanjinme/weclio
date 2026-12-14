import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, StateStore, type AgentBackend, type BackendCapabilities, type SessionManagerOptions } from "../src/core-runtime.js";
import { temp } from "./helpers.js";

const current = { provider: "openai", id: "gpt-4o" };
const alternate = { provider: "openai", id: "family/mini" };
const foreign = { provider: "openrouter", id: "other" };
const available = [current, alternate, foreign];
const label = (model: typeof current) => model.provider + "/" + model.id;

// Construct a v2.4-style client through the public surface, without native adapter classes.
function headless(t: TestContext, capabilities: BackendCapabilities, overrides: Partial<AgentBackend> = {},
  options: Partial<SessionManagerOptions> = {}) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd);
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

const pi: BackendCapabilities = { kind: "pi", steer: true, usageQuery: "session_stats",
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
  const h = headless(t, { kind: "claude", steer: false, usageQuery: "session_stats", cancelResetScope: "session",
    listSessionsScope: "cwd", approval: "guarded", ...(explicit === undefined ? {} : { indexLocalSkills: explicit }) });
  assert.equal(h.manager.backendCapabilities(), h.client.capabilities);
  assert.equal(h.manager.backendCapabilities().indexLocalSkills, explicit);
  await h.manager.prompt("1", "hello");
  assert.equal((await h.run()).status, "ok");
  assert.equal(h.prompts.length, 2);
  for (const prompt of h.prompts) assert.equal(prompt.includes("refresh the skill index"), explicit ?? true);
});

class Guarded implements BackendCapabilities {
  readonly kind = "claude";
  readonly steer = false;
  readonly usageQuery = "session_stats";
  readonly cancelResetScope = "session";
  readonly listSessionsScope = "cwd";
  get approval(): "guarded" { return "guarded"; }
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
  const h = headless(t, { kind: "agy", steer: true, usageQuery: "quota", cancelResetScope: "transport",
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
