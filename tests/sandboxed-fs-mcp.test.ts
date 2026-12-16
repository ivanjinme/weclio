import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { SandboxedFsMcpSession } from "../src/mcp/sandboxed-fs-server.js";
import { sandboxedFsEnvironment } from "../src/mcp/sandboxed-fs-entry.js";
import { buildSandboxedFsMcp } from "../src/backend/sandboxed-fs-mcp.js";
import { MCP_VERSIONS } from "../src/mcp/protocol.js";
import { workspaceFixture } from "./fixture-helpers.js";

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

test("isolated stdio entry has a minimal environment, rejects malformed policy and sends protocol-only output", t => {
  const { cwd, stateFile } = workspaceFixture(t);
  const server = buildSandboxedFsMcp({ enforceRoots: true, allowedRoots: [cwd] }, { stateFile, defaultCwd: cwd })!;
  assert.equal(server.name, "wanda-fs");
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
  assert.deepEqual(sandboxedFsEnvironment({ ...env, OTHER: "ignored", PATH: "/untrusted", WANDA_PI_BRAIN_MCP: "ignored" }), env);
  const input = [init, ready, call("fs_write", { path: "relative", content: "ok" }), call("fs_read", { path: "relative" })].join("\n");
  const run = (policy: string) => spawnSync(server.command, server.args, { env: { ...env, WANDA_FS_POLICY: policy }, input, encoding: "utf8", timeout: 10000 });
  const good = run(env.WANDA_FS_POLICY!);
  assert.equal(good.status, 0, good.stderr); assert.equal(good.stderr, "");
  const replies = good.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.length, 3); assert.equal(JSON.parse(replies[2].result.content[0].text).content, "ok");
  const bad = run("not-a-policy"); assert.equal(bad.status, 1); assert.equal(bad.stdout, ""); assert.equal(bad.stderr, "wanda_fs_failed\n");
});
