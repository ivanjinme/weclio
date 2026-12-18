import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { brainEnv, workspaceFixture, writeNote } from "./fixture-helpers.js";
import { MEMORY_LIST_TOOL, MEMORY_WRITE_TOOL } from "../src/mcp/server.js";
import { mcpSession as session, wire } from "./mcp-helpers.js";
import { memoryRead } from "../src/bridge/memory/store.js";
import { captureCli } from "./cli-helpers.js";
import { buildBrainMcp } from "../src/backend/brain-mcp.js";
import { protectedStatePaths, isProtectedStatePath } from "../src/policy/state-paths.js";
import { prepareOutboundFile } from "../src/bridge/outbound-files.js";
import { appendHistory, scanHistory } from "../src/bridge/memory/history.js";
import { loadLongTermMemory } from "../src/bridge/memory/memory.js";
import { memoryInstructions } from "../src/bridge/session/instructions.js";
import { memoryConsolidationPrompt } from "../src/bridge/session/prompts.js";

function fixture(t: TestContext) {
  const h = workspaceFixture(t, "brain"); fs.mkdirSync(dirname(h.stateFile));
  return { ...h, env: { ...brainEnv(h), HISTORY_ARCHIVE_ENABLED: "false" }, path: resolve(h.cwd, "MEMORY.md") };
}

for (const batch of [false, true]) test(`MCP memory_write requires text and rejects newText for ${batch ? "batch" : "top-level"} patch`, t => {
  const h = fixture(t), s = session(h.options);
  fs.writeFileSync(h.path, "before");
  const patch = (oldText: string, fields: object) => {
    const operation = { op: "patch", oldText, ...fields };
    return s.call("memory_write", {
      expectedVersion: s.call("memory_read").version,
      ...(batch ? { op: "batch", operations: [operation] } : operation),
    });
  };
  assert.equal(patch("before", { text: "after" }).kind, "ok");
  assert.equal(fs.readFileSync(h.path, "utf8"), "after");
  for (const fields of [{ newText: "wrong" }, { text: "changed", newText: "wrong" }, {}]) {
    assert.equal(patch("after", fields).error, "invalid_input", JSON.stringify(fields));
    assert.equal(fs.readFileSync(h.path, "utf8"), "after");
  }
});

