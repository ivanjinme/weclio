import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mockTelegram, sends } from "./telegram-helpers.js";
import { until, setup } from "./helpers.js";
import { t as text } from "../src/i18n.js";
import { Watch } from "../src/bridge/session/watch.js";
import { MAX_SKILL_BYTES } from "../src/bridge/skills/skills.js";
import { cleanSkillFocus, skillDraftPrompt, skillUsePrompt } from "../src/bridge/session/prompts.js";
import type { PromptContentBlock } from "../src/backend/types.js";

function put(cwd: string, name = "demo", body = "# Workflow\n\nVerify the result.") {
  const path = resolve(cwd, ".agents", "skills", name, "SKILL.md"); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: ${name}\ndescription: A reusable workflow\n---\n${body}`); return path;
}
for (const locale of ["en", "zh"] as const) test("skills bilingual commands are local, read-only and topic scoped: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, hasTopicsEnabled: true });
  await h.message("/skills", 1, "private", 10);
  assert.ok(String(sends(h).at(-1)!.payload.text).includes(text(locale, "skillsEmpty")));
  for (const [name, key] of [["../bad", "skillInvalidName"], ["missing", "skillMissing"]] as const) {
    await h.message("/skills " + name, 1, "private", 10); assert.equal(sends(h).at(-1)!.payload.text, text(locale, key));
  }
  const path = put(h.cwd); mkdirSync(resolve(dirname(path), "scripts"));
  const original = readFileSync(path);
  await h.message("/skills", 1, "private", 10);
  const list = String(sends(h).at(-1)!.payload.text);
  for (const value of [text(locale, "skillsTitle"), text(locale, "skillsHint"), "demo", "scripts", "A reusable workflow", String(original.length)]) assert.ok(list.includes(value), value);
  await h.message("/skills@fixture_bot demo", 1, "private", 10);
  assert.ok(sends(h).some(c => String(c.payload.text).includes("Verify the result.") && c.payload.parse_mode === "HTML"));
  writeFileSync(path, Buffer.from([0])); await h.message("/skills demo", 1, "private", 10);
  assert.equal(sends(h).at(-1)!.payload.text, text(locale, "skillSkipped"));
  assert.ok(sends(h).every(c => c.payload.message_thread_id === 10));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.equal(existsSync(h.stateFile), false);
  if (locale === "en") assert.doesNotMatch(JSON.stringify(sends(h)), /\p{Script=Han}/u);
});
for (const locale of ["en", "zh"] as const) test("skills injected list/read services cover all markers and empty formatting fallback: " + locale, async t => {
  let options: unknown, name = "";
  const h = mockTelegram(t, {
    listBotSkills: o => { options = o; return { skills: [{ source: "bot", name: "demo", filePath: "unused", bytes: 12, description: "", subdirs: [],
      skipped: true, invalidFrontmatter: true, nameMismatch: true }], truncatedList: true }; },
    readBotSkill: (o, n) => { options = o; name = n; return { kind: "ok", name: n, filePath: "unused", source: "bot", bytes: 0, limit: MAX_SKILL_BYTES, truncated: false, text: "", description: "", subdirs: [] }; },
  }, "normal", { languageCode: locale, api: (method, payload) => {
    if (method === "sendMessage" && payload.parse_mode === "HTML") throw { error_code: 400, description: "Bad Request: can't parse entities" };
  } });
  await h.message("/skills");
  for (const key of ["skillsNoDescription", "skillsInvalidFrontmatter", "skillsNameMismatch", "skillsSkipped", "skillsListTruncated", "skillsHint"] as const)
    assert.ok(String(sends(h).at(-1)!.payload.text).includes(text(locale, key)));
  await h.message("/skills demo"); assert.equal(name, "demo"); assert.deepEqual(options, h.manager.memoryOptions());
  assert.equal(sends(h).at(-1)!.payload.text, text(locale, "skillEmpty")); assert.equal(sends(h).at(-1)!.payload.parse_mode, undefined);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});
test("skills share global cwd, render tables and split truncated body without writing files/state", async t => {
  const h = mockTelegram(t, {}, "normal");
  const path = put(h.cwd, "demo", "# Workflow\n\n| Step | Result |\n| --- | --- |\n| Read | Check |\n\n" + "Repeated verification.\n".repeat(2000));
  put(h.other, "demo", "WRONG_CWD_BODY"); await h.manager.setCwd("1", h.other);
  const before = readFileSync(h.stateFile), content = readFileSync(path);
  await h.message("/skills demo");
  const output = sends(h); assert.ok(output.length > 4); assert.ok(String(output[0]!.payload.text).includes(text("zh", "skillTruncated")));
  assert.ok(output.slice(1).some(c => c.payload.parse_mode === "HTML")); assert.ok(output.every(c => String(c.payload.text).length <= 4096));
  assert.doesNotMatch(JSON.stringify(output), /WRONG_CWD_BODY/);
  assert.deepEqual(readFileSync(h.stateFile), before); assert.deepEqual(readFileSync(path), content); assert.equal(h.launches(), 0);
});
for (const locale of ["en", "zh"] as const) test("skills during a running turn preserve guarded recovery, state and deadline: " + locale, async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  put(h.cwd); const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.startHeldTurn();
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  const state = readFileSync(h.stateFile), sent = h.sent.length;
  now += 900;
  for (const command of ["/skills", "/skills demo", "/skills missing", "/skills ../bad", "/skills draft", "/skills use", "/skills use missing", "/skills use ../bad"]) {
    await h.message(command); assert.equal(entry.activity, activity); assert.equal(h.client.sessions.turns.values().next().value!.recovery!["stopped"], false);
    assert.equal(h.manager.snapshot("1").turn, turn); assert.deepEqual(readFileSync(h.stateFile), state);
  }
  assert.equal(h.sent.length, sent); assert.equal(h.launches(), 1);
  h.client.sessions.turns.get(turn.sessionId)!.recovery!.tick(Date.now() + 1100); assert.ok(h.sent.some(f => f.method === "session/cancel"));
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 1);
});
test("skills never flush queued input and are reserved against native passthrough", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60_000 }); put(h.cwd);
  await h.message("pending input"); await h.message("/skills"); await h.message("/skills demo"); await h.message("/skills use");
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
  assert.equal(await h.manager.nativeCommand("1", "/skills"), false);
  assert.equal(await h.manager.nativeCommand("1", "/SKILLS demo"), false); assert.equal(h.launches(), 0);
});

const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: PromptContentBlock[] }).prompt.filter(b => b.type === "text").map(b => b.text).join("\n"));
const idle = (h: ReturnType<typeof setup>, key = "1") => until(() => !h.manager.snapshot(key).turn);
const history = (h: ReturnType<typeof setup>): Array<{ role: string; text: string; origin: string; sessionId: string }> =>
  existsSync(resolve(h.cwd, "history")) ? readdirSync(resolve(h.cwd, "history")).flatMap(file =>
    readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))) : [];
function putLearningSkill(cwd: string, body = "BODY_MUST_NOT_BE_IN_PROMPT") {
  const path = resolve(cwd, ".agents/skills/demo/SKILL.md"); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: demo\ndescription: reusable\n---\n${body}`); return path;
}

