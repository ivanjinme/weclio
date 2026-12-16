import assert from "node:assert/strict";
import test from "node:test";
import { busySetup } from "./busy-helpers.js";
import { until } from "./fixture-helpers.js";
import { registerSecret } from "../src/core/secrets.js";
import { scanHistory } from "../src/bridge/memory/history.js";
import { rawTurnText, turnText, viewTurnText } from "../src/bridge/session/turn-tracker.js";

const key = "sk-ant-" + "fixture_".repeat(4);
const hidden = "[credential hidden]";
const message = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

for (const kind of ["agy", "pi", "claude", "codex"] as const) {
  test(kind + ": channel events hide cumulative output, tool summaries and async results", async t => {
    const h = busySetup(t, kind);
    await h.manager.prompt("1", "task");
    const start = h.events.find(e => e.kind === "turn-start")!;
    const id = start.turn.sessionId;
    const earlier = start.turn.completedSegments;
    for (const c of key) {
      h.update(id, message(c));
      const event = h.events.at(-1)!;
      assert.ok(event.kind === "turn-update");
      assert.equal(event.turn, start.turn);
      const snapshot = h.manager.snapshot("1").turn!;
      assert.equal(rawTurnText(snapshot), hidden);
      assert.equal(structuredClone(snapshot).currentSegmentText, hidden);
      assert.equal(event.turn.currentSegmentText, hidden);
      assert.equal(structuredClone(event.turn).currentSegmentText, hidden);
      assert.equal(turnText(event.turn, true), hidden);
    }
    h.update(id, { sessionUpdate: "usage_update" });
    assert.deepEqual(earlier, []);
    assert.deepEqual(start.turn.completedSegments, [hidden]);
    assert.deepEqual(h.manager.snapshot("1").turn?.completedSegments, [hidden]);
    h.update(id, { sessionUpdate: "tool_call", toolCallId: "1", title: "read " + key });
    assert.equal(start.turn.activeTools.get("1")?.title, "read " + hidden);
    h.update(id, { sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
    assert.equal(start.turn.lastFinishedTool, "read " + hidden);
    h.update(id, message("-----BEGIN PRIVATE KEY-----\nbody"));
    h.update(id, { sessionUpdate: "usage_update" });
    h.update(id, message("more\n-----END PRIVATE KEY-----\nDone"));
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await until(() => h.events.some(e => e.kind === "turn-end"));
    const end = h.events.find(e => e.kind === "turn-end")!;
    assert.equal(rawTurnText(end.turn), hidden + "\n\n" + hidden + "\nDone");
    assert.equal(turnText(end.turn), rawTurnText(end.turn));
    h.update(id, message("async " + key.slice(0, 8)));
    h.update(id, message(key.slice(8)));
    h.manager["asyncOutput"].flush("1");
    assert.equal(h.events.find(e => e.kind === "async-output")?.text, "async " + hidden);
  });
}

for (const [name, parts, leaked] of [
  ["registered", ["regFront", "regTail"], /regFront|regTail/],
  ["vendor", ["sk-ant-FIRST", "LAST".repeat(6) + "."], /sk-ant|FIRST|LAST/],
  ["long vendor", ["sk-" + "FIRST".repeat(6), "LAST."], /sk-|FIRST|LAST/],
  ["PEM", ["-----BEGIN PRI", "VATE KEY-----\nprivateBody", "\n-----END PRIVATE KEY-----"], /BEGIN|VATE KEY|privateBody|END PRIVATE/],
] as const) test("foreground " + name + " credentials across usage boundaries stay out of views and history", async t => {
  const h = busySetup(t, "pi");
  if (name === "registered") registerSecret(parts.join(""));
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  const views: string[] = [];
  for (const part of ["First paragraph", "Second paragraph", ...parts, "Finished"]) {
    for (const update of [message(part), { sessionUpdate: "usage_update" }]) {
      h.update(id, update);
      const event = h.events.at(-1)!;
      assert.ok(event.kind === "turn-update");
      for (const turn of [event.turn, h.manager.snapshot("1").turn!]) {
        views.push(rawTurnText(structuredClone(turn)), turnText(turn, true));
      }
    }
  }
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  const archived = scanHistory(h.manager.memoryOptions()).rows.find(row => row.role === "assistant")!;
  for (const text of [rawTurnText(end.turn), turnText(end.turn), archived.text]) {
    assert.doesNotMatch(text, leaked);
    assert.ok(text.startsWith("First paragraph\n\nSecond paragraph\n\n" + hidden));
    assert.ok(text.endsWith("\n\nFinished"));
  }
  for (const view of views) assert.doesNotMatch(view, leaked);
});

const bearerToken = "test.value_0123456789";
const header = "Authorization: Bearer " + bearerToken;
const repeated = "Repeated: " + bearerToken;
const splitHeaders = [".", ",", ")", "Finished"].flatMap(suffix =>
  Array.from({ length: header.length - 1 }, (_, i) => {
    const cut = i + 1;
    return ["header cut " + cut + " before " + suffix, [header.slice(0, cut), header.slice(cut), repeated + suffix], suffix] as const;
  }));
for (const [name, parts, suffix] of [
  ["header at end", [header, repeated]],
  ["newline", [header + "\n", repeated]],
  ["other logs", ["Connecting\n" + header + "\nConnected", repeated]],
  ["intervening paragraphs", [header, "Other output", "Another paragraph", repeated]],
  ["earlier repeat", [repeated, "Before header", header]],
  ["split repeat", [header + "\n", repeated.slice(0, -8), repeated.slice(-8)]],
  ["split repeat before text", [header + "\n", repeated.slice(0, -8), repeated.slice(-8), "Finished"]],
  ["trailing period", [header + "\n", repeated + "."]],
  ["attached prefix", [header + "\n", "prefix" + bearerToken.slice(0, -8), bearerToken.slice(-8) + "."]],
  ["split header", [header.slice(0, 16), header.slice(16), repeated]],
  ["punctuated header", [header + "...\n", repeated + "Finished"], "Finished"],
  ["punctuated header cut", [header.slice(0, -8), header.slice(-8) + "...", repeated + "Finished"], "Finished"],
  ...splitHeaders,
] as const) test("foreground Bearer repeats stay local to a turn: " + name, async t => {
  const h = busySetup(t, "pi");
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  const views: string[] = [];
  let wire = "";
  for (const part of parts) {
    wire += part;
    for (const update of [message(part), { sessionUpdate: "usage_update" }]) {
      h.update(id, update);
      const event = h.events.at(-1)!;
      assert.ok(event.kind === "turn-update");
      if (suffix || wire.includes(header)) for (const turn of [event.turn, h.manager.snapshot("1").turn!])
        views.push(rawTurnText(structuredClone(turn)), turnText(turn, true));
    }
  }
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  const archived = scanHistory(h.manager.memoryOptions()).rows.find(row => row.role === "assistant")!;
  for (const text of [rawTurnText(end.turn), turnText(end.turn), archived.text]) {
    assert.equal(text.split(hidden).length, 3);
    if (suffix) assert.ok(text.endsWith(hidden + suffix));
    if (name === "split repeat before text") assert.ok(text.endsWith("Repeated: " + hidden + "\n\nFinished"));
    if (name === "trailing period") assert.ok(text.endsWith("Repeated: " + hidden + "."));
    if (name === "attached prefix") assert.ok(text.endsWith("prefix" + hidden + "."));
    views.push(text);
  }
  for (const view of views) assert.doesNotMatch(view, /test\.value|23456789/);
  assert.equal(viewTurnText({ completedSegments: [], currentSegmentText: repeated }), repeated);
});

for (const [parts, expected] of [
  [["Use git", "Ask AI", "from github"], "Use git\n\nAsk AI\n\nfrom github"],
  [["hello", key], "hello\n\n" + hidden],
  [["hello", key.slice(0, 10), key.slice(10) + " done"], "hello\n\n" + hidden + " done"],
] as const) test("foreground segment boundaries preserve ordinary text: " + expected.replaceAll("\n\n", " / "), async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  for (const part of parts) {
    h.update(id, message(part));
    h.update(id, { sessionUpdate: "usage_update" });
  }
  const preview = turnText(h.manager.snapshot("1").turn!, true);
  if (parts[0] === "hello") assert.equal(preview, expected);
  else assert.ok(preview.startsWith("Use git\n\nAsk AI\n\n"));
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(rawTurnText(end.turn), expected);
  assert.equal(turnText(end.turn), expected);
  assert.equal(scanHistory(h.manager.memoryOptions()).rows.find(row => row.role === "assistant")!.text, expected);
});

test("truncated foreground text still hides a credential prefix across usage boundaries", () => {
  assert.equal(viewTurnText({ completedSegments: ["sk-ant-FIRST"], currentSegmentText: "LAST", textTruncated: true })
    .replaceAll(hidden, "").trim(), "[output truncated]");
});

test("turn views follow registry changes and withhold interrupted credentials without exposing errors", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const turn = h.events.find(e => e.kind === "turn-start")!.turn;
  const exact = "offline_custom_credential";
  h.update(turn.sessionId, message(exact));
  assert.equal(turn.currentSegmentText, exact);
  registerSecret(exact);
  assert.equal(turn.currentSegmentText, hidden);
  h.update(turn.sessionId, message(" sk-ant-partial"));
  h.prompts[0]!.reject(new Error(key));
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(turnText(end.turn), hidden + " " + hidden);
  assert.ok(!JSON.stringify(end).includes(key));
});

