import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildTrajectory, findTrajectoryToolSchema, updateTrajectory } = await jiti.import("./trajectory.ts");
const { INITIAL_STREAMING_STATE, reconcileUserMessage, streamReducer } = await jiti.import("./streaming-message.ts");
const { normalizeToolCalls } = await jiti.import("./normalize.ts");
const { buildSessionContext } = await jiti.import("./session-reader.ts");

const text = (value) => ({ type: "text", text: value });
const user = (content) => ({ role: "user", content });
const assistant = (content, extra = {}) => ({
  role: "assistant", model: "actual-model", provider: "test-provider", content, ...extra,
});
const toolCall = (toolCallId, path) => ({
  type: "toolCall", toolCallId, toolName: "read", input: { path },
});
const result = (toolCallId, value, extra = {}) => ({
  role: "toolResult", toolCallId, toolName: "read", isError: false, content: [text(value)], ...extra,
});
const system = (fields) => ({ role: "system", content: "", ...fields });
const schema = (name, property) => ({
  name, description: `Takes ${property}`, parameters: { type: "object", properties: { [property]: { type: "string" } } },
});
const project = (messages, opts = {}) => buildTrajectory({
  messages, entryIds: messages.map((_, i) => `e${i}`), streamState: INITIAL_STREAMING_STATE, ...opts,
});
const viewer = () => {
  let projection;
  return (messages, entryIds, streamState = INITIAL_STREAMING_STATE, runningToolCallIds) => {
    projection = updateTrajectory({ messages, entryIds, streamState, runningToolCallIds }, projection);
    return projection.turns;
  };
};

test("keeps parallel same-name tool calls with their assistant and matches reverse results by ID", () => {
  const turns = project([
    user("Check the files"),
    assistant([toolCall("a", "first"), toolCall("b", "second")]),
    result("b", "read: permission denied", { isError: true, durationMs: 20 }),
    result("a", "first file found", { durationMs: 40 }),
    assistant([toolCall("retry-b", "second")]),
    result("retry-b", "second file found"),
    user("Thanks"), assistant([text("Done")]),
  ]);

  assert.equal(turns.length, 2);
  const [prompt, initial, retry] = turns[0].rows;
  assert.equal(prompt.input, "Check the files");
  assert.deepEqual(turns[0].rows.map((row) => row.kind), ["user", "assistant", "assistant"]);
  assert.deepEqual(initial.children.map((row) => [JSON.parse(row.input).path, row.output, row.status, row.durationMs]), [
    ["first", "first file found", "success", 40],
    ["second", "read: permission denied", "error", 20],
  ]);
  assert.equal(retry.children[0].output, "second file found");
  assert.equal(retry.children[0].status, "success");
  assert.notEqual(retry.children[0].id, initial.children[1].id);
  assert.equal(turns[1].rows[1].output, "Done");
});

