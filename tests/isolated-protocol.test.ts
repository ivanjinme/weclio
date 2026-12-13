import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AgyBackend } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { CodexAppServerClient } from "../src/backend/codex/client.js";
import { PiRpcClient } from "../src/backend/pi/rpc-client.js";
import { AGENT_BACKENDS, type AgentBackendKind, type JsonRpcMessage } from "../src/backend/types.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { temp, until } from "./helpers.js";

// Only the external executables are replaced. Session creation, policy translation,
// RPC, configuration replay, disconnects and lease teardown use production clients.
function fixture(t: TestContext, foreground: AgentBackendKind, scenario = "normal") {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd);
  function adapter(kind: AgentBackendKind, name: string) {
    const trace = resolve(root, name + ".jsonl");
    const script = fileURLToPath(new URL(`./fixture-${kind === "agy" ? "acp" : kind}.mjs`, import.meta.url));
    const launches: Array<{ args: string[]; piMode?: string }> = [], frames: JsonRpcMessage[] = [];
    const options = { approvalMode: "auto" as const, env: { HOME: root, PI_FIXTURE_TRACE: trace, PI_FIXTURE_MODE: scenario },
      spawn: ((_bin: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
        launches.push({ args, piMode: opts?.env?.WANDA_PI_APPROVAL_MODE });
        return spawn(process.execPath, [script, ...(kind === "pi" ? [] : [trace, scenario]), ...args], opts);
      }) as typeof spawn };
    const client = kind === "codex" ? new CodexAppServerClient({ ...options })
      : kind === "claude" ? new ClaudeCodeClient({ ...options })
      : kind === "pi" ? new PiRpcClient({ ...options, stateFile, gracefulExitMs: 10 })
      : new AgyBackend(() => {
        const transport = new StdioTransport({ binary: process.execPath, args: [script], cwd });
        const send = transport.send.bind(transport);
        transport.send = (frame, ...delivery) => { frames.push(frame); return send(frame, ...delivery); };
        return transport;
      }, 5000);
    const rows = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    return { client, launches, frames, rows };
  }
  const main = adapter(foreground, "main"), events: BridgeEvent[] = [];
  const config = { defaultCwd: cwd, stateFile, allowedCwdRoots: [root], cancelTimeoutMs: 2000,
    quietNoticeMs: 0, historyArchiveEnabled: false, sessionInstructions: false };
  const manager = new SessionManager(main.client, new StateStore(stateFile), config);
  manager.onEvent(e => events.push(e));
  t.after(() => manager.dispose());
  return { manager, events, cwd, main, config };
}

for (const kind of ["pi", "claude", "codex"] as const) for (const bg of [false, true]) {
  test(`${kind}: third denial interrupts only the ${bg ? "background" : "foreground"} turn on the wire`, async t => {
    const h = fixture(t, kind);
    await h.manager.ensureSession("1");
    await h.manager.setConfig("1", "mode", "default");
    const task = kind === "codex" ? "deny" : "denies";
    if (bg) {
      await h.manager.prompt("1", kind === "codex" ? "hang" : "hold");
      h.manager.startBackgroundTask("1", task);
    } else await h.manager.prompt("1", task);
    const foreground = h.manager.snapshot("1").turn!;
    for (let i = 0; i < 3; i++) {
      await until(() => h.events.filter(e => e.kind === "approval").length > i);
      const card = h.events.filter(e => e.kind === "approval")[i]!.approval;
      assert.equal(!!card.bgTaskId, bg);
      if (bg) assert.equal(foreground.pendingApprovals.size, 0);
      assert.ok(await h.manager.approve("1", card.token, 1));
    }
    await until(() => bg ? h.events.some(e => e.kind === "bg-done") : !h.manager.snapshot("1").turn);
    const rows = h.main.rows();
    assert.ok(rows.some(f => kind === "pi" ? f.type === "abort" :
      kind === "claude" ? f.request?.subtype === "interrupt" : f.method === "turn/interrupt"));
    const notice = bg ? "bgPermissionCircuitBreak" : "permissionCircuitBreak";
    assert.equal(h.events.filter(e => e.kind === "notice" && e.code === notice).length, 1);
    assert.equal(h.events.filter(e => e.kind === "approval-end").length, h.events.filter(e => e.kind === "approval").length);
    assert.equal(foreground.pendingApprovals.size, 0);
    if (bg) {
      assert.equal(h.manager.snapshot("1").turn, foreground);
      assert.equal(foreground.canceling, false);
      await h.manager.cancel("1");
    } else assert.equal(foreground.cancelSource, "permission");
  });
}

