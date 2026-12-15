import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { StateStore } from "../src/bridge/state-store.js";
import { loadConfig } from "../src/config.js";
import { localFileReason, reportLocalDiagnostic } from "../src/core/diagnostics.js";
import { registerSecret } from "../src/core/secrets.js";
import { RestartGuard } from "../src/runtime/restart-guard.js";
import { temp } from "./fixture-helpers.js";

function capture(t: TestContext) {
  const stderr: string[] = [], stdout: string[] = [];
  t.mock.method(process.stderr, "write", ((line: string) => { stderr.push(line); return true; }) as typeof process.stderr.write);
  t.mock.method(console, "log", (line: string) => stdout.push(line));
  return { stderr, stdout };
}

test("local diagnostics accept known file codes, never arbitrary messages, getters or payloads", t => {
  const { stderr, stdout } = capture(t);
  const error = Object.assign(new Error("private-error"), { code: "EACCES", path: "/private/file" });
  reportLocalDiagnostic("session state", localFileReason(error));
  error.code = "EACCES\nprivate-error";
  assert.equal(localFileReason(error), "file operation failed");
  Object.defineProperty(error, "code", { get: () => assert.fail("do not read getters") });
  assert.equal(localFileReason(error), "file operation failed");
  assert.equal(localFileReason({ code: "EACCES", toString: () => assert.fail("no coercion") }), "file operation failed");
  assert.deepEqual(stderr, ["[wanda] session state: EACCES\n"]);
  assert.deepEqual(stdout, []);
});

test("startup diagnostics name schema-owned settings only, honor redaction and skip read-only probes", t => {
  const home = temp(t), { stderr, stdout } = capture(t);
  const env = { TELEGRAM_BOT_TOKEN: "offline", TELEGRAM_ALLOWED_USER_IDS: "1", PRIVATE_MESSAGE: "hidden",
    CRON_MAX_CONCURRENCY: "private-error" };
  assert.throws(() => loadConfig(env, home, { readOnly: true }));
  assert.deepEqual(stderr, []);
  assert.throws(() => loadConfig(env, home));
  assert.deepEqual(stderr, ["[wanda] configuration: invalid setting (CRON_MAX_CONCURRENCY)\n"]);
  registerSecret("CRON_MAX_CONCURRENCY");
  assert.throws(() => loadConfig(env, home));
  assert.equal(stderr.length, 2);
  assert.doesNotMatch(stderr[1]!, /CRON_MAX_CONCURRENCY|private-error|PRIVATE_MESSAGE/);
  assert.deepEqual(stdout, []);
});

test("corrupt state and restart guard never echo JSON snippets, paths or arbitrary chat keys", t => {
  const state = resolve(temp(t), "private-state.json"), { stderr, stdout } = capture(t);
  writeFileSync(state, "{private-error");
  assert.throws(() => new StateStore(state));
  writeFileSync(state, JSON.stringify({ version: 1, chats: { PRIVATE_MESSAGE: {} } }));
  assert.throws(() => new StateStore(state));
  const guard = new RestartGuard(state);
  writeFileSync(guard.path, "private-error");
  guard.begin(); guard.failure();
  assert.deepEqual(stdout.map(line => JSON.parse(line).event), ["restart_guard_state_invalid"]);
  assert.deepEqual(stderr, ["[wanda] session state: invalid JSON\n", "[wanda] session state: invalid schema\n",
    "[wanda] restart guard: invalid JSON\n"]);
});