test("keeps assistant and tool keys through deltas and completion without appending a duplicate", () => {
  const render = viewer();
  const messages = [{ ...user("Read it"), timestamp: 90 }];
  const entryIds = ["e0"];
  const draft = assistant([text("Looking")], { timestamp: 100, stopReason: "pending" });
  const snapshot = streamReducer(INITIAL_STREAMING_STATE, { type: "snapshot", message: draft });
  const streamState = streamReducer(snapshot, { type: "delta", event: {
    type: "toolcall_end", contentIndex: 2, toolCall: { id: "call", name: "read", arguments: { path: "file" } },
  } });
  const initial = render(messages, entryIds, snapshot)[0].rows[1];
  const live = render(messages, entryIds, streamState)[0].rows[1];
  assert.equal(live.status, "running");
  assert.equal(live.output, "Looking");
  assert.equal(live.children[0].schemaSource, undefined);
  assert.equal(live.id, initial.id);

  const complete = assistant([text("Looking now"), toolCall("call", "file")], {
    timestamp: 100, stopReason: "toolUse", durationMs: 15,
  });
  const messageEnd = render([...messages, complete], entryIds, streamState)[0];
  assert.equal(messageEnd.rows.length, 2);
  assert.equal(messageEnd.rows[1].id, live.id);
  assert.equal(messageEnd.rows[1].children[0].id, live.children[0].id);
  assert.deepEqual(messageEnd.rows[1].children[0].schemaSource, { assistantIndex: 1, toolName: "read" });
  assert.equal(messageEnd.rows[1].output, "Looking now");
  assert.equal(messageEnd.rows[1].durationMs, 15);
  assert.equal(messageEnd.rows[1].status, "success");

  const afterReload = render([...messages, { ...complete, timestamp: 116 }], ["e0", "e1"])[0];
  assert.equal(afterReload.rows[1].id, live.id);
  assert.equal(afterReload.rows[1].children[0].id, live.children[0].id);
  assert.equal(afterReload.rows[1].timestamp, 116);

  // A new response can repeat the same opening words as the previous response.
  const later = project([...messages, complete], { streamState: {
    isStreaming: true, streamingMessage: { ...draft, timestamp: 120 },
  } })[0];
  assert.equal(later.rows.length, 3);
  assert.notEqual(later.rows[1].id, later.rows[2].id);
  assert.equal(later.rows[2].status, "running");

  const a = { ...complete, responseId: "response-a" };
  const b = { ...draft, responseId: "response-b" };
  assert.equal(project([...messages, a], { streamState: { isStreaming: true, streamingMessage: b } })[0].rows.length, 3);
});

test("keeps selections through optimistic user confirmation, SSE settlement, and JSONL reread", () => {
  const entries = [];
  function persist(message, completedAt, id) {
    entries.push({ type: "message", message, id, parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date(completedAt).toISOString() });
  }
  const read = () => buildSessionContext(JSON.parse(JSON.stringify(entries)), undefined, { deferThinking: true });
  const prompt = { ...user([text("Read these")]), timestamp: 100 };
  persist({ ...prompt, timestamp: 10 }, 10, "previous-u");
  persist(assistant([text("Done")], { timestamp: 16 }), 20, "previous-a");
  const { messages: oldMessages, entryIds } = read();
  const render = viewer();
  const optimistic = { ...user("Read these"), timestamp: 95 };
  const initial = render([...oldMessages, optimistic], entryIds);
  const delivered = reconcileUserMessage([...oldMessages, optimistic], optimistic, prompt);
  assert.equal(render(delivered, entryIds)[1].rows[0].id, initial[1].rows[0].id);
  persist(prompt, 105, "u");

  const complete = assistant([
    { type: "thinking", thinking: "private to the details panel" },
    { type: "toolCall", id: "first", name: "read", arguments: { path: "same" } },
    { type: "toolCall", id: "second", name: "read", arguments: { path: "same" } },
  ], { timestamp: 110, stopReason: "toolUse" });
  const stream = streamReducer(INITIAL_STREAMING_STATE, { type: "snapshot", message: complete });
  const live = render(delivered, entryIds, stream);
  persist(complete, 200, "tool-assistant");
  const secondResult = result("second", "second result");
  const firstResult = result("first", "first result");
  persist(secondResult, 220, "second-result");
  persist(firstResult, 240, "first-result");
  const settled = [...delivered, normalizeToolCalls(complete), secondResult, firstResult];
  const final = assistant([text("Done")], { timestamp: 250, stopReason: "stop" });
  const finalDraft = render(settled, entryIds, streamReducer(INITIAL_STREAMING_STATE, { type: "snapshot", message: final }));
  const liveTurn = render([...settled, final], entryIds)[1];
  assert.equal(liveTurn.rows[1].id, live[1].rows[1].id);
  assert.equal(liveTurn.rows[2].id, finalDraft[1].rows[2].id);
  persist(final, 400, "final");

  const canonical = read();
  const reloaded = render(canonical.messages, canonical.entryIds);
  const turn = reloaded[1];
  assert.equal(turn.id, initial[1].id);
  assert.deepEqual(reloaded[0].rows.map(({ id }) => id), initial[0].rows.map(({ id }) => id));
  assert.deepEqual(turn.rows.map(({ id }) => id), liveTurn.rows.map(({ id }) => id));
  assert.notEqual(turn.rows[2].id, reloaded[0].rows[1].id);
  assert.deepEqual(turn.rows[1].deferredThinking, { entryId: "tool-assistant", blockIndices: [0] });
  assert.equal(turn.rows[1].timestamp, 200);
  assert.equal(turn.rows[2].timestamp, 400);
  assert.deepEqual(turn.rows[1].children.map((row) => [row.id, row.output]), [
    [live[1].rows[1].children[0].id, "first result"], [live[1].rows[1].children[1].id, "second result"],
  ]);
  const subsequentReread = read();
  assert.deepEqual(render(subsequentReread.messages, subsequentReread.entryIds), reloaded);
});