test("cards and queue events redact presentation data without changing backend selections or prompts", async t => {
  const h = busySetup(t, "pi");
  await h.manager.prompt("1", "task");
  const sessionId = h.prompts[0]!.id;
  h.permission({ sessionId, rpcId: "approval", summary: "summary: " + key,
    toolCall: { name: "bash", title: "Run " + key, rawInput: { command: "printenv", nested: [key] } },
    options: [{ optionId: key, kind: "allow_once", name: "Approve " + key }] });
  const card = h.events.find(e => e.kind === "approval")!.approval;
  assert.ok(!JSON.stringify(card).includes(key));
  assert.ok(card.text.includes("summary: " + hidden));
  assert.ok(await h.manager.approve("1", card.token, 0));
  assert.deepEqual(h.permissions, [{ id: "approval", outcome: { outcome: "selected", optionId: key } }]);
  const reply = t.mock.method(h.client, "respondElicitation");
  h.manager["interactions"].handleQuestion({ sessionId, rpcId: "question", mode: "form", message: "Choose " + key,
    requestedSchema: { type: "object", properties: { choice: { type: "string", enum: [key] } } } });
  const question = h.events.find(e => e.kind === "question")!.question;
  assert.ok(!JSON.stringify(question).includes(key));
  await h.manager.answerQuestion("1", question.token, "0");
  assert.deepEqual(reply.mock.calls[0]!.arguments, ["question", { action: "accept", content: { choice: key } }]);
  await h.manager.enqueueTask("1", "next " + key);
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
  await until(() => h.prompts.length === 2);
  assert.equal(h.prompts[1]!.text, "next " + key);
  assert.equal(h.events.find(e => e.kind === "queue-dispatched")!.item.text, "next " + hidden);
  assert.ok(!JSON.stringify(h.events).includes(key));
});
