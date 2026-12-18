import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { SandboxedFsMcpSession } from "../src/mcp/sandboxed-fs-server.js";
import { sandboxedFsEnvironment } from "../src/mcp/sandboxed-fs-entry.js";
import { buildSandboxedFsMcp } from "../src/backend/sandboxed-fs-mcp.js";
import { MCP_VERSIONS } from "../src/mcp/protocol.js";
import { workspaceFixture, writeNote } from "./fixture-helpers.js";

const frame = (method: string, params = {}, id?: number) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const init = frame("initialize", { protocolVersion: MCP_VERSIONS[0], clientInfo: { name: "test", version: "1" }, capabilities: {} }, 1);
const ready = frame("notifications/initialized");
const call = (name: string, args: unknown) => frame("tools/call", { name, arguments: args }, 2);

test("wanda-fs negotiates MCP and exposes five strict tools with enforced state and path rules", t => {
  const { cwd } = workspaceFixture(t);
  const s = new SandboxedFsMcpSession({ allowedRoots: [cwd], stateFile: resolve(cwd, "state.json"),
    deniedPaths: [resolve(cwd, "private")], readOnlyPaths: [resolve(cwd, "docs")] });
  const request = (wire: string) => JSON.parse(JSON.stringify(s.handle(wire)));
  assert.equal(request(frame("tools/list", {}, 1)).error.code, -32000);
  assert.equal(request(init).result.serverInfo.name, "wanda-fs"); assert.equal(s.handle(ready), undefined);
  const tools = request(frame("tools/list", {}, 2)).result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name), ["fs_read", "fs_write", "fs_edit", "fs_list", "fs_search"]);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, !["fs_write", "fs_edit"].includes(tool.name));
    assert.equal(tool.inputSchema.additionalProperties, false); assert.ok(tool.inputSchema.required.includes("path"));
  }
  const invoke = (name: string, args: unknown) => JSON.parse(request(call(name, args)).result.content[0].text);
  const path = "notes/a";
  assert.equal(invoke("fs_write", { path, content: "before" }).written, true);
  assert.equal(invoke("fs_edit", { path, oldText: "before", newText: "after" }).replacements, 1);
  assert.equal(invoke("fs_read", { path }).content, "after");
  assert.deepEqual(invoke("fs_list", { path: "notes" }).entries, [{ path: "a", type: "file" }]);
  assert.equal(invoke("fs_search", { path: ".", query: "after" }).matches[0].path, path);
  for (const target of [".env", "state.json", "private/file", "../escape", "docs/blocked"]) {
    const result = request(call("fs_write", { path: target, content: "private-payload" })).result;
    assert.equal(result.isError, true); assert.ok(!JSON.stringify(result).includes("private-payload"));
    assert.ok(!JSON.stringify(result).includes(cwd));
  }
  assert.equal(invoke("fs_read", { path, rejectBinary: false }).error, "invalid_input");
  assert.equal(request(call("fs_write", { path, content: 42 })).result.isError, true);
  assert.equal(request(call("memory_write", {})).error.code, -32602);
});

test("wanda-fs masks full-file credentials before pagination and literal search without shifting lines", t => {
  const { cwd } = workspaceFixture(t), path = "text";
  const lines = ["before", "-----BEGIN RSA PRIVATE KEY-----", "hidden-middle", "-----END RSA PRIVATE KEY-----", "after"];
  writeNote(cwd, path, lines.join("\n"));
  const session = new SandboxedFsMcpSession({ allowedRoots: [cwd] });
  session.handle(init); session.handle(ready);
  const invoke = (name: string, args: unknown) => JSON.parse(JSON.parse(JSON.stringify(session.handle(call(name, args)))).result.content[0].text);
  const hidden = "[credential hidden]";
  assert.equal(invoke("fs_read", { path }).content, ["before", hidden, hidden, hidden, "after"].join("\n"));
  assert.equal(invoke("fs_read", { path, offset: 2, limit: 1 }).content, hidden);
  assert.deepEqual(invoke("fs_search", { path: ".", query: "middle" }).matches, []);
  assert.deepEqual(invoke("fs_search", { path: ".", query: "after" }).matches, [{ path, line: 5, text: "after" }]);
  assert.equal(invoke("fs_read", { path, redactSecrets: false }).error, "invalid_input");
});

test("wanda-fs protects the configured state file through aliases on disk", t => {
  const { cwd } = workspaceFixture(t);
  const stateFile = writeNote(cwd, "AGENTS.md", "private");
  const session = new SandboxedFsMcpSession({ allowedRoots: [cwd], stateFile });
  session.handle(init); session.handle(ready);
  const path = process.platform === "darwin" ? "agents.md" : "AGENTS.md";
  for (const [name, args] of [["fs_read", { path }], ["fs_write", { path, content: "no" }],
    ["fs_edit", { path, oldText: "private", newText: "no" }]] as const) {
    const reply = JSON.parse(JSON.stringify(session.handle(call(name, args)))).result;
    assert.equal(reply.isError, true);
    assert.deepEqual(JSON.parse(reply.content[0].text), { error: "denied_path" });
  }
});

test("isolated stdio entry has a minimal environment, rejects malformed policy and sends protocol-only output", t => {
  const { cwd, stateFile } = workspaceFixture(t);
  const dir = resolve(cwd, ".history"); writeNote(cwd, "relative", "before");
  const server = buildSandboxedFsMcp({ enforceRoots: true, allowedRoots: [cwd],
    preWriteSnapshot: { dir, relativeTo: cwd, lockPath: resolve(cwd, "history.lock"), includePaths: [cwd] } }, { stateFile, defaultCwd: cwd })!;
  assert.equal(server.name, "wanda-fs");
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
  assert.deepEqual(sandboxedFsEnvironment({ ...env, OTHER: "ignored", PATH: "/untrusted", WANDA_PI_BRAIN_MCP: "ignored" }), env);
  const input = [init, ready, call("fs_write", { path: "relative", content: "ok" }), call("fs_read", { path: "relative" })].join("\n");
  const run = (policy: string) => spawnSync(server.command, server.args, { env: { ...env, WANDA_FS_POLICY: policy }, input, encoding: "utf8", timeout: 10000 });
  const good = run(env.WANDA_FS_POLICY!);
  assert.equal(good.status, 0, good.stderr); assert.equal(good.stderr, "");
  const replies = good.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.length, 3); assert.equal(JSON.parse(replies[2].result.content[0].text).content, "ok");
  assert.equal(readFileSync(resolve(dir, readdirSync(dir)[0]!, "content.bin"), "utf8"), "before");
  const bad = run("not-a-policy"); assert.equal(bad.status, 1); assert.equal(bad.stdout, ""); assert.equal(bad.stderr, "wanda_fs_failed\n");
});