test("keeps a streamed response and tool row selected when reconnect skips message_end", () => {
  const prompt = { ...user("Read it"), timestamp: 100 };
  const reply = assistant([toolCall("read-1", "file")], { timestamp: 110, responseId: "response-1" });
  const stream = { isStreaming: true, streamingMessage: reply };
  const entries = [
    { type: "message", id: "u", parentId: null, timestamp: new Date(100).toISOString(), message: prompt },
    { type: "message", id: "a", parentId: "u", timestamp: new Date(200).toISOString(), message: { ...reply, stopReason: "toolUse" } },
  ];
  const canonical = buildSessionContext(entries);
  const render = viewer();
  const draft = render([prompt], ["u"], stream)[0].rows[1];
  const [, recovered] = render(canonical.messages, canonical.entryIds)[0].rows;
  assert.equal(recovered.timestamp, 200);
  assert.equal(recovered.id, draft.id);
  assert.equal(recovered.children[0].id, draft.children[0].id);
});

test("does not reuse a streamed response ID across turns or for ambiguous snapshot matches", () => {
  const prompt = { ...user("Read it"), timestamp: 100 };
  const reply = assistant([text("Done")], { timestamp: 110, responseId: "response-1" });
  const stream = { isStreaming: true, streamingMessage: reply };
  for (const messages of [[prompt, user("Again"), reply], [prompt, reply, { ...reply }]]) {
    const render = viewer();
    const draft = render([prompt], ["u"], stream)[0].rows[1];
    const rows = render(messages, ["u", "a", "b"]).flatMap((turn) => turn.rows);
    assert.ok(rows.every((row) => row.id !== draft.id));
  }
});

test("does not carry a selection over to a different or ambiguously reused tool-call identity on reread", () => {
  const render = viewer();
  const prompt = { ...user("Repeat"), timestamp: 80 };
  const old = assistant([toolCall("keep", "selected"), toolCall("replaced", "never select the other tool")], { timestamp: 90 });
  const selected = render([prompt, old], [])[0].rows[1].children;
  const different = assistant([toolCall("new", "other"), toolCall("new-two", "other two")], { timestamp: 100 });
  const reused = assistant([toolCall("keep", "one"), toolCall("keep", "two")], { timestamp: 110 });
  const snapshot = render([{ ...prompt }, different, reused], ["u", "a", "b"])[0];
  const children = snapshot.rows.slice(1).flatMap((row) => row.children);
  assert.equal(new Set(children.map(({ id }) => id)).size, children.length);
  assert.ok(children.every(({ id }) => selected.every((prior) => id !== prior.id)));
});

