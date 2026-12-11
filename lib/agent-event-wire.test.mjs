import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { isEventIncludedInSnapshot, toClientAgentEvent } = await jiti.import("./agent-event-wire.ts");

test("projects Pi 0.84 message updates without repeated full snapshots", () => {
  const partial = { role: "assistant", content: [{ type: "text", text: "Hello" }] };
  assert.deepEqual(toClientAgentEvent({
    type: "message_update",
    message: partial,
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: "o",
      partial,
    },
  }), {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "o" },
  });
});

test("projects a real Codex text_end's indexed partial block as just a phase", () => {
  const block = { type: "text", text: "Checking.", textSignature: '{"v":1,"id":"msg-1","phase":"commentary"}' };
  const partial = {
    role: "assistant",
    api: "openai-codex-responses",
    content: [
      { type: "thinking", thinking: "A plan" },
      block,
      { type: "text", text: "Done.", textSignature: '{"v":1,"id":"msg-2","phase":"final_answer"}' },
    ],
  };
  const event = { type: "text_end", contentIndex: 1, content: block.text, partial };
  assert.deepEqual(toClientAgentEvent({ type: "message_update", message: { ...partial }, assistantMessageEvent: event }), {
    type: "message_update",
    assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Checking.", textPhase: "commentary" },
  });
  assert.equal(event.partial.content[1].textSignature, '{"v":1,"id":"msg-1","phase":"commentary"}');
});

test("only forwards a known phase from the text signature at the event index", () => {
  const event = { type: "text_end", contentIndex: 0, content: "Done." };
  const wrap = (delta) => toClientAgentEvent({ type: "message_update", assistantMessageEvent: delta });
  for (const textSignature of [undefined, "msg-legacy", '{"v":1,"id":"msg-1"}', '{"v":1,"phase":"unknown"}', '{"v":2,"phase":"commentary"}', "{invalid", 42]) {
    const partial = { content: [
      { type: "text", text: "Done.", textSignature },
      { type: "text", text: "Unrelated", textSignature: '{"v":1,"id":"msg-2","phase":"commentary"}' },
    ] };
    assert.deepEqual(wrap({ ...event, partial, textPhase: "commentary" }), { type: "message_update", assistantMessageEvent: event });
  }
  assert.deepEqual(wrap({ ...event, partial: { content: [{ type: "text", textSignature: '{"v":1,"phase":"final_answer"}' }] } }), {
    type: "message_update",
    assistantMessageEvent: { ...event, textPhase: "final_answer" },
  });
});

test("filters noisy events and minimizes agent_end", () => {
  assert.equal(toClientAgentEvent({ type: "turn_start" }), null);
  assert.equal(toClientAgentEvent({ type: "tool_execution_update" }), null);
  assert.deepEqual(toClientAgentEvent({ type: "agent_end", messages: [] }), { type: "agent_end" });
});

test("deduplicates only the event represented by reconnect snapshot identity", () => {
  const snapshot = { role: "assistant", content: [] };
  assert.equal(isEventIncludedInSnapshot({ type: "message_update", message: snapshot }, snapshot), true);
  assert.equal(isEventIncludedInSnapshot({ type: "message_update", message: { ...snapshot } }, snapshot), false);
  assert.equal(isEventIncludedInSnapshot({ type: "message_end", message: snapshot }, snapshot), false);
});
