import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { resolve } from "node:path";
import { resolveEnvFile, runCli } from "../src/cli.js";
import { quoteEnvPath, setEnvValue } from "../src/commands/cli/init.js";
import { parseProxyArgs } from "../src/acp-proxy/proxy.js";
import { temp } from "./helpers.js";

test("cli help and version report wanda metadata and resolved paths", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "0.2.0" }));
  const out: string[] = [];
  const code = await runCli(["--version"], { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: s => out.push(s), stderr: s => out.push(s) });
  assert.equal(code, 0);
  assert.match(out.join("\n"), /wanda 0\.2\.0/);
  assert.ok(out.join("\n").includes(resolve(home, ".wanda/.env")));

  out.length = 0;
  assert.equal(await runCli(["help"], { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: s => out.push(s), stderr: s => out.push(s) }), 0);
  assert.match(out.join("\n"), /wanda gateway <cmd>/);
  assert.match(out.join("\n"), /Telegram bridge \(agy, claude, codex, pi\)/);
  assert.match(out.join("\n"), /doctor .*selected backend/);
});

test("cli init creates isolated workspace/state (0700) and .env (0600), preserves existing .env, and rejects symlinks", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "0.2.0" }));
  fs.writeFileSync(resolve(app, ".env.example"), "TELEGRAM_BOT_TOKEN=\nTELEGRAM_ALLOWED_USER_IDS=\nDEFAULT_CWD=~/.wanda/workspace\nSTATE_FILE=~/.wanda/state/state.json\n");

  const out: string[] = [], err: string[] = [];
  const answers = ["123456:fake-token", "42,99"];
  const code = await runCli(["init"], {
    appRoot: app, home, cwd: root, env: {}, isTTY: true,
    stdout: s => out.push(s), stderr: s => err.push(s),
    prompt: async () => answers.shift() ?? "",
  });
  assert.equal(code, 0, err.join("\n"));
  const wandaHome = resolve(home, ".wanda");
  const envFile = resolve(wandaHome, ".env");
  assert.equal(fs.statSync(resolve(wandaHome, "workspace")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(resolve(wandaHome, "state")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  const saved = fs.readFileSync(envFile, "utf8");
  assert.ok(saved.includes("TELEGRAM_BOT_TOKEN=123456:fake-token"));
  assert.ok(saved.includes("TELEGRAM_ALLOWED_USER_IDS=42,99"));
  assert.ok(!out.join("\n").includes("123456:fake-token"));

  // Re-running init without --force preserves existing .env.
  fs.appendFileSync(envFile, "CUSTOM_KEEP=yes\n");
  assert.equal(await runCli(["init", "--non-interactive"], { appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: () => {}, stderr: () => {} }), 0);
  assert.ok(fs.readFileSync(envFile, "utf8").includes("CUSTOM_KEEP=yes"));

  // Symlink .env target is refused even with --force.
  const outside = resolve(root, "outside.txt");
  fs.writeFileSync(outside, "untouched");
  const link = resolve(root, "link.env");
  fs.symlinkSync(outside, link);
  err.length = 0;
  assert.equal(await runCli(["init", "--force", "--non-interactive", "--env-file", link], {
    appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: () => {}, stderr: s => err.push(s),
  }), 1);
  assert.equal(fs.readFileSync(outside, "utf8"), "untouched");
});

test("resolveEnvFile prefers ~/.wanda/.env for installed app and repo .env for source checkouts", t => {
  const root = temp(t), home = resolve(root, "home");
  const installedApp = resolve(home, ".wanda/app");
  const sourceRepo = resolve(root, "repo");
  fs.mkdirSync(installedApp, { recursive: true });
  fs.mkdirSync(sourceRepo, { recursive: true });
  fs.writeFileSync(resolve(installedApp, ".env"), "IGNORED=1\n");
  assert.equal(resolveEnvFile(undefined, installedApp, {}, home, root), resolve(home, ".wanda/.env"));
  fs.writeFileSync(resolve(sourceRepo, ".env"), "LOCAL=1\n");
  assert.equal(resolveEnvFile(undefined, sourceRepo, {}, home, root), resolve(sourceRepo, ".env"));
});

test("gateway/service aliases and logs -n route cleanly in dry-run mode", async t => {
  const root = temp(t), home = resolve(root, "home"), app = resolve(home, ".wanda/app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(resolve(app, "package.json"), JSON.stringify({ name: "wanda", version: "0.2.0" }));
  const out: string[] = [];
  const code = await runCli(["gateway", "logs", "-n", "12", "--dry-run"], {
    appRoot: app, home, cwd: root, env: {}, isTTY: false, stdout: s => out.push(s), stderr: s => out.push(s),
  });
  assert.equal(code, 0, out.join("\n"));
  assert.match(out.join("\n"), /12/);
});

test("parseProxyArgs prefers WANDA_ENV_FILE and remains backward compatible with AGY_BOT_ENV_FILE", t => {
  const root = temp(t);
  const wandaEnv = resolve(root, "wanda.env");
  const legacyEnv = resolve(root, "legacy.env");
  fs.writeFileSync(wandaEnv, "ACP_PROXY_SOURCE=wanda-src\n");
  fs.writeFileSync(legacyEnv, "ACP_PROXY_SOURCE=legacy-src\n");
  assert.equal(parseProxyArgs([], { WANDA_ENV_FILE: wandaEnv, AGY_BOT_ENV_FILE: legacyEnv }).mergedEnv.ACP_PROXY_SOURCE, "wanda-src");
  assert.equal(parseProxyArgs([], { AGY_BOT_ENV_FILE: legacyEnv }).mergedEnv.ACP_PROXY_SOURCE, "legacy-src");
});

function initSandbox(t: test.TestContext) {
  const home = temp(t), dir = resolve(home, ".wanda"), file = resolve(dir, ".env");
  fs.mkdirSync(dir);
  const run = async (prompt: (question: string) => Promise<string>, ...args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await runCli(["init", ...args], { home, appRoot: home, cwd: home, env: {}, isTTY: true, prompt,
      stdout: s => out.push(s), stderr: s => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { file, run, read: () => fs.readFileSync(file, "utf8") };
}
const noPrompt = async () => assert.fail("unexpected credential prompt");
const keep = "# keep this comment\nOTHER=literal$1\n";

for (const [missing, existing, answer, question] of [
  ["token", "TELEGRAM_ALLOWED_USER_IDS=123\nTELEGRAM_BOT_TOKEN=\n", "offline$&$1", /Bot Token/],
  ["IDs", "TELEGRAM_BOT_TOKEN=offline$&$1\n", "123", /User ID/],
] as const) test("init prompts only for missing " + missing, async t => {
  const h = initSandbox(t), questions: string[] = [];
  fs.writeFileSync(h.file, keep + existing);
  const r = await h.run(async q => { questions.push(q); return " " + answer + " "; });
  assert.equal(r.code, 0); assert.equal(questions.length, 1); assert.match(questions[0]!, question);
  assert.ok(h.read().startsWith(keep)); assert.match(h.read(), /^TELEGRAM_BOT_TOKEN=offline\$&\$1$/m);
  assert.match(h.read(), /^TELEGRAM_ALLOWED_USER_IDS=123$/m); assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  assert.doesNotMatch(r.out + r.err, /offline/);
  const saved = h.read(); assert.equal((await h.run(noPrompt)).code, 0); assert.equal(h.read(), saved);
});

test("init leaves incomplete files byte-identical for blank, non-interactive and interrupted prompts", async t => {
  const h = initSandbox(t), raw = keep + "TELEGRAM_BOT_TOKEN=\r\n# no final newline";
  fs.writeFileSync(h.file, raw);
  assert.equal((await h.run(noPrompt, "--non-interactive")).code, 0); assert.equal(h.read(), raw);
  assert.equal((await h.run(async () => " ")).code, 0); assert.equal(h.read(), raw);
  const result = await h.run(async q => { if (/Token/.test(q)) return "private-input"; throw new Error("private-diagnostic"); });
  assert.equal(result.code, 1); assert.doesNotMatch(result.out + result.err, /private-/); assert.equal(h.read(), raw);
});

test("init expectedStat refuses a replacement made between prompts and publication", async t => {
  const h = initSandbox(t); fs.writeFileSync(h.file, keep);
  const r = await h.run(async q => {
    if (/Token/.test(q)) { fs.writeFileSync(h.file + ".new", "OWNER=new\n"); fs.renameSync(h.file + ".new", h.file); return "offline"; }
    return "123";
  });
  assert.equal(r.code, 1); assert.equal(h.read(), "OWNER=new\n");
});

for (const type of ["directory", "hardlink", "invalid UTF-8", "oversize"]) test("init refuses " + type, async t => {
  const h = initSandbox(t), unsafe = type === "directory" || type === "hardlink";
  if (type === "directory") fs.mkdirSync(h.file);
  else if (type === "hardlink") { fs.writeFileSync(h.file + ".original", keep); fs.linkSync(h.file + ".original", h.file); }
  else fs.writeFileSync(h.file, type === "oversize" ? Buffer.alloc(128 * 1024 + 1, 32) : Buffer.from([0xff]));
  const before = type === "directory" ? null : fs.readFileSync(h.file);
  for (const args of unsafe ? [[], ["--force"]] : [[]]) {
    let asked = false;
    assert.equal((await h.run(async () => { asked = true; return ""; }, ...args)).code, 1); assert.equal(asked, false);
    if (before) assert.deepEqual(fs.readFileSync(h.file), before); else assert.ok(fs.statSync(h.file).isDirectory());
  }
});

for (const target of ["token", "IDs"]) for (const mode of ["new", "existing", "force"])
  test("init rejects dotenv injection without echo: " + target + " / " + mode, async t => {
    const h = initSandbox(t);
    if (mode !== "new") fs.writeFileSync(h.file, keep);
    for (const separator of ["\r", "\n", "\0", "\u2028", "\u2029"]) {
      const answers = ["private-value", "123"];
      answers[target === "token" ? 0 : 1] += separator + "INJECTED=private-value";
      const r = await h.run(async () => answers.shift()!, ...(mode === "force" ? ["--force"] : []));
      assert.equal(r.code, 1); assert.match(r.err, /Invalid credential format/); assert.doesNotMatch(r.err + r.out, /private-value|INJECTED/);
      if (mode === "new") assert.ok(!fs.existsSync(h.file)); else assert.equal(h.read(), keep);
    }
  });

test("init validates raw line breaks before trimming, and matches profile credential formats", async t => {
  const h = initSandbox(t);
  for (const pair of [["offline\n", "42"], ["bad#comment", "42"], ["'quoted'", "42"], ["offline", "42\r"], ["offline", "0,1"]]) {
    const result = await h.run(async () => pair.shift()!);
    assert.equal(result.code, 1); assert.ok(!fs.existsSync(h.file)); assert.doesNotMatch(result.err, /offline|comment|quoted/);
  }
  const valid = ["offline", "42, 99"];
  assert.equal((await h.run(async () => valid.shift()!)).code, 0);
  assert.match(h.read(), /^TELEGRAM_ALLOWED_USER_IDS=42, 99$/m);
});

test("dotenv paths preserve spaces and hashes; substitutions are literal, not replacement templates", () => {
  assert.equal(quoteEnvPath("/safe/path"), "/safe/path");
  for (const path of ["/two words", "/a#b"]) assert.equal(quoteEnvPath(path), "'" + path + "'");
  for (const c of ["'", '"', "\r", "\n", "\0"]) assert.throws(() => quoteEnvPath("/a" + c));
  for (const template of ["K=old\n", ""]) assert.equal(setEnvValue(template, "K", "$&$1").trim(), "K=$&$1");
});