test("does not match repeated users or text-only responses without a unique fingerprint", () => {
  const sameUser = { ...user([text("Repeat")]), timestamp: 90 };
  const answer = assistant([text("Same answer")], { timestamp: 100, stopReason: "stop" });
  const before = [sameUser, answer, { ...answer, timestamp: 101 }];
  const render = viewer();
  const [live] = render(before, []);
  const [reloaded] = render(before.map((message) => ({ ...message })), ["u", "a1", "a2"]);
  assert.equal(live.rows[0].id, reloaded.rows[0].id);
  assert.ok(reloaded.rows.slice(1).every(({ id }) => live.rows.every((prior) => prior.id !== id)));

  const duplicate = viewer();
  const [selectedUser] = duplicate([sameUser], []);
  const users = duplicate([{ ...sameUser }, { ...sameUser }], ["u1", "u2"]);
  assert.ok(users.every(({ id }) => id !== selectedUser.id));
  const switched = viewer();
  const call = assistant([toolCall("reused-call-id", "old")], { timestamp: 100 });
  const [selectedTool] = switched([sameUser, call], []);
  const [other] = switched([{ ...sameUser, timestamp: 110 }, assistant([toolCall("reused-call-id", "new")])], ["u", "a"]);
  assert.notEqual(other.rows[1].children[0].id, selectedTool.rows[1].children[0].id);
});

test("only projects the draft on text deltas and updates running tools without mutating history", () => {
  const render = viewer();
  let serialized = 0;
  const call = { ...toolCall("pending", "file"), input: { toJSON: () => { serialized++; return { path: "file" }; } } };
  const messages = [user("Old"), assistant([call]), user("Current")];
  const entryIds = ["old-u", "old-a", "u"];
  const baseline = render(messages, entryIds);
  const stream = streamReducer(INITIAL_STREAMING_STATE, {
    type: "snapshot", message: assistant([text("Live")], { timestamp: 12 }),
  });
  const delta = streamReducer(stream, { type: "delta", event: { type: "text_delta", contentIndex: 0, delta: " text" } });
  for (const state of [stream, delta]) {
    const turns = render(messages, entryIds, state);
    assert.equal(turns[0], baseline[0]);
    assert.equal(turns[1].rows[0], baseline[1].rows[0]);
    assert.equal(turns[1].rows[1].output, state.streamingMessage.content[0].text);
  }
  const running = new Set(["pending"]);
  const active = render(messages, entryIds, stream, running);
  assert.equal(active[0].rows[1].children[0].status, "running");
  assert.equal(render(messages, entryIds, delta, running)[0], active[0]);
  assert.equal(render(messages, entryIds)[0], baseline[0]);
  assert.equal(baseline[0].rows[1].children[0].status, "missing");
  assert.equal(serialized, 1);
});

test("derives duration only from measured values and tool status only from actual signals", () => {
  const messages = [
    { ...user("Run"), timestamp: 10 },
    assistant([toolCall("active", "one"), toolCall("lost", "two"), toolCall("done", "three")], { timestamp: 90 }),
    result("done", "Complete", { timestamp: 92, durationMs: 0 }),
    assistant([text("partial")], { stopReason: "error", errorMessage: "Request failed", timestamp: 110, durationMs: -1 }),
    assistant([], { stopReason: "aborted", errorMessage: "The request was aborted", timestamp: 120 }),
    assistant([], { model: "", timestamp: NaN }),
  ];
  const [prompt, called, failed, aborted, legacy] = project(messages, {
    runningToolCallIds: new Set(["active", "done", "unknown-id"]),
  })[0].rows;
  assert.equal(prompt.timestamp, 10);
  assert.equal(called.timestamp, 90);
  assert.deepEqual(called.children.map((row) => [row.status, row.timestamp, row.durationMs]), [
    ["running", undefined, undefined], ["missing", undefined, undefined], ["success", 92, 0],
  ]);
  assert.equal(called.durationMs, undefined);
  assert.equal(project(messages)[0].rows[1].children[0].status, "missing");
  assert.equal(failed.status, "error");
  assert.equal(failed.output, "partial\nRequest failed");
  assert.equal(failed.durationMs, undefined);
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.output, "The request was aborted");
  assert.equal(legacy.model, undefined);
  assert.equal(legacy.timestamp, undefined);
});