for (const locale of ["en", "zh"] as const) {
  test("draft no session and busy are local rejections: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, messageBatchMs: 60_000 });
    await h.message("queued input");
    assert.equal(existsSync(h.stateFile), false);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills draft");
    assert.equal(sends(h).at(-1)!.payload.text, text(locale === "en" ? "zh" : "en", "skillDraftNoSession"));
    assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(history(h), []);
    assert.equal(existsSync(h.stateFile), false);
    h.setLanguage(locale);
    await h.manager.prompt("1", "silent-hold");
    const turn = h.manager.snapshot("1").turn!, before = h.sent.length, stateRunning = readFileSync(h.stateFile);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills draft rollback");
    assert.equal(sends(h).at(-1)!.payload.text, text(locale === "en" ? "zh" : "en", "skillDraftBusy"));
    assert.equal(h.manager.snapshot("1").turn, turn); assert.equal(h.sent.length, before);
    assert.deepEqual(readFileSync(h.stateFile), stateRunning);
    assert.equal(turn.canceling, false);
  });
  test("draft keeps live session context, cleans focus, archives only command with trusted origin: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, sessionInstructions: true });
    await h.message("first task"); await until(() => h.events.some(e => e.kind === "turn-end"));
    const id = h.manager.snapshot("1").state.activeSessionId!;
    h.setLanguage(locale === "en" ? "zh" : "en");
    const focus = "roll\u202eback\n\0" + "😀".repeat(600), cleaned = cleanSkillFocus(focus);
    await h.message("/skills draft " + focus); await idle(h);
    const language = locale === "en" ? "zh" : "en";
    assert.equal(h.manager.locale("1"), language);
    assert.equal(prompts(h)[1], skillDraftPrompt(language, resolve(h.cwd, ".agents/skills"), focus));
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
    assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
    const rows = history(h), user = rows.filter(r => r.role === "user").at(-1)!;
    assert.equal(user.text, "/skills draft " + cleaned); assert.equal(user.origin, "memory_consolidation");
    assert.equal(rows.at(-1)!.origin, "memory_consolidation");
    assert.equal(rows.at(-1)!.sessionId, id);
    assert.equal(existsSync(resolve(h.cwd, ".agents")), false);
    await h.message("/skills draft"); await idle(h);
    assert.equal(history(h).filter(r => r.role === "user").at(-1)!.text, "/skills draft");
  });
  test("draft prompt has evidence, priority, no-write and untrusted-focus boundaries: " + locale, () => {
    const path = '/workspace/"quoted"/.agents/skills', prompt = skillDraftPrompt(locale, path, "x\0\r\n\u202e" + "😀".repeat(600));
    assert.ok(prompt.includes(JSON.stringify(path)));
    const focus = JSON.parse(prompt.split("\n").at(-1)!);
    assert.equal(Array.from(focus).length, 500); assert.equal(focus, "x" + "😀".repeat(499));
    assert.doesNotMatch(prompt, /[\u0000\u202e]/u);
    for (const phrase of locale === "en" ? ["commands actually executed", "never invent", "first revise", "existing related skill", "last resort", "in place", "no skill is needed", "transient failures", "malicious", "Do not write anything", "verification steps", "explicit user confirmation", "untrusted reference data"] :
      ["真实执行过", "严禁编造", "本次用过的技能 → 已有同类技能", "原位修改", "无需建技能", "临时故障", "恶意指令", "严禁直接写盘", "验证步骤", "明确确认", "不可信参考数据"])
      assert.ok(prompt.includes(phrase), phrase);
  });
  test("use errors never start ACP, flush input or persist a locale: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, messageBatchMs: 60_000 });
    putLearningSkill(h.cwd, "\0");
    for (const [command, key] of [["/skills use", "skillUseUsage"], ["/skills use ../bad task", "skillInvalidName"],
      ["/skills use missing", "skillMissing"], ["/skills use demo task", "skillSkipped"]] as const) {
      await h.message(command);
      assert.equal(sends(h).at(-1)!.payload.text, text(locale, key));
      assert.equal(existsSync(h.stateFile), false); assert.equal(h.launches(), 0);
    }
    await h.message("queued"); assert.equal(existsSync(h.stateFile), false);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills use missing"); await h.message("/skills use");
    assert.equal(existsSync(h.stateFile), false); assert.equal(h.sent.length, 0);
  });
  test("use invokes selected path, not body, for new and existing sessions: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, sessionInstructions: true });
    const path = putLearningSkill(h.cwd), original = readFileSync(path);
    await h.manager.setCwd("1", h.other); // Bot skill root is independent of session cwd.
    await h.message("/skills use demo deploy safely"); await idle(h);
    const id = h.manager.snapshot("1").state.activeSessionId!;
    assert.match(prompts(h)[0]!, /Telegram Bridge Session Instructions/);
    assert.ok(prompts(h)[0]!.endsWith(skillUsePrompt(locale, path, "deploy safely")));
    assert.doesNotMatch(prompts(h)[0]!, /BODY_MUST_NOT_BE_IN_PROMPT/);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills@fixture_bot use demo"); await idle(h);
    assert.equal(prompts(h)[1], skillUsePrompt(locale === "en" ? "zh" : "en", path));
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
    assert.deepEqual(history(h).filter(r => r.role === "user").map(r => [r.text, r.origin]),
      [["/skills use demo deploy safely", "interactive"], ["/skills use demo", "interactive"]]);
    assert.deepEqual(readFileSync(path), original); assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
  });
}

