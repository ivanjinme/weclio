import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { mockTelegram, sends, emitUpdate } from "./telegram-helpers.js";
import { temp, until } from "./fixture-helpers.js";
import { SkillProposalService, extractSkillProposalDirectives, MAX_SKILL_PROPOSALS_PER_TURN, type SkillProposalResult } from "../src/bridge/skills/store.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { t as text } from "../src/i18n.js";
import { body as ledgerBody, fixture as ledgerFixture } from "./skill-lifecycle-helpers.js";

const ok = (r: SkillProposalResult) => { assert.equal(r.kind, "ok", JSON.stringify(r)); return r as Extract<SkillProposalResult, { kind: "ok" }>; };
const body = (name = "demo", content = "# Workflow\n\nVerify the result.") => `---\nname: ${name}\ndescription: Reusable verification workflow\n---\n${content}\n`;
function fixture(t: TestContext) {
  const root = temp(t), brain = resolve(root, "brain"), stateFile = resolve(root, "state", "state.json");
  mkdirSync(brain); const service = new SkillProposalService({ defaultCwd: brain, stateFile, allowedRoots: [root] });
  const propose = (name = "demo", content = body(name)) => ok(service.propose({ name, action: "create", rationale: "Keep a verified workflow", content })).proposal!;
  return { root, brain, stateFile, service, propose, path: (name = "demo") => resolve(brain, ".agents", "skills", name, "SKILL.md") };
}
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
const buttons = (h: ReturnType<typeof mockTelegram>) => ((sends(h).at(-1)?.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []).flat();
const card = (h: ReturnType<typeof mockTelegram>) => ({ approve: buttons(h)[0]!.callback_data, reject: buttons(h)[1]!.callback_data, messageId: h.lastId() });
const directive = (id: string) => `[[skill-proposal: ${id}]]`;
for (const locale of ["en", "zh"] as const) for (const decision of ["approve", "reject"] as const) test(`skill callback chat/topic/message isolation, tampering and simultaneous replay: ${locale} ${decision}`, async t => {
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, hasTopicsEnabled: true, allowedIds: [1, 2] });
  const spy = t.mock.method(f.service, decision, f.service[decision].bind(f.service));
  await h.message("/skills show " + p.proposalId, 1, "private", 10); const c = card(h);
  assert.match(c.approve, /^sp:a:[a-f0-9]{16}$/); assert.ok(Buffer.byteLength(c.approve) < 64);
  for (const [user, topic, message] of [[2, 10, c.messageId], [1, 20, c.messageId], [1, 10, c.messageId + 1], [999, 10, c.messageId]])
    await h.callback(c[decision], message!, user, undefined, topic);
  for (const invalid of ["sp:a:0000000000000000", c.approve + "0", "sp:x:" + c.approve.slice(5), "sp:a:" + p.proposalId]) await h.callback(invalid, c.messageId, 1, undefined, 10);
  assert.equal(spy.mock.callCount(), 0); assert.equal(existsSync(h.stateFile), false);
  await Promise.all([h.callback(c[decision], c.messageId, 1, "first", 10), h.callback(c[decision], c.messageId, 1, "duplicate", 10)]);
  await h.callback(c[decision === "approve" ? "reject" : "approve"], c.messageId, 1, undefined, 10);
  assert.equal(spy.mock.callCount(), 1); assert.deepEqual(spy.mock.calls[0]!.arguments, [p.proposalId]);
  assert.equal(f.service.show(p.proposalId).kind, "error");
  assert.equal(existsSync(f.path()), decision === "approve"); assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});

