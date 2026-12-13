import test from "node:test";
import assert from "node:assert/strict";
import { Watch } from "../src/bridge/session/watch.js";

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