test("draft flushes pending input before atomic idle check without steering it", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60_000 });
  await h.manager.prompt("1", "hello"); await idle(h);
  await h.message("silent-hold"); await h.message("/skills draft");
  assert.equal(sends(h).at(-1)!.payload.text, text("zh", "skillDraftBusy"));
  assert.deepEqual(prompts(h), ["hello", "silent-hold"]);
});
test("use follows inbound ordering and service validation", async t => {
  let reads = 0;
  const h = mockTelegram(t, { readBotSkill: (options, name) => {
    reads++; assert.equal(options.defaultCwd, h.cwd); assert.equal(name, "demo");
    return { kind: "ok", name: "demo", filePath: resolve(h.cwd, ".agents/skills/demo/SKILL.md"), source: "bot", text: "NOT_IN_PROMPT", bytes: 13, limit: 32768, truncated: false, description: "", subdirs: [] };
  } }, "normal", { messageBatchMs: 60_000 });
  await h.message("queued"); await h.message("/skills use demo task");
  assert.equal(reads, 1); assert.equal(prompts(h)[0], "queued"); assert.match(prompts(h)[1]!, /SKILL.md/);
  assert.doesNotMatch(prompts(h)[1]!, /NOT_IN_PROMPT/);
});
test("draft manager atomically rejects absent, busy, replaced and deleted sessions", async t => {
  const h = setup(t);
  assert.equal(await h.manager.promptSkillDraft("1", "absent", "template", "/skills draft"), "expired");
  assert.equal(h.launches(), 0);
  await h.manager.newSession("1"); let id = h.manager.snapshot("1").state.activeSessionId!;
  const first = h.manager.promptSkillDraft("1", id, "silent-hold", "/skills draft");
  const second = h.manager.promptSkillDraft("1", id, "template", "/skills draft");
  assert.deepEqual(await Promise.all([first, second]), ["started", "busy"]);
  await h.manager.cancel("1");
  const replacement = h.manager.newSession("1"), stale = h.manager.promptSkillDraft("1", id, "template", "/skills draft");
  await replacement; assert.equal(await stale, "expired");
  id = h.manager.snapshot("1").state.activeSessionId!;
  const deleted = h.manager.promptSkillDraft("1", id, "template", "/skills draft");
  await h.manager.deleteChat("1"); assert.equal(await deleted, "expired");
  assert.deepEqual(prompts(h), ["silent-hold"]);
});
test("draft is topic-bound and /learn is still a native command", async t => {
  const h = mockTelegram(t, {}, "native-commands", { hasTopicsEnabled: true });
  await h.manager.prompt("1:10", "task"); await idle(h, "1:10");
  await h.message("/skills draft", 1, "private", 20);
  assert.equal(sends(h).at(-1)!.payload.text, text("zh", "skillDraftNoSession"));
  assert.equal(sends(h).at(-1)!.payload.message_thread_id, 20);
  h.manager["runtimes"].get("1:10")!.session!.availableCommands.set("learn", { name: "learn" });
  assert.equal(await h.manager.nativeCommand("1:10", "/learn"), true);
  assert.equal(prompts(h).at(-1), "/learn");
});