test("skill callbacks expire, are bounded, and topic deletion invalidates cards", async t => {
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", hasTopicsEnabled: true });
  const cards = [];
  for (let i = 0; i < 257; i++) { await h.message("/skills show " + p.proposalId, 1, "private", 10); cards.push(card(h)); }
  await h.callback(cards[0]!.approve, cards[0]!.messageId, 1, undefined, 10); assert.equal(f.service.show(p.proposalId).kind, "ok");
  await h.message("/skills proposals", 1, "private", 10); const show = buttons(h)[0]!.callback_data, listId = h.lastId();
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001), c = cards.at(-1)!;
  await h.callback(c.approve, c.messageId, 1, undefined, 10); const n = sends(h).length;
  await h.callback(show, listId, 1, undefined, 10); assert.equal(sends(h).length, n);
  await h.message("/skills show #1", 1, "private", 10); assert.equal(last(h), text("en", "skillProposalsUsage")); clock.mock.restore();
  await h.message("/skills show " + p.proposalId, 1, "private", 10); const latest = card(h);
  await h.message("/topic delete", 1, "private", 10); const count = sends(h).length;
  await h.callback(latest.approve, latest.messageId, 1, undefined, 10); assert.equal(sends(h).length, count);
  assert.equal(f.service.show(p.proposalId).kind, "ok"); assert.equal(existsSync(f.path()), false);
});

test("proposal directives strip only valid unfenced lines, deduplicate and bound cards", () => {
  const ids = Array.from({ length: MAX_SKILL_PROPOSALS_PER_TURN + 2 }, (_, i) => i.toString(16).padStart(8, "0"));
  const quoted = "```md\n" + directive(ids[0]!) + "\n```\n~~~~\n" + directive(ids[1]!) + "\n~~~\n~~~~";
  const input = "Before\n" + quoted + "\n" + ids.map(directive).join("\n") + "\n" + directive(ids[0]!) + "\nAfter";
  const result = extractSkillProposalDirectives(input);
  assert.deepEqual(result.proposalIds, ids.slice(0, MAX_SKILL_PROPOSALS_PER_TURN)); assert.equal(result.truncated, 2);
  assert.ok(result.text.includes(quoted)); assert.ok(result.text.startsWith("Before")); assert.ok(result.text.endsWith("After"));
  for (const raw of ["[[skill-proposal: ../secret]]", "[[skill-proposal: " + "a".repeat(7) + "]]", "inline " + directive(ids[0]!)]) assert.equal(extractSkillProposalDirectives(raw).text, raw);
});

for (const outcome of ["completed", "cancelled", "failed"] as const) test("renderer hides skill directives and delivers only successful final cards once: " + outcome, async () => {
  const id = "a".repeat(8), tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "Ready\n" + directive(id); const rendered: string[] = [], calls: string[][] = [];
  const renderer = new ProgressRenderer({ send: async value => { rendered.push(value); return 1; }, edit: async (_, value) => { rendered.push(value); }, sendSkillProposals: async (ids, signal) => { assert.equal(signal?.aborted, false); calls.push(ids); } }, turn, 60000);
  renderer.flush(); await renderer["work"];
  await renderer.finish(turn, outcome); await renderer.finish(turn, outcome);
  assert.ok(rendered.every(value => !value.includes("skill-proposal"))); assert.deepEqual(calls, outcome === "completed" ? [[id]] : []); await renderer.dispose();
});

