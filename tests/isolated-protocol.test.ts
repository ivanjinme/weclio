import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { CodexAppServerClient } from "../src/backend/codex/client.js";
import { PiRpcClient } from "../src/backend/pi/rpc-client.js";
import { AGENT_BACKENDS, type AgentBackendKind, type JsonRpcMessage } from "../src/backend/types.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { approvalPayload, type CronDefaults } from "../src/bridge/cron/definition.js";
import { CronScheduler, jobDigest } from "../src/bridge/cron/scheduler.js";
import { StateStore } from "../src/bridge/state-store.js";
import { temp, until } from "./helpers.js";

// Only the external executables are replaced. Session creation, policy translation,
// RPC, configuration replay, disconnects and lease teardown use production clients.
function fixture(t: TestContext, foreground: AgentBackendKind, scenario = "normal", defaults: CronDefaults = {}) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd);
  const clients = new Map<string, ReturnType<typeof adapter>>();
  function adapter(kind: AgentBackendKind, name: string) {
    const trace = resolve(root, name + ".jsonl");
    const script = fileURLToPath(new URL(`./fixture-${kind === "agy" ? "acp" : kind}.mjs`, import.meta.url));
    const launches: Array<{ args: string[]; piMode?: string }> = [], frames: JsonRpcMessage[] = [];
    const options = { approvalMode: "auto" as const, env: { HOME: root, PI_FIXTURE_TRACE: trace, PI_FIXTURE_MODE: scenario },
      spawn: ((_bin: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
        launches.push({ args, piMode: opts?.env?.WANDA_PI_APPROVAL_MODE });
        return spawn(process.execPath, [script, ...(kind === "pi" ? [] : [trace, scenario]), ...args], opts);
      }) as typeof spawn };
    const client = kind === "codex" ? new CodexAppServerClient({ ...options, model: defaults.codexModel, effort: defaults.codexEffort })
      : kind === "claude" ? new ClaudeCodeClient({ ...options, model: defaults.claudeModel, effort: defaults.claudeEffort })
      : kind === "pi" ? new PiRpcClient({ ...options, stateFile, gracefulExitMs: 10 })
      : new RpcAcpClient(() => {
        const transport = new StdioTransport({ binary: process.execPath, args: [script], cwd });
        const send = transport.send.bind(transport);
        transport.send = frame => { frames.push(frame); return send(frame); };
        return transport;
      }, 5000);
    const rows = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    return { client, launches, frames, rows };
  }
  const main = adapter(foreground, "main"), events: BridgeEvent[] = [];
  const config = { ...defaults, defaultCwd: cwd, stateFile, allowedCwdRoots: [root], cancelTimeoutMs: 2000,
    quietNoticeMs: 0, historyArchiveEnabled: false, sessionInstructions: false };
  const manager = new SessionManager(main.client, new StateStore(stateFile), config, undefined, target => {
    const child = adapter(target.backend, target.backend);
    clients.set(target.backend, child);
    return child.client;
  });
  manager.onEvent(e => events.push(e));
  t.after(() => manager.dispose());
  return { manager, clients, events, cwd, main, config };
}

function cron(t: TestContext, h: ReturnType<typeof fixture>, piModel = "", task: { model?: string; effort?: string } = {}) {
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1,
    jobs: [{ id: "daily", cron: "* * * * *", prompt: "check", ...task }] }));
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true,
    cronMaxConcurrency: 1, piModel }, h.manager, async (_, result) => result.status);
  t.after(() => scheduler.stop());
  const view = () => scheduler.listJobs().jobs[0]!;
  const idle = () => until(() => !view().running);
  return { scheduler, view, idle };
}

for (const key of ["model", "effort"] as const) test(`Claude ${key} RPC authentication failure survives detach and session-scoped disconnect`, async t => {
  const h = fixture(t, "claude", "auth-config"), disconnects: Array<[string, string | undefined]> = [];
  h.main.client.onDisconnect((reason, id) => disconnects.push([reason, id]));
  const result = await h.manager.runIsolatedTask({ id: "daily", name: "daily", cwd: h.cwd, mode: "plan",
    source: "scheduled", prompt: "must not send", timeoutSeconds: 5, ...(key === "model" ? { model: "custom2" } : { effort: "high" }) });
  assert.equal(result.status, "error");
  assert.ok(result.sessionId);
  const rows = h.main.rows();
  assert.ok(rows.some(r => r.request?.subtype === (key === "model" ? "set_model" : "apply_flag_settings")));
  assert.ok(!rows.some(r => r.type === "user"));
  assert.equal(result.errorKind, "authentication_required");
  assert.deepEqual(disconnects, [["authentication_required", result.sessionId]]);
  assert.doesNotMatch(JSON.stringify(result), /private fixture diagnostic/);
});

