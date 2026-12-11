import assert from "node:assert/strict";
import test from "node:test";
import {
  chatAssistantProcess, chatToolCategory, liveChatProcess, uniqueChatProcessSteps,
} from "../lib/chat-process.ts";

const call = (toolCallId, toolName, input = {}) => ({ type: "toolCall", toolCallId, toolName, input });
const result = (toolCallId, toolName, extra = {}) => ({ role: "toolResult", toolCallId, toolName, content: [], ...extra });
const assistant = (content, extra = {}) => ({ role: "assistant", model: "test", provider: "test", content, ...extra });

test("deepseek harness tool names map to the same activity categories as ours", () => {
  const expected = {
    read: "read", read_image: "readImage", grep: "search", glob: "search", ls: "search", find: "search", inspect: "search",
    write: "write", edit: "edit", apply_patch: "edit", bash: "commands", powershell: "commands", terminal_abc: "commands",
    codemode: "code", run_code: "code", web_search: "webSearch", web_fetch: "webFetch", subagent_read: "subagents",
    todo_write: "plan", update_goal: "plan", request_user_input: "questions", ask_user_question: "questions", channel_mention: "tools",
  };
  for (const [name, category] of Object.entries(expected)) assert.equal(chatToolCategory(name), category, name);
});

test("summaries list each recorded call once with safe arguments and settled states", () => {
  const results = new Map([
    ["edit-1", result("edit-1", "edit", {
      isError: false,
      nestedCalls: { calls: [
        { id: "nested-read", name: "read", arguments: { path: "/project/src/private.ts" } },
        { id: "nested-bash", name: "bash", arguments: { command: "printf secret" } },
      ] },
    })],
    ["bash-1", result("bash-1", "bash", { isError: true })],
    ["write-1", result("write-1", "write")],
  ]);
  const message = assistant([
    { type: "thinking", thinking: "Inspect sources" },
    { type: "text", text: "Starting", textSignature: '{"v":1,"phase":"commentary"}' },
    call("edit-1", "edit", { path: "/project/src/app.ts", edits: [{ oldText: "a", newText: "b" }] }),
    call("bash-1", "bash", { command: "rm -rf /" }),
    call("write-1", "write", { path: "/project/out/report.md", content: "SECRET" }),
    call("edit-1", "edit", { path: "/project/src/app.ts" }),
    call("pending", "read", { path: "/project/src/pending.ts" }),
  ]);
  const projection = chatAssistantProcess(message, 2, results);
  assert.deepEqual(projection.tools.map(({ id, category, detail, status }) => ({ id, category, detail, status })), [
    { id: "tool:edit-1", category: "edit", detail: "app.ts", status: undefined },
    { id: "tool:bash-1", category: "commands", detail: undefined, status: "failed" },
    { id: "tool:write-1", category: "write", detail: "report.md", status: undefined },
    { id: "tool:pending", category: "read", detail: "pending.ts", status: undefined },
  ]);
  const steps = uniqueChatProcessSteps(projection.tools);
  assert.equal(steps.filter(({ id }) => id === "tool:edit-1").length, 1, "a repeated call id counts once");
  assert.equal(JSON.stringify(steps).includes("SECRET"), false, "tool arguments and output never enter the summary");
  assert.equal(JSON.stringify(steps).includes("/project"), false, "complete paths never enter the summary");
  assert.deepEqual(projection.analysis, { id: "analysis:2", category: "analysis" });
});

test("a cancelled run marks an unpaired call as stopped rather than failed", () => {
  const projection = chatAssistantProcess(assistant([call("run", "bash")], { stopReason: "aborted" }), 0);
  const live = liveChatProcess(projection.tools, null, 1, []);
  assert.deepEqual(live.steps, [{ id: "tool:run", category: "commands", status: "stopped" }]);
});

test("recorded reasoning stays finished while a tool or the next draft is running", () => {
  const past = { id: "analysis:0", category: "analysis" };
  const thinking = { type: "thinking", thinking: "Next step" };
  const tools = [{ id: "read", name: "read" }];
  const toolDraft = assistant([thinking, call("read", "read")]);
  assert.deepEqual(liveChatProcess([past], toolDraft, 1, tools).steps.map(({ id, status }) => [id, status]), [
    ["analysis:0", undefined], ["analysis:1", undefined], ["tool:read", "running"],
  ]);
  assert.deepEqual(liveChatProcess([past], assistant([thinking]), 1, []).steps, [
    past, { id: "analysis:1", category: "analysis", status: "running" },
  ]);
});

test("live progress promotes the current tool, dedupes, and falls back to confirmed analysis", () => {
  const history = chatAssistantProcess(assistant([call("read-1", "read", { path: "/work/a.ts" })]), 0);
  const live = liveChatProcess(history.tools, null, 4, [{ id: "read-1", name: "read" }, { id: "grep-2", name: "grep" }]);
  assert.deepEqual(live.steps.map(({ id, status }) => [id, status]), [["tool:read-1", "running"], ["tool:grep-2", "running"]]);
  assert.deepEqual(live.live, { category: "search", detail: undefined });

  const withDraft = liveChatProcess([], assistant([call("live-edit", "edit", { path: "/work/b.ts" })]), 1, []);
  assert.deepEqual(withDraft.live, { category: "edit", detail: "b.ts" });
  assert.deepEqual(withDraft.steps.map(({ status }) => status), ["running"], "a draft call runs before execution starts");
  const awaiting = liveChatProcess(history.tools, null, 4, [], new Set(["read-1"]));
  assert.deepEqual(awaiting.steps, [{ id: "tool:read-1", category: "read", detail: "a.ts", status: "running" }]);

  const commentary = assistant([
    { type: "text", text: "First", textSignature: '{"v":1,"phase":"commentary"}' },
    { type: "thinking", thinking: "Now inspect the sources." },
  ]);
  const analysis = liveChatProcess([], commentary, 2, []);
  assert.deepEqual(analysis.live, { category: "analysis", detail: undefined });
  assert.deepEqual(analysis.steps, [{ id: "analysis:2", category: "analysis", status: "running" }]);
  assert.deepEqual(liveChatProcess([], assistant([commentary.content[0]]), 2, []).steps, [],
    "user-facing progress is not duplicated in the analysis group");
});
