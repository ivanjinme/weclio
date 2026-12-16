import test from "node:test";
import assert from "node:assert/strict";
import { t as text } from "../src/i18n.js";
import { setup, until, fixture } from "./helpers.js";
import { AgyBackend } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { turnText } from "../src/bridge/session/turn-tracker.js";
const ends = (h: ReturnType<typeof setup>) => h.events.filter(e => e.kind === "turn-end");
async function releaseHandover(h: ReturnType<typeof setup>) {
  const sessionId = h.manager.snapshot("1").turn!.sessionId;
  await h.transports[0]!.send({ jsonrpc: "2.0", id: "release", method: "test/release-handover", params: { sessionId } });
}
test("Phase 0 exact handover: old end_turn must not finish; usage segments both retained", async t => {
  const h = setup(t, { mode: "manual-handover" });
  await h.manager.prompt("1", "A");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  await h.manager.prompt("1", "B");
  const firstId = h.sent.find(f => f.method === "session/prompt")!.id;
  await until(() => h.received.some(f => !f.method && f.id === firstId));
  assert.deepEqual(h.received.find(f => !f.method && f.id === firstId)!.result, { stopReason: "end_turn" });
  assert.equal(ends(h).length, 0);
  assert.equal(h.manager.snapshot("1").turn?.inFlightPrompts.size, 1);
  await releaseHandover(h);
  await until(() => ends(h).length === 1);
  const end = ends(h)[0]!;
  assert.equal(turnText(end.turn), "A-start-end\n\nB-start-end");
  assert.deepEqual(end.turn.completedSegments, ["A-start-end", "B-start-end"]);
  assert.equal(end.turn.steerCount, 1); assert.equal(end.turn.inFlightPrompts.size, 0);
  assert.equal(h.manager.snapshot("1").turn, undefined);
});
test("A -> B -> C: only one completion, no lost paragraphs", async t => {
  const h = setup(t, { mode: "manual-handover" });
  await h.manager.prompt("1", "A");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  await h.manager.prompt("1", "B"); await h.manager.prompt("1", "C");
  assert.equal(ends(h).length, 0);
  await releaseHandover(h);
  await until(() => ends(h).length === 1);
  assert.equal(turnText(ends(h)[0]!.turn), "A-start-end\n\nB-start-end\n\nC-start-end");
  assert.equal(ends(h)[0]!.turn.steerCount, 2);
});
test("cancel during steer drains all in-flight prompts and preserves partial output", async t => {
  const h = setup(t);
  // Keep both prompts pending until handover/cancellation, independent of the fixture's reply timers.
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "partial");
  await h.manager.prompt("1", "silent-hold");
  assert.equal(await h.manager.cancel("1"), true);
  assert.equal(ends(h).length, 1);
  assert.equal(ends(h)[0]!.outcome, "cancelled");
  assert.equal(ends(h)[0]!.turn.inFlightPrompts.size, 0);
  assert.equal(turnText(ends(h)[0]!.turn), "partial");
  assert.equal(await h.manager.cancel("1"), false);
  assert.equal(h.sent.filter(f => f.method === "session/cancel").length, 1);
});
test("handshake is lazy for sessions, honest capabilities; remote errors never echo bodies", async t => {
  const h = setup(t); await h.client.ensureConnected();
  assert.deepEqual(h.sent.map(f => f.method), ["initialize"]);
  assert.deepEqual((h.sent[0]!.params as { clientCapabilities: unknown }).clientCapabilities, { elicitation: { form: {} } });
  await h.manager.ensureSession("1");
  await assert.rejects(h.client.setConfigOption(h.manager.snapshot("1").state.activeSessionId!, "model", "bad"), error =>
    error instanceof Error && error.message === "Backend RPC failed (-32602)");
});
for (const locale of ["en", "zh"] as const) test(`initialize timeout rejects safely and cleans the owned process (${locale})`, async t => {
  const client = new AgyBackend(() => new StdioTransport({ binary: process.execPath, args: [fixture, "hang-initialize"] }),
    100, undefined, { locale });
  t.after(() => client.dispose());
  await assert.rejects(client.ensureConnected(), { message: text(locale, "acpInitFailed") });
  assert.equal(client.connected, false);
});
test("cleanup rejection does not poison reconnect, pending RPCs or session resume", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  const pending = h.client.prompt(sessionId, "silent-hold");
  const rejected = assert.rejects(pending.promise, /backend_reset/);
  const transport = h.transports[0]!, close = transport.close.bind(transport);
  t.mock.method(transport, "close", async () => {
    await close(); // Actually reap the fixture, then simulate the cleanup failure.
    throw new Error("process_group_cleanup_failed");
  });
  await h.client.forceReset("test_cleanup_failure");
  await rejected;
  assert.equal(h.manager.snapshot("1").loaded, false);
  await h.manager.prompt("1", "recovered");
  await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.launches(), 2);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, sessionId);
  assert.equal(h.sent.filter(f => f.method === "session/resume").length, 1);
});
test("disconnect rejects pending promises; next connection performs a fresh initialize", async t => {
  const h = setup(t); await h.manager.ensureSession("1");
  const sid = h.manager.snapshot("1").state.activeSessionId!;
  const pending = h.client.prompt(sid, "hold");
  const rejection = assert.rejects(pending.promise, /backend_reset/);
  await h.client.forceReset("test_reset"); await rejection;
  await h.client.ensureConnected();
  assert.equal(h.sent.filter(f => f.method === "initialize").length, 2);
});
