import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { busySetup } from "./busy-helpers.js";
import { until } from "./fixture-helpers.js";
import type { PermissionRequest } from "../src/backend/types.js";
import { UiErrorCode } from "../src/i18n.js";
const permission = (sessionId: string, rpcId: number): PermissionRequest => ({ sessionId, rpcId, toolCall: { toolCallId: `tool${rpcId}`, title: "Write file", kind: "edit", rawInput: { path: ".env" } },
  options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }] });
for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: cancellation during session/new closes late session without prompting`, async t => {
    const h = busySetup(t, kind);
    let opened!: (session: { sessionId: string; configOptions: [] }) => void;
    t.mock.method(h.client, "newSession", () => new Promise<{ sessionId: string; configOptions: [] }>(resolve => { opened = resolve; }));
    const task = h.manager.startBackgroundTask("1", "pending open"); await until(() => !!opened);
    h.manager.cancelBackgroundTask("1", task.id);
    await until(() => !h.manager.listBackgroundTasks("1").length);
    opened({ sessionId: "late", configOptions: [] }); await until(() => h.closed.includes("late"));
    assert.equal(h.prompts.length, 0);
  });
  test(`${kind}: side calls never enter userInput and global quick-ask limit includes pending opens`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("main", "active task");
    const turn = h.manager.snapshot("main").turn;
    t.mock.method(h.manager, "userInput", () => assert.fail("side task must not invalidate foreground input/recovery"));
    const runs = [h.manager.runSideQuestion("main", "one"), h.manager.runSideQuestion("main", "two"),
      h.manager.runSideQuestion("other", "three"), h.manager.runSideQuestion("other", "four")];
    assert.throws(() => h.manager.runSideQuestion("third", "five"), { code: UiErrorCode.SideTaskLimitReached });
    await until(() => h.prompts.length === 5);
    for (const p of h.prompts.slice(1)) p.resolve({ stopReason: "end_turn" }); await Promise.all(runs);
    assert.equal(h.manager.snapshot("main").turn, turn);
    const options = h.sessions[1]!.options as { ephemeral: boolean; interactive: boolean; approvalMode: string };
    assert.equal(options.ephemeral, true); assert.equal(options.interactive, true); assert.equal(options.approvalMode, "plan");
  });
  test(`${kind}: background inherits model/effort/mode; only ACP delegates Brain classification`, async t => {
    const h = busySetup(t, kind);
    const model = kind === "pi" ? "test/model-x" : "model-x";
    h.store.set("1", { defaultCwd: h.cwd, preferredModel: model, preferredEffort: "high", preferredMode: "accept-edits", updatedAt: new Date().toISOString() });
    const configOptions = [["model", model], ["thought_level", "high"], ["mode", "default"]].map(([id, value]) => ({
      id: id!, name: id!, type: "select" as const, currentValue: "default", options: [{ value: value!, name: value! }],
    }));
    t.mock.method(h.client, "newSession", async () => ({ sessionId: "bg-config", configOptions }));
    const configs: Array<[string, string]> = [];
    const desired = { provider: "test", id: "model-x" };
    let current = { provider: "test", id: "default" };
    if (kind === "pi") h.client.getModelSnapshot = () => ({ current, available: [desired] });
    t.mock.method(h.client, "setConfigOption", async (_session: string, id: string, value: string) => {
      configs.push([id, value]);
      configOptions.find(o => o.id === id)!.currentValue = value;
      if (id === "model" && value === model) current = desired;
      return configOptions;
    });
    h.manager.startBackgroundTask("1", "task"); await until(() => h.prompts.length === 1);
    assert.deepEqual(configs, [["model", model], ["thought_level", "high"]]);
    h.permission({ ...permission("bg-config", 50), toolCall: { name: "call_mcp_tool", kind: "execute", title: "MCP Tool memory_read",
      rawInput: { ServerName: "wanda-brain", ToolName: "memory_read", Arguments: {} } } });
    if (kind === "agy") assert.deepEqual(h.permissions[0], { id: 50, outcome: { outcome: "selected", optionId: "yes" } });
    else assert.ok(h.events.some(e => e.kind === "approval" && e.approval.bgTaskId));
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => !h.manager.listBackgroundTasks("1").length);
  });
  test(`${kind}: btw is standalone read-only, bounded and unarchived`, async t => {
    const h = busySetup(t, kind); writeFileSync(resolve(h.cwd, "BOT.md"), "IDENTITY"); writeFileSync(resolve(h.cwd, "MEMORY.md"), "PREFERENCE");
    const first = h.manager.runSideQuestion("1", "question"), second = h.manager.runSideQuestion("1", "another");
    assert.throws(() => h.manager.runSideQuestion("1", "third"), { code: UiErrorCode.SideTaskLimitReached });
    await until(() => h.prompts.length === 2);
    assert.match(h.prompts[0]!.text, /IDENTITY/); assert.match(h.prompts[0]!.text, /PREFERENCE/);
    assert.ok(!h.prompts[0]!.text.includes("History archive:")); assert.equal(h.manager.snapshot("1").turn, undefined);
    h.permission(permission(h.prompts[0]!.id, 10));
    assert.ok(!h.events.some(e => e.kind === "approval")); assert.deepEqual(h.permissions[0], { id: 10, outcome: { outcome: "cancelled" } });
    for (const p of h.prompts) { h.update(p.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } }); p.resolve({ stopReason: "end_turn" }); }
    assert.equal((await first).text, "answer"); await second; assert.equal(h.closed.length, 2);
    assert.equal(existsSync(resolve(h.cwd, "history")), false);
  });
  test(`${kind}: background approval and cancellation never touch foreground or sibling approvals`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "main");
    const turn = h.manager.snapshot("1").turn!, revision = h.manager["runtimes"].get("1")!.inputRevision;
    h.permission(permission(turn.sessionId, 11));
    const a = h.manager.startBackgroundTask("1", "background a"), b = h.manager.startBackgroundTask("1", "background b");
    await until(() => h.prompts.length === 3);
    await assert.rejects(h.manager.resumeSession("other", { sessionId: h.prompts[1]!.id, cwd: h.cwd }), { code: UiErrorCode.SessionInUse });
    h.permission(permission(h.prompts[1]!.id, 12)); h.permission(permission(h.prompts[2]!.id, 13));
    const approvals = h.events.filter(e => e.kind === "approval").map(e => e.approval);
    assert.equal(approvals.length, 3); assert.equal(approvals[1]!.bgTaskId, a.id); assert.equal(approvals[2]!.bgTaskId, b.id);
    assert.equal(turn.pendingApprovals.size, 1); assert.equal(h.manager["runtimes"].get("1")!.inputRevision, revision);
    assert.equal(await h.manager.approve("other", approvals[1]!.token, 0), false);
    assert.equal(await h.manager.approve("1", approvals[1]!.token, 0), true);
    assert.equal(turn.pendingApprovals.size, 1);
    assert.equal(h.manager.cancelBackgroundTask("other", b.id), 0);
    assert.equal(h.manager.cancelBackgroundTask("1", b.id), 1);
    assert.equal(approvals[2]!.status?.code, "cancelled"); assert.equal(approvals[0]!.status, undefined);
    assert.equal(h.manager.snapshot("1").turn, turn);
    await h.manager.cancel("1"); assert.equal(h.manager.listBackgroundTasks("1").some(task => task.id === a.id), true);
    h.prompts[1]!.resolve({ stopReason: "end_turn" }); await until(() => !h.manager.listBackgroundTasks("1").length);
    const history = readdirSync(resolve(h.cwd, "history")).flatMap(file => readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    assert.equal(history.filter(row => row.origin === "background").length, 4);
  });
  test(`${kind}: side caps reserve pending opens; deletion aborts and fences late completion`, async t => {
    const h = busySetup(t, kind);
    for (let i = 0; i < 3; i++) h.manager.startBackgroundTask("1", `task ${i}`);
    assert.throws(() => h.manager.startBackgroundTask("1", "too many"), { code: UiErrorCode.SideTaskLimitReached });
    for (let i = 0; i < 3; i++) h.manager.startBackgroundTask("2", `task ${i}`);
    assert.throws(() => h.manager.startBackgroundTask("3", "too many globally"), { code: UiErrorCode.SideTaskLimitReached });
    await until(() => h.prompts.length === 6); await h.manager.deleteChat("1", true);
    await until(() => !h.manager.listBackgroundTasks("1").length);
    assert.ok(!h.events.some(e => e.kind === "bg-done" && e.chatKey === "1"));
    assert.equal(h.manager.listBackgroundTasks("2").length, 3);
    h.manager.cancelBackgroundTask("2", "all"); await until(() => !h.manager.listBackgroundTasks("2").length);
  });
  test(`${kind}: background loop and timeout produce distinct statuses with locked cwd`, async t => {
    const h = busySetup(t, kind); h.manager["config"].bgTimeoutSeconds = 0.03;
    h.manager.startBackgroundTask("1", "timeout"); await until(() => h.events.some(e => e.kind === "bg-done"));
    const timeout = h.events.find(e => e.kind === "bg-done")!; assert.equal(timeout.result.status, "timeout");
    h.manager["config"].bgTimeoutSeconds = 20;
    h.manager.startBackgroundTask("1", "loop"); await until(() => h.prompts.length === 2);
    for (let i = 0; i < 5; i++) h.update(h.prompts[1]!.id, { sessionUpdate: "tool_call", toolCallId: String(i), name: "read", rawInput: {} });
    await until(() => h.events.filter(e => e.kind === "bg-done").length === 2);
    const loop = h.events.findLast(e => e.kind === "bg-done")!; assert.equal(loop.result.errorKind, "tool_loop"); assert.equal(loop.task.cwd, h.cwd);
  });
  test(`${kind}: btw attaches bounded redacted current-session context and in-progress output without crossing /new or archiving`, async t => {
    const h = busySetup(t, kind);
    await h.manager.prompt("1", "Summarize Musk news");
    await until(() => h.prompts.length === 1);
    h.update(h.prompts[0]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Covered SpaceX launch." } });
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await until(() => !h.manager.snapshot("1").turn);
    await h.manager.prompt("1", "Continue the rest");
    await until(() => h.prompts.length === 2);
    h.update(h.prompts[1]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Drafting xAI update sk-1234567890abcdef1234567890" } });
    const historyBefore = readdirSync(resolve(h.cwd, "history")).flatMap(file => readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n")).length;
    const ask = h.manager.runSideQuestion("1", "What about Musk?");
    await until(() => h.prompts.length === 3);
    const btwPrompt = h.prompts[2]!.text;
    assert.match(btwPrompt, /\[Current Main Chat Context/);
    assert.match(btwPrompt, /Summarize Musk news/);
    assert.match(btwPrompt, /Covered SpaceX launch\./);
    assert.match(btwPrompt, /Assistant \(in progress\): .*Drafting xAI update/);
    assert.ok(!btwPrompt.includes("sk-1234567890abcdef1234567890"));
    const block = btwPrompt.slice(btwPrompt.indexOf("[Current Main Chat Context"), btwPrompt.indexOf("[End Current Main Chat Context]") + "[End Current Main Chat Context]".length);
    assert.ok(Buffer.byteLength(block) <= 4096);
    h.prompts[2]!.resolve({ stopReason: "end_turn" });
    await ask;
    const historyAfter = readdirSync(resolve(h.cwd, "history")).flatMap(file => readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n")).length;
    assert.equal(historyAfter, historyBefore);
    h.prompts[1]!.resolve({ stopReason: "end_turn" });
    await until(() => !h.manager.snapshot("1").turn);
    await h.manager.newSession("1");
    const freshAsk = h.manager.runSideQuestion("1", "What about Musk?");
    await until(() => h.prompts.length === 4);
    assert.ok(!h.prompts[3]!.text.includes("Current Main Chat Context"));
    assert.ok(!h.prompts[3]!.text.includes("SpaceX"));
    h.prompts[3]!.resolve({ stopReason: "end_turn" });
    await freshAsk;
  });
  test(`${kind}: background inherits live session mode and verifies the initial default when unset`, async t => {
    const h = busySetup(t, kind);
    h.manager.startBackgroundTask("1", "inherit backend default");
    await until(() => h.prompts.length === 1);
    assert.equal((h.sessions[0]!.options as { approvalMode?: string }).approvalMode, "default");
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await until(() => !h.manager.listBackgroundTasks("1").length);
    const liveOptions = [{ id: "mode", name: "Approval mode", type: "select" as const, currentValue: "auto", options: [{ value: "default", name: "default" }, { value: "auto", name: "auto" }] }];
    t.mock.method(h.client, "newSession", async (_cwd: string, options?: Record<string, unknown>) => {
      h.sessions.push({ id: `s${h.sessions.length + 1}`, options });
      return { sessionId: `s${h.sessions.length}`, configOptions: liveOptions };
    });
    await h.manager.newSession("2");
    h.manager.startBackgroundTask("2", "inherit live auto");
    await until(() => h.prompts.length === 2);
    assert.equal((h.sessions.at(-1)!.options as { approvalMode?: string }).approvalMode, "auto");
    h.prompts[1]!.resolve({ stopReason: "end_turn" });
    await until(() => !h.manager.listBackgroundTasks("2").length);
  });
}

test("approval events expose the updated foreground state even without another backend update", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "work");
  const turn = h.manager.snapshot("1").turn!;
  const events: Array<[string, boolean]> = [];
  h.manager.onEvent(e => {
    if (e.kind === "approval" || e.kind === "approval-end")
      events.push([e.kind, turn.pendingApprovals.has(e.approval.token)]);
  });
  h.permission(permission(turn.sessionId, 10));
  assert.ok(await h.manager.approve("1", [...turn.pendingApprovals][0]!, 0));
  h.permission(permission(turn.sessionId, 11));
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
  await until(() => !h.manager.snapshot("1").turn);
  assert.deepEqual(events, [["approval", true], ["approval-end", false], ["approval", true], ["approval-end", false]]);
});

test("isolated mode drift aborts the task and expires pending cards", async t => {
  const h = busySetup(t);
  h.manager.startBackgroundTask("1", "work");
  await until(() => h.prompts.length === 1);
  const id = h.prompts[0]!.id;
  h.permission(permission(id, 71));
  const card = h.events.find(e => e.kind === "approval")!.approval;
  h.update(id, { sessionUpdate: "config_option_update", configOptions: [
    { id: "mode", name: "Mode", type: "select", currentValue: "auto", options: [] },
  ] });
  assert.equal(await h.manager.approve("1", card.token, 0), false);
  await until(() => h.closed.includes(id));
  assert.equal(card.status?.code, "cancelled");
  assert.deepEqual(h.cancelled, [id]);
});

test("Cron and background sessions must prove the requested mode before sending a prompt", async t => {
  const h = busySetup(t);
  t.mock.method(h.client, "newSession", async () => ({ sessionId: "side", configOptions: [] }));
  for (const mode of ["auto", "full", "plan"] as const) {
    const result = await h.manager.runIsolatedTask({ id: "check", name: "check", cwd: h.cwd, prompt: "test", mode, source: "manual", timeoutSeconds: 1 });
    assert.equal(result.status, "error");
  }
  h.manager.startBackgroundTask("1", "test");
  await until(() => !h.manager.listBackgroundTasks("1").length);
  assert.equal(h.prompts.length, 0);
});

for (const failure of ["missing", "unsupported", "ignored"]) test("btw fails closed before prompt: " + failure, async t => {
  const h = busySetup(t);
  const configOptions = failure === "missing" ? [] : [{ id: "mode", name: "Mode", type: "select" as const,
    currentValue: "default", options: [{ name: "mode", value: failure === "ignored" ? "plan" : "default" }] }];
  t.mock.method(h.client, "newSession", async () => ({ sessionId: "side", configOptions }));
  t.mock.method(h.client, "setConfigOption", async () => configOptions);
  const result = await h.manager.runSideQuestion("1", "question");
  assert.equal(result.status, "error"); assert.equal(h.prompts.length, 0); assert.deepEqual(h.closed, ["side"]);
});