test("projects only explicit nested calls; leaves an unpaired result at its actual level", () => {
  const [turn] = project([
    result("orphan", "orphan output", { isError: undefined }),
    assistant([toolCall("parent", "file")]),
    result("parent", "parent output", {
      nestedCalls: { complete: false, calls: [
        { id: "sub-1", name: "grep", arguments: { pattern: "foo" }, status: "ok", durationMs: 15.5 },
        { id: "sub-2", name: "read", status: "error", error: "Not found" },
        { id: "sub-3", name: "read", argumentsBytes: 10000, status: "unfinished" },
      ] },
    }),
  ]);
  const [orphan, response] = turn.rows;
  assert.equal(orphan.output, "orphan output");
  assert.equal(orphan.input, undefined);
  assert.equal(orphan.status, undefined);
  assert.equal(orphan.children, undefined);
  assert.equal(orphan.schemaSource, undefined);
  const [parent] = response.children;
  assert.equal(parent.output, "parent output");
  assert.deepEqual(parent.schemaSource, { assistantIndex: 1, toolName: "read" });
  assert.ok(parent.children.every((row) => row.schemaSource === undefined));
  assert.deepEqual(parent.children.map((row) => [row.label, row.status, row.output, row.durationMs]), [
    ["grep", "success", undefined, 15.5], ["read", "error", "Not found", undefined], ["read", "missing", undefined, undefined],
  ]);
  assert.deepEqual(JSON.parse(parent.children[0].input), { pattern: "foo" });
  assert.equal(parent.children[2].input, undefined);
  assert.equal(new Set(parent.children.map((row) => row.id)).size, 3);
});

test("keeps only recorded assistant usage, including explicit zero counts and costs", () => {
  const usage = {
    input: 25, output: 19, cacheRead: 4, cacheWrite: 0, reasoning: 0, totalTokens: 48,
    cost: { input: 0.000004, cacheRead: 0, total: 0.000012, totalFromProvider: true },
    privateDetails: "provider internals",
  };
  const [, response, legacy, partial, empty] = project([
    user("Check usage"),
    assistant([], { usage }),
    assistant([]),
    assistant([], { usage: { output: 0, input: -1, cacheRead: "1", totalTokens: Infinity } }),
    assistant([], { usage: { cost: {} } }),
  ])[0].rows;
  assert.deepEqual(response.usage, {
    tokens: { input: 25, output: 19, cacheRead: 4, cacheWrite: 0, reasoning: 0, totalTokens: 48 },
    cost: { input: 0.000004, cacheRead: 0, total: 0.000012 },
    costFromProvider: true,
  });
  assert.equal(legacy.usage, undefined);
  assert.deepEqual(partial.usage, { tokens: { output: 0 } });
  assert.equal(empty.usage, undefined);
});

test("keeps recorded tool usage separate from assistant usage", () => {
  const [, response] = project([
    user("Check tool usage"),
    assistant([toolCall("measured", "file"), toolCall("legacy", "file")]),
    result("measured", "Done", { usage: { input: 3, output: 0, cost: { total: 0 } } }),
    result("legacy", "Done"),
  ])[0].rows;
  assert.deepEqual(response.children[0].usage, { tokens: { input: 3, output: 0 }, cost: { total: 0 } });
  assert.equal(response.children[1].usage, undefined);
  assert.equal(response.usage, undefined);
});

test("does not treat a streaming snapshot's provisional usage or deferred blocks as historical", () => {
  const streamingMessage = assistant([{ type: "thinking", thinking: "Not yet recorded", deferred: true }], {
    usage: { input: 0, output: 0, totalTokens: 0 },
  });
  const live = project([user("Run")], {
    entryIds: ["prompt", "not-the-draft"], streamState: { isStreaming: true, streamingMessage },
  })[0].rows[1];
  assert.equal(live.usage, undefined);
  assert.equal(live.deferredThinking, undefined);
  assert.equal(live.thinking, undefined);
});

