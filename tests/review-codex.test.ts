import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewPrompt } from "../src/backend/review.js";
import { temp } from "./helpers.js";

function fixture(t: TestContext, scenario: string) {
  const root = temp(t), source = resolve(root, ".codex"), auth = resolve(source, "auth.json"), trace = resolve(root, "trace");
  const binary = resolve(root, "codex.mjs"), script = fileURLToPath(new URL("./fixture-codex.mjs", import.meta.url));
  mkdirSync(source, { mode: 0o700 });
  writeFileSync(auth, "{}", { mode: 0o600 }); writeFileSync(resolve(source, "config.toml"), "[mcp_servers.host_secret]");
  writeFileSync(binary, `#!${process.execPath}\nprocess.argv.splice(2,0,...${JSON.stringify([trace, scenario, source])});\nawait import(${JSON.stringify(script)});\n`, { mode: 0o700 });
  const env = { HOME: root, TELEGRAM_BOT_TOKEN: "fixture", NODE_OPTIONS: "--no-warnings", OPENAI_API_KEY: "fixture" };
  const controller = new AbortController();
  const run = () => reviewPrompt({ agentBackend: "codex", codexBinary: binary, codexModel: "large", codexEffort: "high" }, env)(
    "synthetic", AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
  // The child appends NDJSON; only a terminating newline publishes a record.
  const rows = () => existsSync(trace) ? readFileSync(trace, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
  const verify = () => {
    assert.equal(readFileSync(auth, "utf8"), "{}");
    for (const s of rows().filter(r => r.startup)) {
      assert.equal(s.privateHome, 0o700); assert.equal(s.privateAuth, 0o600); assert.ok(!s.same && s.isolated);
      assert.equal(dirname(s.home), dirname(s.cwd)); assert.ok(!existsSync(dirname(s.home)));
      assert.doesNotMatch(s.config, /host_secret|wanda-brain/);
      for (const key of ["hooks", "plugins", "apps", "shell_tool", "include_instructions"]) assert.ok(s.config.includes(key + " = false"));
    }
  };
  return { root, auth, binary, env, controller, run, rows, verify };
}

test("Codex uses the shared app server with private auth, disabled tools and read-only ephemeral thread", async t => {
  const f = fixture(t, "review"); assert.equal(await f.run(), '{"proposals":[]}');
  const thread = f.rows().find(r => r.method === "thread/start").params;
  assert.equal(thread.ephemeral, true); assert.equal(thread.sandbox, "read-only");
  assert.deepEqual(thread.environments, []); assert.deepEqual(thread.dynamicTools, []); f.verify();
});
test("Codex review effort overrides the session default", async t => {
  const f = fixture(t, "review");
  const run = reviewPrompt({ agentBackend: "codex", codexBinary: f.binary, codexModel: "large", codexEffort: "high" },
    f.env, { effort: "low" });
  await run("synthetic", AbortSignal.timeout(5000));
  assert.equal(f.rows().find(r => r.method === "turn/start").params.effort, "low");
  f.verify();
});
for (const scenario of ["tool", "error", "after-submit"]) test("Codex stops on " + scenario, async t => {
  const f = fixture(t, "review-" + scenario);
  await assert.rejects(f.run()); f.verify();
  assert.equal(f.rows().filter(r => r.method === "turn/start").length, 1);
});
test("Codex does not follow linked auth or loosen its permissions", async t => {
  const f = fixture(t, "review");
  chmodSync(f.auth, 0o644); await assert.rejects(f.run());
  renameSync(f.auth, f.auth + ".real"); chmodSync(f.auth + ".real", 0o600);
  symlinkSync(f.auth + ".real", f.auth); await assert.rejects(f.run());
  assert.equal(f.rows().length, 0);
});
