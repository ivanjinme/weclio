import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { reviewPrompt, reviewChildEnvironment } from "../src/backend/review.js";
function fixture(t: TestContext, mode: string) {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-review-fixture-")), binary = resolve(root, "agy-" + mode + ".mjs");
  writeFileSync(binary, `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(resolve("tests/fixture-review.mjs")).href)};\n`, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true })); return { root, binary };
}
test("runner explicit environment allowlist rejects unrelated credentials, hooks and proxy userinfo", () => {
  const e = reviewChildEnvironment({ HOME: "/home/user", PATH: "/bin", LANG: "en", TELEGRAM_BOT_TOKEN: "hidden", CLOUD_SECRET: "hidden", NODE_OPTIONS: "--import evil",
    AGY_API_KEY: "hidden", HTTPS_PROXY: "http://user:pass@proxy.invalid", HTTP_PROXY: "http://localhost:7890", ALL_PROXY: "http://proxy.invalid?token=secret" }, "/tmp/runtime");
  assert.equal(e.HTTP_PROXY, "http://localhost:7890"); assert.equal(e.HTTPS_PROXY, undefined); assert.equal(e.ALL_PROXY, undefined);
  assert.deepEqual(Object.keys(e).sort(), ["HOME", "PATH", "LANG", "HTTP_PROXY", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"].sort());
});
test("Agy requires plan, uses a private sandbox and omits fallback credentials", async t => {
  const f = fixture(t, "normal");
  const r = JSON.parse(await reviewPrompt({ agyBinary: f.binary }, { GEMINI_API_KEY: "fixture" })("review", AbortSignal.timeout(5000)));
  assert.equal(r.flagsSafe, true); assert.deepEqual(r.invalidEnvironment, []);
  const bad = fixture(t, "no-plan");
  await assert.rejects(reviewPrompt({ agyBinary: bad.binary }, {})("review", AbortSignal.timeout(5000)), /plan_required/);
});
test("abort/timeout path kills detached process group including TERM-resistant child", async t => {
  const f = fixture(t, "hold"), controller = new AbortController();
  const promise = reviewPrompt({ agyBinary: f.binary }, {})("synthetic", controller.signal);
  const check = assert.rejects(promise);
  for (let i = 0; i < 100 && !existsSync(resolve(f.root, "child.pid")); i++) await sleep(20);
  assert.ok(existsSync(resolve(f.root, "child.pid"))); const pid = Number(readFileSync(resolve(f.root, "child.pid"), "utf8"));
  await sleep(100); controller.abort(); await check;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await sleep(20);
  assert.equal(alive(), false);
});

for (const kind of ["pi", "claude"] as const) test(kind + " uses the normal client with ephemeral no-tool flags", async t => {
  const { root, binary } = fixture(t, kind);
  const env = { HOME: root, TELEGRAM_BOT_TOKEN: "hidden", GEMINI_FALLBACK_API_KEY: "hidden" };
  const start = (scenario: string) => {
    const script = pathToFileURL(resolve("tests/fixture-" + kind + ".mjs")).href;
    const setup = kind === "pi" ? 'process.env.PI_FIXTURE_MODE = "missing-extension"' :
      "process.argv.splice(2,0,..." + JSON.stringify([resolve(root, "trace"), scenario]) + ")";
    writeFileSync(binary, `#!${process.execPath}\n${setup}; await import(${JSON.stringify(script)});\n`, { mode: 0o700 });
    return reviewPrompt({ agentBackend: kind, piBinary: binary, claudeBinary: binary }, env);
  };
  const run = start("review"), r = JSON.parse(await run("env", AbortSignal.timeout(5000)));
  const args: string[] = r.args;
  if (kind === "pi") {
    for (const flag of ["--no-tools", "--no-extensions", "--no-session", "--no-mcp", "--no-skills"]) assert.ok(args.includes(flag));
    assert.equal(r.telegram, null); assert.equal(r.fallback, null);
    await assert.rejects(run("tool", AbortSignal.timeout(5000)));
  } else {
    assert.equal(r.mode, "plan"); assert.equal(existsSync(r.cwd), false);
    assert.ok(args.includes("--safe-mode") && args.includes("--no-session-persistence"));
    assert.equal(args[args.indexOf("--tools") + 1], "");
    await assert.rejects(start("review-tools")("tool", AbortSignal.timeout(5000)));
  }
});
