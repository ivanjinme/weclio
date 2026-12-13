import assert from "node:assert/strict";
import { execSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { temp } from "./helpers.js";

test("clean release entry points run offline without source, loaders or protocol noise", async t => {
  // Release CI runs tests before build. Exercise the actual build command in isolation,
  // without deleting the caller's dist or racing other test processes reading it.
  const root = temp(t), build = join(root, "build"), app = join(root, "app"), home = join(root, "home");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  mkdirSync(join(build, "dist"), { recursive: true });
  writeFileSync(join(build, "dist/stale.js"), "throw Error('obsolete module')");
  for (const file of ["src", "tsconfig.json", "tsconfig.build.json", "package.json"]) cpSync(file, join(build, file), { recursive: true });
  execSync(pkg.scripts.build, { cwd: build, env: { ...process.env, PATH: resolve("node_modules/.bin") + delimiter + process.env.PATH } });
  assert.equal(existsSync(join(build, "dist/stale.js")), false);
  mkdirSync(app); mkdirSync(home);
  renameSync(join(build, "dist"), join(app, "dist"));
  for (const file of ["package.json", "versions.json"]) cpSync(file, join(app, file));
  const workspace = join(home, "workspace"), envFile = join(home, ".env");
  mkdirSync(workspace);
  const brain = { DEFAULT_CWD: workspace, ALLOWED_CWD_ROOTS: home, STATE_FILE: join(home, "state/state.json"),
    AUTO_SEED_SKILL_MANAGER: "false", HISTORY_ARCHIVE_ENABLED: "true", AGY_BINARY: process.execPath };
  writeFileSync(envFile, Object.entries(brain).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  const env = { HOME: home, WANDA_HOME: join(home, ".wanda"), ...brain };
  function run(args: string[], input = "", status = 0) {
    const p = spawnSync(process.execPath, args, { cwd: app, env, input, encoding: "utf8", timeout: 15_000 });
    assert.ifError(p.error);
    assert.equal(p.status, status, `${args.join(" ")}: ${p.stderr}`);
    return p.stdout;
  }
  assert.ok(run(["dist/cli.js", "--help"]).startsWith(`Wanda ${pkg.version} `));
  assert.equal(run(["dist/cli.js", "--version"]).split("\n")[0], `wanda ${pkg.version}`);
  assert.equal(run(["--input-type=module", "-e", `import { main } from './dist/index.js'; if (typeof main !== 'function') process.exit(1)`]), "");
  assert.match(run(["dist/ops/service.js", "invalid"], "", 1), /^\[FAIL\] Expected command:/);
  assert.equal(run(["dist/commands/cli/paseo.js"]), "");
  assert.equal(run(["--input-type=module", "-e", `import { parsePaseoArgs } from './dist/commands/cli/paseo.js'; parsePaseoArgs(['status'])`]), "");
  assert.match(run(["dist/cli.js", "paseo", "--help"]), /^Usage:[\s\S]*paseo status/);
  const context = JSON.parse(run(["dist/cli.js", "brain-context", "--env-file", envFile, "--json"]));
  assert.equal(context.defaultCwd, workspace);
  assert.equal(typeof context.instructions, "string");
  const record = { role: "user", kind: "message", sessionId: "offline", cwd: workspace, text: "hello", idempotencyKey: "paseo:test" };
  const append = JSON.parse(run(["dist/cli.js", "history", "append", "--stdin", "--json", "--env-file", envFile], JSON.stringify(record)));
  assert.equal(append.kind, "ok"); assert.equal(append.status, "appended");
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n";
  assert.deepEqual(JSON.parse(run(["dist/mcp/entry.js"], ping)), { jsonrpc: "2.0", id: 1, result: {} });

  // A real ACP pipe, but a local Node echo in place of agy. Keep stdin open until
  // the response drains: upstream EOF is intentionally a shutdown signal.
  const echo = `process.stdin.once('data', chunk => { process.stdout.write(chunk); process.stdin.destroy(); })`;
  const proxy = spawn(process.execPath, ["dist/acp-proxy.js", "-e", echo, "acp"], { cwd: app, env, timeout: 15_000 });
  proxy.stdin.write(ping);
  const output = proxy.stdout.toArray();
  const status = await new Promise<number | null>((done, fail) => proxy.once("error", fail).once("close", done));
  assert.equal(status, 0);
  assert.equal(Buffer.concat(await output).toString(), ping);
});