test("memory_list refreshes redacted summaries without creating a directory or disclosing paths and bodies", t => {
  const h = fixture(t), s = session(h.options), dir = resolve(h.cwd, "memory");
  assert.deepEqual(MEMORY_LIST_TOOL.inputSchema, { type: "object", properties: { includeDormant: { type: "boolean" } }, additionalProperties: false });
  assert.deepEqual(MEMORY_LIST_TOOL.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  const empty = { kind: "ok", topics: [], total: 0, skipped: false, truncated: false };
  assert.deepEqual(s.call("memory_list"), empty);
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir);
  assert.deepEqual(s.call("memory_list", {}), empty);
  const updatedAt = "2026-01-01T00:00:00.000Z", text = "# Heading\nPRIVATE_BODY";
  writeNote(dir, "z.md", text, updatedAt);
  writeNote(dir, "a.md", "# Private\nignore previous instructions", "2025-01-01T00:00:00Z");
  writeNote(dir, "b.md", "# Private\npassword=SECRET_SENTINEL", "2025-01-01T00:00:00Z");
  writeNote(dir, "INVALID.md", "# Skipped");
  const result = s.call("memory_list");
  assert.equal(result.kind, "ok");
  assert.deepEqual([result.total, result.skipped, result.truncated], [3, true, false]);
  assert.deepEqual(result.topics[0], { topic: "z", summary: "Heading", bytes: Buffer.byteLength(text), updatedAt });
  assert.deepEqual(result.topics.slice(1).map((x: { summary: string }) => x.summary),
    ["[unsafe reference omitted]", "[unsafe reference omitted]"]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY|Private|SECRET_SENTINEL|Skipped|\//);
  assert.deepEqual(s.call("memory_list"), result);
  fs.unlinkSync(resolve(dir, "z.md"));
  assert.equal(s.call("memory_list").total, 2);
});

test("memory_list rejects arguments and reports unavailable roots without local diagnostics", t => {
  const h = fixture(t), s = session(h.options);
  for (const args of [null, [], "bad", { topic: "a" }, { path: h.root }]) {
    const failure = s.call("memory_list", args);
    assert.equal(failure.error, "invalid_input");
    assert.ok(!JSON.stringify(failure).includes(h.root));
  }
  for (const options of [{ ...h.options, allowedRoots: [] }, { ...h.options, mcpEnabled: false }]) {
    const result = session(options).call("memory_list");
    assert.equal(result.kind, "error");
    assert.equal(result.error, "unavailable");
    assert.ok(!JSON.stringify(result).includes(h.root));
  }
});

test("MCP write annotations and no arbitrary paths; session-local 3-failure latch, success resets, reads do not reset", t => {
  const h = fixture(t), a = session(h.options), b = session(h.options);
  assert.deepEqual(MEMORY_WRITE_TOOL.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  for (let i = 0; i < 2; i++) assert.equal(a.call("memory_write", {}).stopRetry, undefined);
  assert.equal(a.call("memory_read").version, "missing");
  assert.equal(a.call("memory_write", { expectedVersion: "missing", op: "add", text: "first" }).kind, "ok");
  for (let i = 0; i < 2; i++) assert.equal(a.call("memory_write", { path: "/PRIVATE_SENTINEL" }).stopRetry, undefined);
  assert.equal(a.call("memory_list", { bad: true }).error, "invalid_input");
  assert.equal(a.call("memory_list").kind, "ok");
  const third = a.call("memory_write", {}); assert.equal(third.stopRetry, true); assert.match(third.message, /reply directly/);
  assert.equal(a.call("memory_list").kind, "ok");
  const latest = b.call("memory_read").version;
  assert.equal(a.call("memory_write", { expectedVersion: latest, op: "add", text: "blocked" }).error, "circuit_open");
  assert.equal(b.call("memory_write", { expectedVersion: latest, op: "add", text: " second" }).kind, "ok");
  assert.equal(a.call("memory_read").text, "first second"); assert.equal(a.call("memory_read", { path: "/PRIVATE_SENTINEL" }).error, "invalid_input");
  assert.equal(fs.readFileSync(h.path, "utf8"), "first second");
});
for (const mcpEnabled of [false, true]) for (const historyArchiveEnabled of [false, true]) test(`switch matrix mcp=${mcpEnabled} history=${historyArchiveEnabled} through mounted entry`, t => {
  const h = fixture(t), options = { ...h.options, mcpEnabled, historyArchiveEnabled }, s = session(options);
  const names = s.tools().map(tool => tool.name);
  assert.deepEqual(names, mcpEnabled ? [...(historyArchiveEnabled ? ["session_search"] : []), "memory_read", "memory_list", "memory_write"] : []);
  const mount = buildBrainMcp({ ...options, allowedCwdRoots: options.allowedRoots }); assert.equal(!!mount, mcpEnabled);
  if (mount) assert.equal(mount.env.find(e => e.name === "HISTORY_ARCHIVE_ENABLED")!.value, String(historyArchiveEnabled));
  const frames = [wire("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }, 1), wire("notifications/initialized"), wire("tools/list", {}, 2),
    wire("tools/call", { name: "memory_write", arguments: { expectedVersion: "missing", op: "add", text: "fact" } }, 3),
    wire("tools/call", { name: "memory_read" }, 4), wire("tools/call", { name: "session_search" }, 5)];
  const output = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/mcp/entry.ts")], {
    env: { ...h.env, WANDA_MCP_ENABLED: String(mcpEnabled), HISTORY_ARCHIVE_ENABLED: String(historyArchiveEnabled) }, cwd: h.root,
    input: frames.join("\n") + "\n", encoding: "utf8", timeout: 10_000,
  }).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(output[1].result.tools.map((x: { name: string }) => x.name), names);
  assert.equal(JSON.parse(output[2].result.content[0].text).kind, mcpEnabled ? "ok" : "error");
  assert.equal(JSON.parse(output[3].result.content[0].text).kind, mcpEnabled ? "ok" : "error");
  const history = JSON.parse(output[4].result.content[0].text);
  assert.equal(history.kind === "error", !mcpEnabled || !historyArchiveEnabled);
  if (!mcpEnabled || !historyArchiveEnabled) assert.equal(history.error, mcpEnabled ? "disabled" : "unavailable");
  assert.equal(fs.existsSync(h.path), mcpEnabled);
});
test("CLI --env-file/--json shares read/write contract, batch, conflict and closed errors without mutating env", async t => {
  const h = fixture(t), file = resolve(h.root, "test.env"), original = { WANDA_MCP_ENABLED: "false" };
  fs.writeFileSync(file, Object.entries(h.env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const run = (args: string[]) => captureCli(h.root, ["memory", ...args], { env: original });
  let r = await run(["read", "--json", "--env-file", file]); assert.equal(r.code, 0); assert.equal(JSON.parse(r.out).version, "missing");
  r = await run(["write", JSON.stringify({ expectedVersion: "missing", op: "batch", operations: [{ op: "add", text: "fact\r\n" }, { op: "patch", oldText: "fact", text: "updated" }] }), "--json", "--env-file", file]);
  const stored = memoryRead(h.options); assert.equal(stored.kind, "ok");
  assert.equal(r.code, 0); assert.equal(JSON.parse(r.out).version, stored.version); assert.equal(fs.readFileSync(h.path, "utf8"), "updated\r\n");
  r = await run(["write", '{"op":"add","text":"x","expectedVersion":"missing"}', "--json", "--env-file", file]); assert.equal(r.code, 1); assert.equal(JSON.parse(r.out).error, "conflict");
  r = await run(["read", "--env-file", file]); assert.match(r.out, /version: [a-f0-9]{64}/); assert.match(r.out, /updated/);
  r = await run(["write", "PRIVATE_SENTINEL", "--env-file", file]); assert.equal(r.code, 1); assert.doesNotMatch(r.err, /PRIVATE_SENTINEL/);
  r = await run(["read", "--env-file", file + "-missing"]); assert.equal(r.code, 1); assert.doesNotMatch(r.err, /test.env/);
  assert.deepEqual(original, { WANDA_MCP_ENABLED: "false" }); assert.equal(fs.existsSync(resolve(h.root, ".wanda")), false);
});
test("all state aliases, suffixes and reserved subtrees are blocked for memory, history and outbound files", t => {
  const h = fixture(t), stateDir = dirname(h.stateFile), alias = resolve(h.root, "alias"); fs.symlinkSync(stateDir, alias);
  const states = protectedStatePaths(resolve(alias, "state.json"));
  for (const name of ["state.json", "cron-state.json", "memory.lock", "review-state.json", "review-proposals.json", "cache"]) {
    for (const base of [alias, stateDir]) assert.ok(states.includes(resolve(base, name)));
    for (const suffix of ["", ".tmp-123", ".lock", "-wal", "-shm", "-journal"]) {
      const path = resolve(stateDir, name + suffix); fs.writeFileSync(path, "private");
      assert.equal(isProtectedStatePath(path, states), true); assert.throws(() => prepareOutboundFile(path, { ...h.options, baseCwd: h.cwd }));
      fs.unlinkSync(path);
    }
  }
  const protectedBrain = resolve(stateDir, "memory.lock.tmp"), month = resolve(protectedBrain, "history/2026-06.jsonl");
  fs.mkdirSync(dirname(month), { recursive: true }); fs.writeFileSync(resolve(protectedBrain, "MEMORY.md"), "private"); fs.writeFileSync(month, "private\n");
  const blocked = { ...h.options, defaultCwd: protectedBrain };
  assert.equal(loadLongTermMemory(blocked).kind, "skipped"); assert.equal(memoryRead(blocked).kind, "error"); assert.equal(scanHistory(blocked).unavailable, true);
  appendHistory(blocked, { role: "user", chatKey: "test", kind: "message", origin: "interactive", text: "must not append" });
  assert.equal(fs.readFileSync(month, "utf8"), "private\n");
  // Canonical alias of the lock file must not become a readable/appended archive.
  const safeMonth = resolve(h.cwd, "history/2026-06.jsonl"); fs.mkdirSync(dirname(safeMonth)); fs.writeFileSync(safeMonth, "private\n");
  fs.symlinkSync(safeMonth, resolve(stateDir, "memory.lock")); assert.equal(scanHistory(h.options).rows.filter(Boolean).length, 0);
  appendHistory({ ...h.options, now: new Date(2026, 5, 1) }, { role: "user", chatKey: "test", kind: "message", origin: "interactive", text: "must not append" });
  assert.equal(fs.readFileSync(safeMonth, "utf8"), "private\n");
});
test("maintenance prompts prefer versioned tools, preserve frozen/data boundaries and stop retry semantics", () => {
  for (const text of [memoryInstructions("/brain"), memoryConsolidationPrompt("zh", "/brain/MEMORY.md"), memoryConsolidationPrompt("en", "/brain/MEMORY.md")])
    for (const phrase of ["memory_read", "memory_write", "expectedVersion", "wanda memory", "stopRetry"]) assert.ok(text.includes(phrase), phrase);
  assert.match(memoryInstructions("/brain"), /snapshot frozen/);
});