test("ordinary and asynchronous settlement auto-send exact protected proposal cards and strip archive directives", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", asyncOutput: { textSettleMs: 10, usageSettleMs: 10 } });
  const service = new SkillProposalService(h.manager.memoryOptions());
  const p = ok(service.propose({ name: "demo", action: "create", rationale: "Keep verified steps", content: body() })).proposal!;
  await h.message("silent-hold");
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ready\n" + directive(p.proposalId) } });
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1").state.activeSessionId }).promise;
  await until(() => sends(h).some(c => String(c.payload.text).includes(p.proposalId.slice(0, 8))));
  const c = card(h); assert.match(c.approve, /^sp:a:/); assert.equal(existsSync(resolve(h.cwd, ".agents/skills/demo/SKILL.md")), false);
  const count = sends(h).filter(c => String(c.payload.text).includes(p.proposalId.slice(0, 8))).length;
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Async ready\n" + directive(p.proposalId) } });
  await until(() => sends(h).filter(c => String(c.payload.text).includes(p.proposalId.slice(0, 8))).length > count);
  assert.ok(h.calls.filter(c => c.method === "sendMessage" || c.method === "editMessageText").every(c => !String(c.payload.text).includes("[[skill-proposal:")));
  const history = readdirSync(resolve(h.cwd, "history")).filter(n => n.endsWith(".jsonl")).map(n => readFileSync(resolve(h.cwd, "history", n), "utf8")).join("");
  assert.ok(history.includes("Async ready")); assert.ok(history.includes("Ready")); assert.ok(!history.includes("skill-proposal"));
  await h.callback(card(h).approve, h.lastId()); assert.equal(readFileSync(resolve(h.cwd, ".agents/skills/demo/SKILL.md"), "utf8"), p.after.files["SKILL.md"]!.content);
});

test("streaming hides unfinished trailing directives without swallowing fenced examples or delivering cards", async () => {
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1), rendered: string[] = [];
  const renderer = new ProgressRenderer({ send: async value => { rendered.push(value); return 1; }, edit: async (_, value) => { rendered.push(value); }, sendSkillProposals: async () => assert.fail("partial must not become card") }, turn, 60000);
  for (const partial of ["[[", "[[skill-pro", "[[skill-proposal:", "[[skill-proposal: " + "a".repeat(7), "[[skill-proposal: " + "a".repeat(8) + "]"]) {
    turn.currentSegmentText = "Ready\n" + partial; renderer.flush(); await renderer["work"]; assert.ok(!rendered.at(-1)!.includes("[["));
  }
  turn.currentSegmentText = "~~~~md\n" + "[[skill-proposal: abc"; renderer.flush(); await renderer["work"];
  assert.ok(rendered.at(-1)!.includes("[[skill-proposal: abc"));
  await renderer.dispose();
});

test("pure directive final and async output never sends empty text; dedup and automatic card cap are explicit", async t => {
  const f = fixture(t), proposals = Array.from({ length: 7 }, (_, i) => f.propose("demo-" + i));
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  turn.currentSegmentText = directive(proposals[0]!.proposalId);
  h.manager["emit"]({ kind: "turn-start", chatKey: "1:10", turn }); h.manager["emit"]({ kind: "turn-end", chatKey: "1:10", turn, outcome: "completed" });
  await until(() => sends(h).some(c => String(c.payload.text).includes(proposals[0]!.proposalId.slice(0, 8))));
  const before = sends(h).length;
  h.manager["emit"]({ kind: "async-output", chatKey: "1:20", text: proposals.map(p => directive(p.proposalId)).join("\n") + "\n" + directive(proposals[0]!.proposalId) });
  await until(() => sends(h).some(c => c.payload.text === text("en", "skillProposalsTruncated", { count: 2 })));
  assert.equal(sends(h).length - before, 6); assert.ok(h.calls.filter(c => c.method === "sendMessage" || c.method === "editMessageText").every(c => String(c.payload.text).trim().length > 0));
  assert.ok(sends(h).slice(before).every(c => c.payload.message_thread_id === 20));
  assert.equal(existsSync(f.path("demo-0")), false);
  ok(f.service.reject(proposals[0]!.proposalId)); const count = sends(h).length;
  h.manager["emit"]({ kind: "async-output", chatKey: "1:20", text: directive(proposals[0]!.proposalId) });
  await until(() => h.ui.outputQueueStats().deliveries === 0); assert.equal(sends(h).length, count + 1);
  assert.equal(last(h), text("en", "skillProposalMissing")); assert.deepEqual(buttons(h), []);
});