test("keeps loaded plain text and gives only non-redacted historical deferred thinking a load reference", () => {
  const turns = project([
    user([
      text("  exact <b>plain text</b>  "),
      { type: "image", source: { type: "url", url: "file:///private/attachment.png" } },
      { type: "image", mimeType: "image/png", data: "BASE64NOTTEXT" },
    ]),
    assistant([
      { type: "thinking", thinking: "Loaded thinking", thinkingSignature: "signature" },
      { type: "thinking", thinking: "Deferred", deferred: true },
      { type: "thinking", thinking: "Redacted", redacted: true },
      text("\n"),
      { type: "thinking", thinking: "Redacted and deferred", redacted: true, deferred: true, thinkingSignature: "opaque signature" },
      { type: "thinking", thinking: "", deferred: true },
    ]),
    { role: "custom", customType: "hidden", display: false, content: "hidden content" },
    { role: "custom", customType: "compaction", display: true, content: "Earlier exchange summarized" },
  ]);
  const [prompt, response, custom, compaction] = turns[0].rows;
  assert.equal(prompt.input, "  exact <b>plain text</b>  ");
  assert.equal(response.thinking, "Loaded thinking");
  assert.deepEqual(response.deferredThinking, { entryId: "e1", blockIndices: [1, 5] });
  assert.equal(response.output, undefined);
  assert.equal(response.input, undefined);
  assert.equal(custom.output, "hidden content"); // `display: false` collapses, not restricts, this message in Chat.
  assert.equal(compaction.output, "Earlier exchange summarized");
  assert.doesNotMatch(JSON.stringify(turns), /signature|BASE64NOTTEXT|attachment\.png|Deferred|Redacted/);
  const noEntry = project([assistant([{ type: "thinking", thinking: "", deferred: true }])], { entryIds: [] })[0].rows[0];
  assert.equal(noEntry.deferredThinking, undefined);
  assert.deepEqual(project([]), []);
});

test("lazily resolves the tool version recorded before a call, with addition winning over same-message removal", () => {
  const oldSchema = schema("read", "path");
  const newSchema = schema("read", "uri");
  let schemaReads = 0;
  const messages = [
    user("Read this"),
    system({ toolsAdded: [oldSchema] }),
    assistant([toolCall("old", "file")]),
    system({ toolsAdded: [newSchema], toolsRemoved: [{ name: "read" }] }),
    assistant([toolCall("new", "file")]),
    system({ toolsRemoved: [{ name: "read" }] }),
    assistant([toolCall("removed", "file")]),
    {
      role: "system", content: "", get toolsAdded() {
        schemaReads++;
        return [oldSchema];
      },
    },
    assistant([toolCall("readded", "file")]),
  ];
  const sources = project(messages)[0].rows.flatMap((row) => row.children?.map((call) => call.schemaSource) ?? []);
  assert.equal(schemaReads, 0);
  assert.deepEqual(sources, [2, 4, 6, 8].map((assistantIndex) => ({ assistantIndex, toolName: "read" })));
  assert.deepEqual(sources.map((source) => findTrajectoryToolSchema(messages, source)), [oldSchema, newSchema, undefined, oldSchema]);
  assert.equal(schemaReads, 1);
});

test("projects legacy system messages with null content and resolves their tool schemas", () => {
  const recorded = schema("read", "path");
  const timestamp = "2026-01-01T00:00:01.000Z";
  const { messages, entryIds } = buildSessionContext([
    { type: "message", id: "s", parentId: null, timestamp, message: system({ content: null, toolsAdded: [recorded] }) },
    { type: "message", id: "a", parentId: "s", timestamp, message: assistant([
      { type: "toolCall", id: "legacy", name: "read", arguments: { path: "file" } },
    ]) },
  ]);
  const [systemRow, response] = project(messages, { entryIds })[0].rows;
  assert.equal(systemRow.label, "System");
  assert.equal(systemRow.output, undefined);
  assert.deepEqual(findTrajectoryToolSchema(messages, response.children[0].schemaSource), recorded);
});