for (const kind of ["codex", "claude"] as const) {
  test(`${kind}: the startup model cannot veto an inherited effort supported only by the selected model`, async t => {
    const defaults: CronDefaults = kind === "codex" ? { codexModel: "small", codexEffort: "xhigh" }
      : { claudeModel: "default", claudeEffort: "custom-effort" };
    const h = fixture(t, kind, "normal", defaults);
    const { scheduler, view, idle } = cron(t, h, "", { model: kind === "codex" ? "large" : "custom2" });
    assert.equal(scheduler.approveJob("daily", jobDigest(view())).kind, "ok");
    scheduler.tick(); await idle();
    assert.equal(view().lastExecStatus, "ok");
    const rows = h.main.rows();
    if (kind === "codex") assert.equal(rows.find(r => r.method === "turn/start").params.effort, "xhigh");
    else assert.deepEqual(rows.filter(r => r.type === "control_request").map(r => r.request.subtype === "apply_flag_settings"
      ? r.request.settings.effortLevel : r.request.subtype).slice(0, 3), ["initialize", "set_model", "custom-effort"]);
  });

  for (const preference of ["supported", "unavailable", "explicit", "native"] as const) {
    test(`${kind}: cron model switch applies ${preference} effort against the new menu on the wire`, async t => {
      const model = kind === "codex" ? "large" : "custom2";
      const inherited = kind === "codex" ? "low" : "high";
      const effort = preference === "native" ? undefined : inherited;
      const h = fixture(t, kind, preference === "supported" ? "shared-effort" : "normal",
        kind === "codex" ? { codexModel: "small", codexEffort: effort } : { claudeModel: "default", claudeEffort: effort });
      const { scheduler, view, idle } = cron(t, h, "", { model, effort: preference === "explicit" ? inherited : undefined });
      const job = view(), payload = approvalPayload(job);
      assert.equal(job.backendDefaults?.effort, preference === "explicit" ? undefined : effort);
      assert.equal(payload.effort, preference === "explicit" ? inherited : null);
      assert.equal(scheduler.approveJob("daily", jobDigest(job)).kind, "ok");
      scheduler.tick(); await idle();
      const rows = h.main.rows();
      const prompt = rows.findIndex(row => row.type === "user" || row.method === "turn/start");
      if (preference === "explicit") {
        assert.equal(view().incident?.signature, "agent:unsupported_effort");
        assert.equal(prompt, -1);
        return;
      }
      assert.equal(view().lastExecStatus, "ok");
      assert.ok(prompt >= 0);
      if (kind === "codex") {
        assert.equal(rows[prompt].params.model, model);
        assert.equal(rows[prompt].params.effort, preference === "supported" ? inherited : "high");
      } else {
        const change = rows.findIndex(row => row.request?.subtype === "set_model" && row.request.model === model);
        assert.ok(change >= 0 && change < prompt);
        const flags = rows.slice(change + 1, prompt).filter(row => row.request?.subtype === "apply_flag_settings")
          .map(row => row.request.settings.effortLevel).filter(level => level !== null);
        assert.deepEqual(flags, preference === "supported" ? [inherited] : []);
      }
    });
  }
}

for (const scenario of ["provider-collision", "provider-collision-missing", "provider-collision-ignored", "provider-collision-wrong-id"]) {
  test(`Pi ${scenario}: a joined display value cannot prove the approved provider/model pair`, async t => {
    const h = fixture(t, "pi", scenario);
    const { scheduler, view, idle } = cron(t, h, "", { model: "alpha/beta/model" });
    assert.equal(scheduler.approveJob("daily", jobDigest(view())).kind, "ok");
    assert.equal(view().approvedTarget, "pi:alpha");
    scheduler.tick(); await idle();
    const rows = h.main.rows(), changes = rows.filter(r => r.type === "set_model");
    const prompt = rows.findIndex(r => r.type === "prompt");
    if (scenario === "provider-collision-missing") {
      assert.equal(changes.length, 0);
      assert.equal(view().incident?.signature, "agent:unsupported_model");
    } else {
      assert.deepEqual(changes.map(r => [r.provider, r.modelId]), [["alpha", "beta/model"]]);
      const refresh = rows.findIndex((r, i) => i > rows.indexOf(changes[0]) && r.type === "get_state");
      assert.ok(refresh > 0);
      if (scenario === "provider-collision") {
        assert.ok(prompt > refresh);
        assert.equal(view().lastExecStatus, "ok");
        assert.equal(view().lastTarget, "pi:alpha");
        return;
      }
      assert.equal(view().incident?.signature, scenario === "provider-collision-wrong-id" ? "agent:unsupported_model" : "agent:provider_unavailable");
    }
    assert.equal(prompt, -1);
    assert.equal(view().lastTarget, undefined);
    assert.deepEqual(scheduler.quotaBackoffs(), []);
  });
}

test("Pi manual native provider alpha/beta cannot send a prompt or charge pi:alpha", async t => {
  const h = fixture(t, "pi", "provider-collision-manual"), { scheduler, view, idle } = cron(t, h);
  assert.equal(scheduler.triggerJob("daily"), "started"); await idle();
  assert.equal(view().lastTarget, undefined);
  assert.equal(scheduler.getQuotaBackoff("pi:alpha"), undefined);
  assert.deepEqual(scheduler.quotaBackoffs(), []);
  assert.equal(view().incident?.signature, "agent:provider_unavailable");
  const rows = h.main.rows();
  assert.ok(rows.some(r => r.type === "get_state"));
  assert.ok(!rows.some(r => r.type === "set_model" || r.type === "prompt"));
});

