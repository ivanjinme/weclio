import assert from "node:assert/strict";
import test from "node:test";
import { ChatControl } from "../src/bridge/session/chat-control.js";
import { UiErrorCode } from "../src/i18n.js";
import { setup } from "./helpers.js";
import { Watch } from "../src/bridge/session/watch.js";

test("deletion generations supersede queued work and stale cleanup cannot release the newer owner", async () => {
  const controls = new ChatControl({ hasRuntime: () => false, isSwitching: () => false, isStopping: () => false });
  const gate = Promise.withResolvers<void>();
  const first = controls.control("1", () => gate.promise);
  const stale = controls.guarded("1", async () => "ran", "expired");
  const finishFirst = controls.beginDeletion("1"), finishSecond = controls.beginDeletion("1");
  finishFirst();
  assert.equal(controls.isDeleting("1"), true);
  const latest = controls.control("1", async () => "done");
  gate.reject(new Error("previous failed"));
  await assert.rejects(first, /previous failed/);
  assert.equal(controls.queues.get("1"), latest);
  assert.equal(await stale, "expired");
  assert.equal(await latest, "done");
  finishSecond();
  assert.equal(controls.isDeleting("1"), false);
  assert.equal(controls.queues.size, 0);
});

test("resume reservation and early metadata are scoped to the candidate; adoption preserves newer input and queue drain", async t => {
  const { manager, client, cwd } = setup(t);
  const opened = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  client.resumeSession = async sessionId => {
    opened.resolve();
    await release.promise;
    return { sessionId, configOptions: [] };
  };
  const session = { sessionId: "shared", cwd };
  const resume = manager.resumeSession("1", session);
  await opened.promise;
  const r = manager["runtimes"].get("1")!, epoch = r.sessionEpoch;
  assert.equal(manager["lifecycle"]["resumingSessions"].get("shared"), "1");
  await assert.rejects(manager.resumeSession("2", session), { code: UiErrorCode.SessionInUse });
  assert.equal(manager["lifecycle"]["resumingSessions"].get("shared"), "1");
  manager["events"]["earlyMetadata"].set("shared", new Map([["usage_update", { sessionUpdate: "usage_update", used: 8, size: 80 }]]));
  manager.userInput("1");
  const revision = r.inputRevision, drain = Symbol();
  r.queueDrain = drain;
  release.resolve();
  await resume;
  assert.equal(r.sessionEpoch, epoch + 1);
  assert.ok(r.session);
  assert.equal(r.inputRevision, revision);
  assert.equal(r.queueDrain, drain);
  assert.deepEqual(r.session.contextUsage, { used: 8, size: 80 });
  assert.equal(manager["events"]["earlyMetadata"].size, 0);
  assert.equal(manager["lifecycle"]["resumingSessions"].size, 0);
});

test("each consumer owns listener failures; a broken reporter does not block delivery", async t => {
  const { manager } = setup(t);
  const seen: string[] = [];
  const off = manager.onEvent(() => { throw Error("private"); }, () => { seen.push("sync"); throw Error("private"); });
  manager.onEvent(async () => { throw Error("private"); }, () => seen.push("async"));
  manager.onEvent(event => seen.push(event.kind));
  manager["emit"]({ kind: "retry-invalidated", chatKey: "1" });
  off();
  await Promise.resolve();
  assert.deepEqual(seen, ["sync", "retry-invalidated", "async"]);
});

test("cancel settles before 5s, no timeout; repeated cancel does not extend deadline", () => {
  let now = 0; const failed: string[] = [];
  const watch = new Watch({ now: () => now, onTimeout: id => failed.push(id) });
  watch.track("a"); watch.cancel("a");
  now = 4999; watch.tick(); watch.finish("a"); now = 5000; watch.tick();
  assert.deepEqual(failed, []);
  watch.track("b"); watch.cancel("b"); now += 3000; watch.tick(); watch.cancel("b");
  now += 2000; watch.tick(); assert.deepEqual(failed, ["b"]);
  watch.tick(); assert.equal(failed.length, 1);
});
test("clock jump >5s and backwards rebase cancellation instead of killing after wake", () => {
  let now = 0, killed = 0;
  const watch = new Watch({ now: () => now, onTimeout: () => killed++ });
  watch.track("a"); watch.cancel("a"); now = 120000; watch.tick(); assert.equal(killed, 0);
  now += 4999; watch.tick(); assert.equal(killed, 0);
  now = 100; watch.tick(); now += 4999; watch.tick(); assert.equal(killed, 0);
  now++; watch.tick(); assert.equal(killed, 1);
});
test("quiet notice is observational, suppressed for tools/approvals, emitted once per activity", () => {
  let now = 0, notices = 0, killed = 0;
  const watch = new Watch({ now: () => now, quietNoticeMs: 1000, onQuiet: () => notices++, onTimeout: () => killed++ });
  watch.track("s"); watch.setBusy("s", true); now = 1000; watch.tick(); assert.equal(notices, 0);
  watch.setBusy("s", false); watch.tick(); watch.tick(); assert.equal(notices, 1);
  watch.activity("s"); now += 1000; watch.tick(); assert.equal(notices, 2); assert.equal(killed, 0);
  watch.dispose();
});

test("timer exists only while tracking turns", () => {
  const watch = new Watch({ onTimeout() {} });
  assert.equal(watch["timer"], undefined);
  watch.track("a"); watch.track("b"); watch.finish("a");
  assert.ok(watch["timer"]);
  watch.finish("b"); assert.equal(watch["timer"], undefined);
});
