import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { PiRpcClient, type PiRpcClientOptions } from "../src/backend/pi/rpc-client.js";
import { piExtensionPath } from "../src/backend/pi/resources.js";
import { verifiedSkillRoot as piPrivateSkills } from "../src/bridge/skills/paths.js";
import { privateAndSharedSkillPaths } from "../src/bridge/skills/native.js";
import { registerSecret } from "../src/logger.js";
import { decodePiDialog } from "../src/backend/pi/ui.js";
import { parseQuestionForm } from "../src/bridge/session/questions.js";
import type { ElicitationRequest, PermissionRequest, SessionUpdate } from "../src/backend/types.js";
import { until, workspaceFixture } from "./fixture-helpers.js";

function setup(t: TestContext, options: Partial<PiRpcClientOptions> = {}) {
  const { root, cwd, stateFile } = workspaceFixture(t), trace = resolve(root, "trace.jsonl");
  const launches: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const client = new PiRpcClient({ stateFile, resolveSkillPaths: privateAndSharedSkillPaths, startupTimeoutMs: 2000, ...options,
    env: { ...process.env, PI_FIXTURE_TRACE: trace, ...options.env },
    spawn: ((_binary: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      launches.push({ args, env: opts!.env! });
      return spawn(process.execPath, [fileURLToPath(new URL("./fixture-pi.mjs", import.meta.url)), ...args], opts);
    }) as typeof spawn,
  });
  t.after(() => client.dispose());
  const sent = (): Array<Record<string, unknown>> => {
    try { return readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
  };
  const brain = { defaultCwd: cwd, stateFile, allowedCwdRoots: [root] };
  const updates: SessionUpdate[] = []; client.onSessionUpdate((_id, update) => updates.push(update));
  return { root, cwd, client, stateFile, brain, launches, sent, updates };
}
const approval = (toolName = "bash", options = ["allow_once", "deny"]) => ({ id: randomUUID(), method: "select", options,
  title: '[WANDA_APPROVAL] ' + JSON.stringify({ toolName, summary: { command: "echo safe; secret=PRIVATE", path: "work/file", query: "Pi tools", url: "https://example.org/" } }) });
const dialogPrompt = (frames: Record<string, unknown>[]) => "dialogs:" + JSON.stringify(frames);

test("Pi redacts registered values spanning the visible cutoff before truncation", () => {
  const value = "private-" + randomUUID();
  registerSecret(value);
  const dialog = decodePiDialog({ ...approval(), type: "extension_ui_request", title: "[WANDA_APPROVAL] " +
    JSON.stringify({ toolName: "bash", summary: { command: "echo " + "x".repeat(282) + value } }) }, "s");
  assert.ok(dialog?.kind === "permission");
  assert.doesNotMatch(JSON.stringify(dialog.request), /private-/);
  assert.equal(decodePiDialog({ ...approval("bash", ["allow_once", "allow_session", "deny"]), type: "extension_ui_request" }, "s"), undefined);
});

test("Pi injects compiled/source extension and only safe private skill root; child-only MCP env is a record", async t => {
  const h = setup(t, { approvalMode: "accept-edits", env: { WANDA_PI_ISOLATED: "1", WANDA_PI_BRAIN_MCP: "untrusted", TELEGRAM_BOT_TOKEN: "PRIVATE_TOKEN" } });
  h.client.configureBrain(h.brain);
  // The private tree can appear after configuration, before the first open.
  mkdirSync(resolve(h.cwd, ".agents/skills"), { recursive: true });
  const { sessionId } = await h.client.newSession(h.cwd);
  const { args, env } = h.launches[0]!;
  assert.equal(args[args.indexOf("-e") + 1], piExtensionPath());
  assert.equal(args[args.indexOf("--skill") + 1], resolve(h.cwd, ".agents/skills"));
  assert.ok(!args.includes("--approve")); assert.ok(!args.includes("--no-extensions"));
  assert.equal(env.WANDA_PI_APPROVAL_MODE, "default"); assert.equal(env.WANDA_PI_ISOLATED, undefined);
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  const mcp = JSON.parse(env.WANDA_PI_BRAIN_MCP!);
  assert.deepEqual(Object.keys(mcp).sort(), ["args", "command", "env"]);
  assert.equal(mcp.env.DEFAULT_CWD, h.cwd); assert.equal(mcp.env.STATE_FILE, h.stateFile);
  assert.equal(Array.isArray(mcp.env), false); assert.doesNotMatch(JSON.stringify(mcp), /PRIVATE_TOKEN|TOKEN|KEY/);
  await h.client.closeSession(sessionId);
  await h.client.resumeSession(sessionId, h.cwd);
  assert.ok(h.launches[1]!.args.includes("--skill"));
  await h.client.newSession(h.cwd, { ephemeral: true, approvalMode: "auto" });
  assert.ok(!h.launches[2]!.args.includes("--skill"));
  assert.equal(h.launches[2]!.env.WANDA_PI_ISOLATED, "1"); assert.equal(h.launches[2]!.env.WANDA_PI_APPROVAL_MODE, "auto");
  h.client.configureBrain({ ...h.brain, mcpEnabled: false });
  await h.client.newSession(h.cwd);
  assert.equal(h.launches[3]!.env.WANDA_PI_BRAIN_MCP, undefined);
});

test("interactive ephemeral Pi sessions retain no-session storage but permit background approval UI", async t => {
  const h = setup(t);
  const { sessionId } = await h.client.newSession(h.cwd, { ephemeral: true, interactive: true, approvalMode: "default" });
  assert.ok(h.launches[0]!.args.includes("--no-session"));
  assert.equal(h.launches[0]!.env.WANDA_PI_ISOLATED, undefined);
  let request: PermissionRequest | undefined;
  h.client.onPermissionRequest(r => { request = r; });
  const turn = h.client.prompt(sessionId, dialogPrompt([approval()]));
  await until(() => !!request);
  await h.client.respondPermission(request!.rpcId, { outcome: "selected", optionId: "allow_once" });
  await turn.promise;
  assert.ok(h.sent().some(f => f.type === "extension_ui_response" && f.value === "allow_once"));
  const readonly = await h.client.newSession(h.cwd, { ephemeral: true, interactive: true, approvalMode: "plan" });
  assert.equal(readonly.configOptions.find(option => option.id === "mode")?.currentValue, "plan");
  assert.equal(h.launches[1]!.env.WANDA_PI_ISOLATED, undefined);
});

test("Pi skill discovery rejects missing, linked cwd/parents/root, outside allowed roots and protected state", t => {
  const h = setup(t);
  assert.equal(piPrivateSkills(h.brain), undefined);
  mkdirSync(resolve(h.cwd, ".agents/skills"), { recursive: true });
  assert.equal(piPrivateSkills(h.brain), resolve(h.cwd, ".agents/skills"));
  assert.equal(piPrivateSkills({ ...h.brain, allowedCwdRoots: [resolve(h.root, "other")] }), undefined);
  assert.equal(piPrivateSkills({ ...h.brain, stateFile: resolve(h.cwd, ".agents/skills/state.json") }), undefined);
  const linkedCwd = resolve(h.root, "linked-cwd"); symlinkSync(h.cwd, linkedCwd);
  assert.equal(piPrivateSkills({ ...h.brain, defaultCwd: linkedCwd }), undefined);
  const parent = resolve(h.root, "parent"); mkdirSync(parent); symlinkSync(resolve(h.cwd, ".agents"), resolve(parent, ".agents"));
  assert.equal(piPrivateSkills({ ...h.brain, defaultCwd: parent }), undefined);
  const rootLink = resolve(h.root, "root-link"); mkdirSync(resolve(rootLink, ".agents"), { recursive: true });
  symlinkSync(resolve(h.cwd, ".agents/skills"), resolve(rootLink, ".agents/skills"));
  assert.equal(piPrivateSkills({ ...h.brain, defaultCwd: rootLink }), undefined);
});

for (const unsafe of ["directory-link", "file-link", "hardlink", "sensitive-file", "oversize-skill", "deep-tree", "entry-budget"] as const)
  test("Pi private skill injection rejects unsafe descendants: " + unsafe, async t => {
    const h = setup(t), skills = resolve(h.cwd, ".agents/skills"), skill = resolve(skills, "example");
    mkdirSync(skill, { recursive: true });
    const outside = resolve(h.root, "outside"); mkdirSync(outside);
    writeFileSync(resolve(outside, "SKILL.md"), "---\nname: example\ndescription: safe example\n---\n");
    if (unsafe === "directory-link") symlinkSync(outside, resolve(skill, "linked"));
    if (unsafe === "file-link") symlinkSync(resolve(outside, "SKILL.md"), resolve(skill, "SKILL.md"));
    if (unsafe === "hardlink") linkSync(resolve(outside, "SKILL.md"), resolve(skill, "SKILL.md"));
    if (unsafe === "sensitive-file") writeFileSync(resolve(skill, ".env"), "private body");
    if (unsafe === "oversize-skill") writeFileSync(resolve(skill, "SKILL.md"), "x".repeat(128 * 1024 + 1));
    if (unsafe === "deep-tree") mkdirSync(resolve(skill, ...Array.from({ length: 17 }, () => "deep")), { recursive: true });
    if (unsafe === "entry-budget") for (let i = 0; i < 4096; i++) writeFileSync(resolve(skill, `${i}.md`), "");
    assert.equal(piPrivateSkills(h.brain), undefined);
    h.client.configureBrain(h.brain);
    await h.client.newSession(h.cwd);
    assert.ok(!h.launches[0]!.args.includes("--skill"));
  });

test("Pi ordinary prompts and steers cannot invoke the internal permission command", async t => {
  const h = setup(t, { approvalMode: "plan" }), { sessionId } = await h.client.newSession(h.cwd);
  for (const message of ["/wanda-internal-mode auto", " /wanda-internal-mode auto", "/wanda-internal-mode", "/wanda-internal-mode\tauto"]) {
    assert.throws(() => h.client.prompt(sessionId, message));
    assert.throws(() => h.client.prompt(sessionId, [{ type: "text", text: message }]));
    assert.equal((await h.client.steer(sessionId, message)).status, "not_delivered");
  }
  assert.ok(!h.sent().some(f => f.type === "prompt"));
  assert.equal((await h.client.setConfigOption(sessionId, "mode", "auto")).find(o => o.id === "mode")?.currentValue, "auto");
});

test("Pi mode command is internal, validates before writing, changes without process replacement even during a turn", async t => {
  const h = setup(t, { env: { PI_APPROVAL_MODE: "plan" } });
  const { sessionId, configOptions } = await h.client.newSession(h.cwd);
  assert.equal(configOptions.find(o => o.id === "mode")?.currentValue, "plan");
  assert.doesNotMatch(JSON.stringify(h.updates), /wanda-internal-mode/);
  const hold = h.client.prompt(sessionId, "hold");
  await until(() => h.sent().some(f => f.message === "hold"));
  for (const mode of ["default", "auto", "plan"]) {
    const options = await h.client.setConfigOption(sessionId, "mode", mode);
    assert.equal(options.find(o => o.id === "mode")?.currentValue, mode);
  }
  await assert.rejects(h.client.setConfigOption(sessionId, "mode", "auto\n/evil"));
  assert.equal(h.launches.length, 1);
  assert.equal(h.sent().filter(f => String(f.message).startsWith("/wanda-internal-mode ")).length, 3);
  await h.client.cancel(sessionId); assert.equal((await hold.promise).stopReason, "cancelled");
});

test("Pi fails closed when bundled extension was not loaded or mode command is not handled", async t => {
  const missing = setup(t, { env: { PI_FIXTURE_MODE: "missing-extension" } });
  await assert.rejects(missing.client.newSession(missing.cwd), /pi_start_failed/);
  const bad = setup(t, { env: { PI_FIXTURE_MODE: "bad-mode-ack" } });
  const { sessionId } = await bad.client.newSession(bad.cwd);
  await assert.rejects(bad.client.setConfigOption(sessionId, "mode", "auto"));
  assert.throws(() => bad.client.prompt(sessionId, "should not run"));
});

for (const outcome of ["allow_once", "deny", "cancelled", "invalid"])
  test("Pi approval UI round-trip " + outcome, async t => {
    const h = setup(t), { sessionId } = await h.client.newSession(h.cwd), frame = approval();
    let received: PermissionRequest | undefined;
    h.client.onPermissionRequest(request => { received = request; });
    const turn = h.client.prompt(sessionId, dialogPrompt([frame]));
    await until(() => !!received);
    assert.equal(received!.rpcId, frame.id); assert.equal(received!.sessionId, sessionId);
    assert.equal(received!.toolCall.kind, "execute"); assert.equal(received!.toolCall.title, "bash");
    assert.doesNotMatch(JSON.stringify(received), /PRIVATE|example\.org/);
    assert.equal((received!.toolCall.rawInput as Record<string, unknown>).query, "Pi tools");
    assert.equal((received!.toolCall.rawInput as Record<string, unknown>).url, "[URL hidden]");
    assert.deepEqual(received!.options.map(o => o.optionId), ["allow_once", "deny"]);
    await h.client.respondPermission(frame.id, outcome === "cancelled" ? { outcome: "cancelled" } : { outcome: "selected", optionId: outcome });
    await turn.promise;
    const result = h.sent().find(f => f.type === "extension_ui_response")!;
    assert.deepEqual(result, { type: "extension_ui_response", id: frame.id,
      ...(["cancelled", "invalid"].includes(outcome) ? { cancelled: true } : { value: outcome }) });
    await h.client.respondPermission(frame.id, { outcome: "selected", optionId: "allow_once" });
    assert.equal(h.sent().filter(f => f.type === "extension_ui_response").length, 1);
  });

for (const method of ["select", "confirm", "input", "editor"] as const)
  test("Pi ordinary extension " + method + " bridges supported forms and exact responses", async t => {
    const h = setup(t), { sessionId } = await h.client.newSession(h.cwd);
    const frame = { id: randomUUID(), method, title: "Question secret=PRIVATE", options: ["one", "two"],
      ...(method === "editor" ? { prefill: "old text" } : {}) };
    let request: ElicitationRequest | undefined;
    h.client.onElicitationRequest(r => { request = r; });
    for (const answer of ["accept", "cancel", "decline"] as const) {
      frame.id = randomUUID(); request = undefined;
      const turn = h.client.prompt(sessionId, dialogPrompt([frame]));
      await until(() => !!request);
      const form = parseQuestionForm(request!.requestedSchema)!;
      assert.equal(form.kind, method === "select" || method === "confirm" ? "single" : "text");
      assert.doesNotMatch(JSON.stringify(request), /PRIVATE/);
      const value = method === "select" ? "1" : method === "confirm" ? "no" : "edited\ntext";
      await h.client.respondElicitation(frame.id, answer === "accept" ? { action: "accept", content: { value } } : { action: answer });
      await turn.promise;
      const response = h.sent().find(f => f.type === "extension_ui_response" && f.id === frame.id);
      assert.deepEqual(response, { type: "extension_ui_response", id: frame.id, ...(answer !== "accept" ? { cancelled: true }
        : method === "confirm" ? { confirmed: false } : { value: method === "select" ? "two" : value }) });
    }
  });

test("Pi resets denials on manual allow and delivered steer, but not on cancellation", async t => {
  const h = setup(t), { sessionId } = await h.client.newSession(h.cwd);
  const requests: PermissionRequest[] = [];
  h.client.onPermissionRequest(req => requests.push(req));
  const frames = Array.from({ length: 10 }, () => approval());
  let trips = 0;
  const turn = h.client.prompt(sessionId, dialogPrompt(frames), { onPermissionAbort: () => trips++ });
  await until(() => requests.length === frames.length);
  const choose = async (optionId?: string) => h.client.respondPermission(requests.shift()!.rpcId,
    optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" });
  await choose("deny"); await choose("deny"); await choose("allow_once");
  await choose("deny"); await choose("deny");
  assert.equal((await h.client.steer(sessionId, "new input")).status, "delivered");
  await choose("deny"); await choose(); await choose("deny");
  assert.equal(trips, 0);
  await choose("deny");
  assert.equal(trips, 1);
  await turn.promise;
  assert.ok(h.sent().some(f => f.type === "abort"));
});

test("Pi cancels unobserved, unsupported, malformed and isolated dialogs; notices remain ignored", async t => {
  const h = setup(t), { sessionId } = await h.client.newSession(h.cwd);
  for (const frame of [approval(), { id: randomUUID(), method: "input", title: "No subscriber" }])
    await h.client.prompt(sessionId, dialogPrompt([frame])).promise;
  h.client.onPermissionRequest(() => assert.fail("malformed approval must not dispatch"));
  h.client.onElicitationRequest(() => assert.fail("malformed request must not dispatch"));
  const bad = [
    { ...approval(), title: '[WANDA_APPROVAL] {"toolName":"bash","summary":{"content":"private body"}}' },
    { ...approval(), title: '[WANDA_APPROVAL] broken' },
    { id: randomUUID(), method: "select", title: "unsupported", options: [{ label: "x" }] },
    { id: randomUUID(), method: "editor", title: "unsupported", prefill: 123 },
  ];
  for (const frame of bad) await h.client.prompt(sessionId, dialogPrompt([frame])).promise;
  assert.ok(h.sent().filter(f => f.type === "extension_ui_response").every(f => f.cancelled === true));
  const isolated = await h.client.newSession(h.cwd, { ephemeral: true, approvalMode: "auto" });
  await h.client.prompt(isolated.sessionId, dialogPrompt([approval()])).promise;
});

test("Pi closes only the target session UI mapping; UUID responses cannot cross sessions or numeric IDs", async t => {
  const h = setup(t), a = await h.client.newSession(h.cwd), b = await h.client.newSession(h.cwd);
  const first = approval(), second = approval(), pending: PermissionRequest[] = [];
  h.client.onPermissionRequest(r => pending.push(r));
  const turnA = h.client.prompt(a.sessionId, dialogPrompt([first]));
  const rejected = assert.rejects(turnA.promise, /backend_closed/);
  const turnB = h.client.prompt(b.sessionId, dialogPrompt([second]));
  await until(() => pending.length === 2);
  await h.client.respondPermission(123, { outcome: "selected", optionId: "allow_once" });
  await h.client.closeSession(a.sessionId); await rejected;
  await h.client.respondPermission(first.id, { outcome: "selected", optionId: "allow_once" });
  assert.ok(!h.sent().some(f => f.type === "extension_ui_response" && f.id === first.id));
  await h.client.respondPermission(second.id, { outcome: "selected", optionId: "deny" });
  await turnB.promise;
  assert.ok(h.sent().some(f => f.id === second.id && f.value === "deny"));
  await h.client.forceReset("test");
  await h.client.respondElicitation(first.id, { action: "accept", content: { value: "unreachable" } });
});

for (const action of ["timeout", "mode", "cancel", "reset"] as const)
  test("Pi pending UI is revoked on " + action + " and late approval is ignored", async t => {
    const h = setup(t), { sessionId } = await h.client.newSession(h.cwd);
    const frame = { ...approval(), ...(action === "timeout" ? { timeout: 25 } : {}) };
    let observed = false;
    h.client.onPermissionRequest(() => { observed = true; });
    const turn = h.client.prompt(sessionId, dialogPrompt([frame]));
    const completion = action === "reset" ? assert.rejects(turn.promise, /backend_closed/) : turn.promise;
    await until(() => observed);
    if (action === "mode") await h.client.setConfigOption(sessionId, "mode", "plan");
    if (action === "cancel") await h.client.cancel(sessionId);
    if (action === "reset") await h.client.forceReset("test-reset");
    await completion;
    await h.client.respondPermission(frame.id, { outcome: "selected", optionId: "allow_once" });
    const replies = h.sent().filter(f => f.type === "extension_ui_response" && f.id === frame.id);
    assert.equal(replies.length, action === "reset" ? 0 : 1);
    assert.ok(replies.every(f => f.cancelled === true));
  });

test("Pi duplicate request UUID cannot replace another session's pending approval", async t => {
  const h = setup(t), a = await h.client.newSession(h.cwd), b = await h.client.newSession(h.cwd);
  const frame = approval();
  let count = 0; h.client.onPermissionRequest(() => count++);
  const turnA = h.client.prompt(a.sessionId, dialogPrompt([frame]));
  await until(() => count === 1);
  await assert.rejects(h.client.prompt(b.sessionId, dialogPrompt([frame])).promise, /backend_closed/);
  assert.equal(count, 1);
  await h.client.respondPermission(frame.id, { outcome: "selected", optionId: "deny" });
  await turnA.promise;
});

test("Pi approval decoder rejects raw lists, malformed summary fields and invalid tool identities", () => {
  const decode = (summary: unknown, toolName = "web_search") => decodePiDialog({
    ...approval(), type: "extension_ui_request", title: "[WANDA_APPROVAL] " + JSON.stringify({ toolName, summary }),
  }, "session");
  for (const summary of [{ query: ["x"] }, { query: null }, { query: "x".repeat(501) }, { queries: "x" },
    { urls: ["x"] }, { url: { host: "x" } }, { query: "x", body: "y" }, { title: "x" }]) {
    assert.equal(decode(summary), undefined);
  }
  assert.equal(decode({}, "a".repeat(129)), undefined);
  assert.equal(decode({}, "bad name"), undefined);
  const good = decode({ query: "a\nb secret=PRIVATE" }, "a".repeat(128));
  assert.ok(good?.kind === "permission");
  assert.deepEqual(good.request.toolCall.rawInput, { query: "a b [sensitive field hidden]" });
});

test("Pi approval risk accepts only the bounded schema and never becomes a policy grant", () => {
  const decode = (risk: unknown, extra = {}) => decodePiDialog({ ...approval(), type: "extension_ui_request",
    title: "[WANDA_APPROVAL] " + JSON.stringify({ toolName: "bash", summary: { command: "sudo ls" }, risk, ...extra }) }, "session");
  const good = { category: "credential_access", operation: "cat", line: 100000, subreason: "sensitive_path" };
  const valid = decode(good);
  assert.ok(valid?.kind === "permission");
  assert.deepEqual(valid.request.risk, good);
  assert.equal(decode({ category: "tool_approval" })?.kind, "permission");
  for (const risk of [null, [], "bad", {}, { category: "other" }, { ...good, extra: true }, { ...good, subreason: "secret" },
    ...[0, -1, 1.2, 100001, "1", null].map(line => ({ ...good, line })),
    ...["", "/bin/sh", "cmd args", "cmd\n", "x".repeat(33), null, 7].map(operation => ({ ...good, operation }))]) {
    assert.equal(decode(risk), undefined);
  }
  assert.equal(decode(good, { allow: true }), undefined);
  assert.equal(decode(good, { summary: { command: "x".repeat(1001) } }), undefined);
  const unknown = decode({ ...good, operation: "not-a-static-command" });
  assert.ok(unknown?.kind === "permission" && !unknown.request.risk?.operation);
});

test("Pi decoder never treats a malformed approval prefix as an ordinary question", () => {
  assert.equal(decodePiDialog({ type: "extension_ui_request", id: "uuid", method: "select", title: "[WANDA_APPROVAL] bad", options: ["allow_once", "deny"] }, "session"), undefined);
});