test("Pi native default is manual-only and actual get_state provider owns the failure and backoff", async t => {
  const h = fixture(t, "pi", "quota"), { scheduler, view, idle } = cron(t, h, "");
  assert.equal(scheduler.approveJob("daily", jobDigest(view())).kind, "invalid");
  scheduler.tick(); await idle(); assert.equal(h.main.launches.length, 0);
  assert.equal(scheduler.triggerJob("daily"), "started"); await idle();
  assert.equal(view().approved, false);
  assert.equal(view().lastTarget, "pi:provider-a");
  assert.equal(scheduler.getQuotaBackoff("pi:provider-a")?.reason, "rate_limited");
  assert.equal(scheduler.getQuotaBackoff("pi:subscription"), undefined);
  assert.equal(scheduler.getQuotaBackoff(), undefined);
});

test("Pi scheduled execution binds the reviewed provider through model selection and quota attribution", async t => {
  const h = fixture(t, "pi", "quota"), { scheduler, view, idle } = cron(t, h, "provider-b/two");
  assert.equal(scheduler.approveJob("daily", jobDigest(view())).kind, "ok");
  scheduler.tick(); await idle();
  assert.equal(view().approvedTarget, "pi:provider-b");
  assert.equal(view().lastTarget, view().approvedTarget);
  assert.equal(scheduler.getQuotaBackoff("pi:provider-b")?.reason, "rate_limited");
  assert.equal(scheduler.getQuotaBackoff("pi:provider-a"), undefined);
  const rows = h.main.rows();
  assert.ok(rows.some(row => row.type === "set_model" && row.provider === "provider-b"));
  assert.ok(rows.some(row => row.type === "prompt"));
});

test("Pi cannot use a different native provider after a nominally successful set_model", async t => {
  const h = fixture(t, "pi", "ignore-model"), { scheduler, view, idle } = cron(t, h, "provider-b/two");
  assert.equal(scheduler.approveJob("daily", jobDigest(view())).kind, "ok");
  scheduler.tick(); await idle();
  assert.equal(view().incident?.signature, "agent:provider_unavailable");
  assert.ok(!h.main.rows().some(row => row.type === "prompt"));
});

test("same-backend /bg retains a live non-plan mode too, rather than forcing plan for every override", async t => {
  const h = fixture(t, "codex");
  await h.manager.ensureSession("1");
  await h.manager.setConfig("1", "mode", "default");
  h.manager.startBackgroundTask("1", "inspect", { backend: "codex", provider: "subscription" });
  await until(() => !h.manager.listBackgroundTasks("1").length);
  const start = h.clients.get("codex")!.rows().find(r => r.method === "thread/start").params;
  assert.equal(start.approvalPolicy, "untrusted");
  assert.equal(start.sandbox, "danger-full-access");
});

for (const kind of AGENT_BACKENDS) for (const cross of [false, true]) {
  test(`/bg ${cross ? "cross-backend auto" : "same-backend plan"} -> ${kind} enforces plan on the wire`, async t => {
    const h = fixture(t, cross ? kind === "agy" ? "codex" : "agy" : kind);
    await h.manager.ensureSession("1");
    await h.manager.setConfig("1", "mode", cross ? "auto" : "plan");
    const task = h.manager.startBackgroundTask("1", "inspect", kind === "pi"
      ? { backend: kind, provider: "provider-b", model: "two" }
      : kind === "agy" && !cross ? { provider: "subscription" } : { backend: kind });
    await until(() => !h.manager.listBackgroundTasks("1").length, 10000);
    const done = h.events.find(e => e.kind === "bg-done" && e.task.id === task.id);
    assert.ok(done?.kind === "bg-done");
    assert.equal(done.result.status, "ok", done.result.errorKind);
    const child = h.clients.get(kind)!, rows = child.rows();
    if (kind === "codex") {
      const start = rows.find(r => r.method === "thread/start").params;
      const turn = rows.find(r => r.method === "turn/start").params;
      assert.equal(start.approvalPolicy, "untrusted");
      assert.equal(start.sandbox, "read-only");
      assert.equal(turn.approvalPolicy, "untrusted");
      assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
    } else if (kind === "claude") {
      const args = child.launches[0]!.args;
      assert.equal(args[args.indexOf("--permission-mode") + 1], "plan");
      assert.ok(rows.some(r => r.type === "user"));
    } else if (kind === "pi") {
      assert.equal(child.launches[0]?.piMode, "plan");
      assert.ok(rows.some(r => r.type === "set_model" && r.provider === "provider-b"));
      assert.ok(rows.some(r => r.type === "prompt" && r.message.endsWith("inspect")));
    } else {
      const mode = child.frames.findIndex(r => r.method === "session/set_config_option");
      assert.ok(mode >= 0 && mode < child.frames.findIndex(r => r.method === "session/prompt"));
      assert.deepEqual(child.frames[mode]!.params, { sessionId: done.result.sessionId, configId: "mode", value: "plan" });
    }
  });
}