test("same-backend /bg retains a live non-plan mode too, rather than forcing plan for every override", async t => {
  const h = fixture(t, "codex");
  await h.manager.ensureSession("1");
  await h.manager.setConfig("1", "mode", "default");
  h.manager.startBackgroundTask("1", "inspect");
  await until(() => !h.manager.listBackgroundTasks("1").length);
  const start = h.main.rows().findLast(r => r.method === "thread/start").params;
  assert.equal(start.approvalPolicy, "untrusted");
  assert.equal(start.sandbox, "danger-full-access");
});

for (const kind of AGENT_BACKENDS) {
  test(`/bg same-backend plan -> ${kind} enforces plan on the wire`, async t => {
    const h = fixture(t, kind);
    await h.manager.ensureSession("1");
    await h.manager.setConfig("1", "mode", "plan");
    const task = h.manager.startBackgroundTask("1", "inspect");
    await until(() => !h.manager.listBackgroundTasks("1").length, 10000);
    const done = h.events.find(e => e.kind === "bg-done" && e.task.id === task.id);
    assert.ok(done?.kind === "bg-done");
    assert.equal(done.result.status, "ok", done.result.errorKind);
    const child = h.main, rows = child.rows();
    if (kind === "codex") {
      const start = rows.findLast(r => r.method === "thread/start").params;
      const turn = rows.find(r => r.method === "turn/start").params;
      assert.equal(start.approvalPolicy, "untrusted");
      assert.equal(start.sandbox, "read-only");
      assert.equal(turn.approvalPolicy, "untrusted");
      assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
    } else if (kind === "claude") {
      const args = child.launches.at(-1)!.args;
      assert.equal(args[args.indexOf("--permission-mode") + 1], "plan");
      assert.ok(rows.some(r => r.type === "user"));
    } else if (kind === "pi") {
      assert.equal(child.launches.at(-1)?.piMode, "plan");
      assert.ok(!rows.some(r => r.type === "set_model" && r.provider === "provider-b"));
      assert.ok(rows.some(r => r.type === "prompt" && r.message.endsWith("inspect")));
    } else {
      const mode = child.frames.findLastIndex(r => r.method === "session/set_config_option");
      assert.ok(mode >= 0 && mode < child.frames.findIndex(r => r.method === "session/prompt"));
      assert.deepEqual(child.frames[mode]!.params, { sessionId: done.result.sessionId, configId: "mode", value: "plan" });
    }
  });
}

for (const cronModel of ["provider-b/two", "provider-a/unknown", "model/one"]) test("Pi Cron stays on the main provider: " + cronModel, async t => {
  const h = fixture(t, "pi");
  await h.manager.ensureSession("1");
  const result = await h.manager.runIsolatedTask({ id: "daily", name: "daily", chatKey: "1", cronModel,
    mode: "plan", prompt: "inspect", source: "scheduled", cwd: h.cwd, timeoutSeconds: 10 });
  assert.equal(result.status, cronModel === "model/one" ? "ok" : "error");
  assert.ok(!h.main.rows().some(r => r.type === "set_model" && r.provider === "provider-b"));
  assert.equal(h.main.rows().some(r => r.type === "prompt"), result.status === "ok");
});