test("does not infer missing tool definitions from prompt text, other tools, or future messages", () => {
  const messages = [
    system({ content: "read(path: string)", sections: { tools: "- read: Read files" }, toolsAdded: [schema("write", "path")] }),
    assistant([toolCall("old", "file"), { ...toolCall("unnamed", "file"), toolName: " " }]),
    system({ toolsAdded: [schema("read", "path")] }),
  ];
  const [legacy, unnamed] = project(messages)[0].rows[1].children;
  assert.deepEqual(legacy.schemaSource, { assistantIndex: 1, toolName: "read" });
  assert.equal(findTrajectoryToolSchema(messages, legacy.schemaSource), undefined);
  assert.equal(unnamed.schemaSource, undefined);
  assert.equal(findTrajectoryToolSchema(messages, unnamed.schemaSource), undefined);
  assert.equal(findTrajectoryToolSchema(messages, { assistantIndex: 3, toolName: "read" }), undefined);
});

test("uses the reader's selected branch and retains real measured fields after replay", () => {
  const entry = (id, parentId, message) => ({ id, parentId, type: "message", timestamp: "2026-01-01T00:00:01.000Z", message });
  const original = schema("read", "path");
  const sibling = schema("read", "uri");
  const entries = [
    entry("s1", null, system({ toolsAdded: [original] })),
    entry("u1", "s1", user("Start")),
    {
      id: "c1", parentId: "u1", type: "compaction", timestamp: "2026-01-01T00:00:01.000Z",
      summary: "Earlier exchange summarized", firstKeptEntryId: "u1", tokensBefore: 50000,
      systemMessage: system({ toolsAdded: [original] }),
    },
    entry("a1", "c1", assistant([
      { type: "toolCall", id: "chosen", name: "read", arguments: { path: "selected" } },
      { type: "thinking", thinking: "Historical public thinking" },
      { type: "thinking", thinking: "Historical redacted thinking", redacted: true },
    ], { durationMs: 11, usage: { input: 16, output: 2 } })),
    entry("r1", "a1", result("chosen", "Selected", { durationMs: 31 })),
    entry("s2", "u1", system({ toolsAdded: [sibling], toolsRemoved: [{ name: "read" }] })),
    entry("a2", "s2", assistant([text("Sibling branch"), toolCall("sibling", "file")])),
  ];
  const { messages, entryIds } = buildSessionContext(entries, "r1", { deferThinking: true });
  const [, turn] = project(messages, { entryIds });
  assert.equal(turn.rows.length, 3);
  const [, compaction, response] = turn.rows;
  assert.equal(compaction.output, "Earlier exchange summarized");
  assert.equal(response.durationMs, 11);
  assert.deepEqual(response.usage, { tokens: { input: 16, output: 2 } });
  assert.deepEqual(response.deferredThinking, { entryId: "a1", blockIndices: [1] });
  const [call] = response.children;
  assert.equal(call.durationMs, 31);
  assert.equal(call.output, "Selected");
  assert.deepEqual(findTrajectoryToolSchema(messages, call.schemaSource), original);
  assert.doesNotMatch(JSON.stringify(turn), /Sibling branch/);
  const selectedSibling = buildSessionContext(entries, "a2");
  const siblingCall = project(selectedSibling.messages)[1].rows[2].children[0];
  assert.deepEqual(findTrajectoryToolSchema(selectedSibling.messages, siblingCall.schemaSource), sibling);
});

test("retains persisted turn and row keys when prepending complete older turns", () => {
  const recent = [user("Recent"), assistant([toolCall("recent", "file")])];
  const [withoutPrefix] = project(recent, { entryIds: ["recent-u", "recent-a"] });
  const withPrefix = project([user("Older"), ...recent], { entryIds: ["older-u", "recent-u", "recent-a"] });
  const [originalCall] = withoutPrefix.rows[1].children;
  const [prependedCall] = withPrefix[1].rows[1].children;
  assert.equal(withPrefix[1].id, withoutPrefix.id);
  assert.equal(withPrefix[1].rows[1].id, withoutPrefix.rows[1].id);
  assert.equal(prependedCall.id, originalCall.id);
  assert.equal(originalCall.schemaSource.assistantIndex, 1);
  assert.equal(prependedCall.schemaSource.assistantIndex, 2);
});