test("automatic unknown or fenced directives cannot supply fabricated proposal material", async t => {
  const f = fixture(t), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  const p = f.propose();
  h.manager["emit"]({ kind: "async-output", chatKey: "1", text: directive("f".repeat(8)) });
  await until(() => last(h) === text("en", "skillProposalMissing")); assert.equal(buttons(h).length, 0);
  const count = sends(h).length;
  h.manager["emit"]({ kind: "async-output", chatKey: "1", text: "```text\n" + directive(p.proposalId) + "\n```" });
  await until(() => h.ui.outputQueueStats().deliveries === 0);
  assert.equal(sends(h).length, count + 1); assert.equal(buttons(h).length, 0); assert.equal(existsSync(f.path()), false);
});

for (const stage of ["queued", "body", "card"] as const) test("async proposal delivery is invalidated by chat deletion during " + stage, async t => {
  const f = fixture(t), p = f.propose(); let release!: () => void, blocked = false;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: (method, payload) => {
    if (method === "sendMessage" && !blocked && (stage === "card" ? !!payload.reply_markup : String(payload.text).trim() === "gate")) {
      blocked = true; return new Promise<void>(r => { release = r; });
    }
  } });
  if (stage === "queued") { h.manager["emit"]({ kind: "async-output", chatKey: "1:10", text: "gate" }); await until(() => blocked); }
  h.manager["emit"]({ kind: "async-output", chatKey: "1:10", text: (stage === "body" ? "gate\n" : "") + directive(p.proposalId) });
  await until(() => blocked); await h.manager.deleteChat("1:10"); release();
  await until(() => h.ui.outputQueueStats().deliveries === 0);
  assert.equal(h.manager["runtimes"].has("1:10"), false); assert.equal(h.store.get("1:10"), undefined);
  if (stage === "card") { const c = card(h); await h.callback(c.approve, c.messageId, 1, undefined, 10); }
  else assert.equal(sends(h).length, 1);
  assert.equal(existsSync(f.path()), false);
});

for (const channel of ["async", "final"] as const) test("abort cancels non-cooperative automatic proposal card send: " + channel, async t => {
  const f = fixture(t), p = f.propose(); let signal: AbortSignal | undefined;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: (method, payload, input) => {
    if (method === "sendMessage" && payload.reply_markup) { signal = input; return new Promise(() => {}); }
  } });
  if (channel === "async") h.manager["emit"]({ kind: "async-output", chatKey: "1", text: directive(p.proposalId) });
  else {
    const turn = new TurnTracker(() => {}, () => {}).register("s", 1); turn.currentSegmentText = directive(p.proposalId);
    h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn }); h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  }
  await until(() => signal); h.ui.abortPendingOperations(); assert.equal(signal!.aborted, true);
  await h.ui.dispose(50); assert.equal(h.ui.outputQueueStats().pending, 0); assert.equal(existsSync(f.path()), false);
});

for (const locale of ["en", "zh"] as const) test("history binds list/detail decisions to topic and message: " + locale, async t => {
  const f = ledgerFixture(t), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, hasTopicsEnabled: true });
  f.approve({ name: "demo", action: "create", rationale: "verified", content: ledgerBody() });
  const last = () => h.calls.findLast(c => c.method === "sendMessage")!.payload;
  const button = () => (last().reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
  await h.message("/skills history", 1, "private", 10);
  const show = button(), list = h.lastId(); assert.match(show, /^sh:s:/);
  await h.callback(show.replace(":s:", ":r:"), list, 1, undefined, 10); assert.ok(existsSync(f.path()));
  await h.callback(show, list, 1, undefined, 10); const undo = button(), message = h.lastId(); assert.match(undo, /^sh:r:/);
  await h.callback(undo, message, 1, undefined, 20); await h.callback(undo, message + 1, 1, undefined, 10);
  assert.ok(existsSync(f.path()));
  await h.callback(undo, message, 1, undefined, 10); await h.callback(undo, message, 1, undefined, 10);
  assert.equal(last().text, text(locale, "skillRollbackDone")); assert.ok(!existsSync(f.path())); assert.equal(h.launches(), 0);
});
