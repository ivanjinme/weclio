import assert from "node:assert/strict";
import { execSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { temp } from "./helpers.js";
import { defaultWandaCliRunner as runner, type HistoryAppendRequest } from "../plugins/paseo-wanda-brain/server/wanda-cli.js";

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
  assert.equal(existsSync(join(app, "dist/core-runtime.d.ts")), true);
  assert.equal(run(["--input-type=module", "-e", `import * as core from './dist/core-runtime.js'; if (typeof core.loadCoreRuntimeConfig !== 'function' || typeof core.SessionManager !== 'function' || typeof core.runGuardedRuntime !== 'function') process.exit(1)`]), "");

  // Real package-boundary check via package.json#exports ("wanda/core"):
  // 1) Runtime import resolves through "wanda/core" without ever loading grammy or telegram/.
  // 2) Strict external TypeScript consumer compiles end-to-end against dist/core-runtime.d.ts.
  const consumer = join(root, "consumer");
  mkdirSync(join(consumer, "node_modules"), { recursive: true });
  symlinkSync(app, join(consumer, "node_modules/wanda"), "dir");
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "wanda-consumer", private: true, type: "module" }) + "\n");
  const consumerRun = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "grammy" || specifier.startsWith("grammy/") || specifier.includes("/telegram/")) {
      throw new Error("forbidden import from wanda/core: " + specifier);
    }
    const res = nextResolve(specifier, context);
    if (res.url.includes("/grammy/") || res.url.includes("/telegram/")) {
      throw new Error("forbidden resolved url from wanda/core: " + res.url);
    }
    return res;
  },
});
const core = await import("wanda/core");
for (const name of ["loadCoreRuntimeConfig", "backendCli", "createSessionClient", "SessionManager", "StateStore", "runGuardedRuntime", "CORE_UPLOAD_DIR_NAME", "loadLongTermMemory", "queryHistory", "knowledgeCapture"]) {
  if (!(name in core)) throw new Error("missing export: " + name);
}`,
  ], { cwd: consumer, env, encoding: "utf8", timeout: 15_000 });
  assert.ifError(consumerRun.error);
  assert.equal(consumerRun.status, 0, `wanda/core runtime check failed: ${consumerRun.stderr}`);

  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2024",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: false,
      noEmit: true,
    },
    include: ["check.ts"],
  }) + "\n");
  writeFileSync(join(consumer, "check.ts"), `import {
  CORE_UPLOAD_DIR_NAME, DEFAULT_BACKEND, SessionManager, StateStore,
  backendCli, createSessionClient, formatUiError, knowledgeCapture, singleCardOptions,
  loadCoreRuntimeConfig, loadLongTermMemory, normalizeLaunchEnv,
  resolveRuntimeBotRouting, runGuardedRuntime, RestartGuard, queryHistory,
  type CoreRuntimeConfig, type UploadDirName,
  type AccountRateLimits, type RateLimitWindow, type SessionInfo, type PermissionRequest,
  type BridgeEvent, type AvailableCommand, type BackgroundTaskInfo, type IsolatedTaskOptions, type IsolatedTaskResult,
  type HistoryOrigin, type RetryOffer, type QuestionForm, type QuestionOption,
  type NoticeCode, type CardStatus, type AttachmentErrorCode,
} from "wanda/core";

async function checkContracts(manager: SessionManager, chatKey: string, options: IsolatedTaskOptions, err: AttachmentErrorCode) {
  manager.onEvent((event: BridgeEvent) => {
    switch (event.kind) {
      case "notice":
        event.code satisfies NoticeCode;
        break;
      case "bg-done":
        event.task satisfies BackgroundTaskInfo;
        event.result satisfies IsolatedTaskResult;
        break;
      case "turn-end":
        event.origin satisfies HistoryOrigin | undefined;
        event.retryOffer satisfies RetryOffer | undefined;
        break;
      case "approval": {
        const request: PermissionRequest = event.approval.request;
        singleCardOptions(request);
        break;
      }
      case "approval-end":
        event.approval.status satisfies CardStatus | undefined;
        break;
      case "question": {
        const form: QuestionForm = event.question.form;
        if (form.kind !== "text") form.options[0] satisfies QuestionOption | undefined;
        break;
      }
    }
  });
  await manager.listNativeCommands(chatKey) satisfies AvailableCommand[];
  await manager.listSessions(chatKey) satisfies SessionInfo[];
  await manager.runIsolatedTask(options) satisfies IsolatedTaskResult;
  const limits: AccountRateLimits = await manager.getRateLimits();
  limits.primary satisfies RateLimitWindow | undefined;
  limits.secondary satisfies RateLimitWindow | undefined;
  formatUiError(err, manager.locale(chatKey)) satisfies string;
}

async function boot(env: NodeJS.ProcessEnv, home: string): Promise<number> {
  const launch = { baseDir: home, home, env: normalizeLaunchEnv(env, home, home) };
  const config: CoreRuntimeConfig = loadCoreRuntimeConfig(launch.env, home, { readOnly: true });
  const routing = resolveRuntimeBotRouting(config, launch);
  const kind = config.agentBackend ?? DEFAULT_BACKEND;
  const binary: string = backendCli[kind].binary(config);
  await backendCli[kind].checkVersion(binary);
  const client = createSessionClient(kind, config, routing, launch.env);
  const store = new StateStore(config.stateFile);
  const uploadDirName: UploadDirName = CORE_UPLOAD_DIR_NAME;
  const manager = new SessionManager(client, store, {
    ...config,
    channel: "custom_bridge",
    channelInstructions: { label: "Headless", intro: "Custom intro.", includeCron: false },
    uploadDirName,
  });
  loadLongTermMemory(manager.memoryOptions());
  queryHistory(manager.memoryOptions(), { action: "search", query: "hello" });
  knowledgeCapture(manager.memoryOptions(), { content: "note" });
  return runGuardedRuntime(async () => { await manager.dispose(); }, new RestartGuard(config.stateFile));
}
void boot;
`);
  const tscCheck = spawnSync("tsc", ["-p", "tsconfig.json"], {
    cwd: consumer,
    env: { ...process.env, PATH: resolve("node_modules/.bin") + delimiter + process.env.PATH },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.ifError(tscCheck.error);
  assert.equal(tscCheck.status, 0, `wanda/core external tsc check failed:\n${tscCheck.stdout}\n${tscCheck.stderr}`);
  assert.equal(run(["dist/commands/service/execute.js"]), "");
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

  const wandaBinary = join(app, "dist/cli.js");
  chmodSync(wandaBinary, 0o700); // execFile uses the release shebang, without a loader or shell wrapper.
  const pluginHome = join(root, "plugin-home"), wandaHome = join(pluginHome, ".wanda");
  const oldHome = process.env.HOME;
  process.env.HOME = pluginHome;
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; });
  function binding(enabled: boolean) {
    const dir = enabled ? join(wandaHome, "bots", "reader") : join(pluginHome, "external");
    const cwd = join(dir, "workspace"), state = join(dir, "state/state.json"), file = join(dir, ".env");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "BOT.md"), "Offline contract marker. 123456:OFFLINE_PRIVATE_FIXTURE 987654321\n");
    writeFileSync(file, ["DEFAULT_CWD=" + cwd, "ALLOWED_CWD_ROOTS=" + pluginHome, "STATE_FILE=" + state,
      "WANDA_MCP_ENABLED=" + enabled, "HISTORY_ARCHIVE_ENABLED=" + enabled, "ACP_PROXY_SOURCE=contract",
      "TELEGRAM_BOT_TOKEN=123456:OFFLINE_PRIVATE_FIXTURE", "TELEGRAM_ALLOWED_USER_IDS=987654321", "AUTO_SEED_SKILL_MANAGER=false"].join("\n"),
      { mode: 0o600 });
    const selector = enabled ? { profile: "reader", bindingKey: "profile:reader" } : { envFile: file, bindingKey: "env:" + file };
    return { cwd, state, target: { providerId: "wanda-reader", wandaBinary, wandaHome, ...selector } };
  }
  const named = binding(true), external = binding(false);
  for (const [enabled, { cwd, state, target }] of [[true, named], [false, external]] as const)
    await t.test("Paseo runner reads release brain-context via " + (enabled ? "-p" : "--env-file"), async () => {
      const payload = await runner.fetchBrainContext(target, cwd);
      assert.doesNotMatch(JSON.stringify(payload), /OFFLINE_PRIVATE_FIXTURE|987654321|TELEGRAM_/);
      assert.match(payload.instructions, /Offline contract marker/);
      assert.deepEqual(payload, {
        profile: enabled ? "reader" : "default", defaultCwd: cwd, proxySource: "contract", instructions: payload.instructions,
        historyArchiveEnabled: enabled, mcpEnabled: enabled,
        mcpServer: enabled ? { name: "wanda-brain", type: "stdio", command: realpathSync(process.execPath),
          args: [join(app, "dist/mcp/entry.js")], env: { DEFAULT_CWD: cwd, ALLOWED_CWD_ROOTS: pluginHome, STATE_FILE: state,
            HISTORY_ARCHIVE_ENABLED: "true", WANDA_MCP_ENABLED: "true" } } : null,
      });
    });

  await t.test("Paseo runner round-trips history statuses, multibyte input and a 256-character turn key", async () => {
    const agentId = "a".repeat(120), turnId = "t".repeat(119);
    const input = { role: "assistant", kind: "partial", origin: "interactive", chatKey: "contract", sessionId: agentId,
      cwd: named.cwd, expectedDefaultCwd: named.cwd, text: "多字节🙂".repeat(512),
      idempotencyKey: "paseo:" + agentId + ":" + turnId + ":assistant" } satisfies HistoryAppendRequest;
    assert.equal(input.idempotencyKey.length, 256);
    const append = (patch: Partial<HistoryAppendRequest>) => runner.appendHistory(named.target, { ...input, ...patch });
    const saved = await append({});
    assert.match(saved.id!, /^idem-[a-f0-9]{32}$/); assert.deepEqual(saved, { kind: "ok", status: "appended", id: saved.id });
    assert.deepEqual(await append({ text: "retry" }), { kind: "ok", status: "duplicate", id: saved.id });
    assert.deepEqual(await append({ text: " \r\n" }), { kind: "ok", status: "empty" });
    assert.deepEqual(await append({ expectedDefaultCwd: external.cwd }), { kind: "error", status: "target_mismatch" });
    assert.deepEqual(await runner.appendHistory(external.target, { ...input, cwd: external.cwd, expectedDefaultCwd: external.cwd }),
      { kind: "ok", status: "disabled" });
    assert.ok(!existsSync(join(external.cwd, "history")));
    await assert.rejects(append({ idempotencyKey: input.idempotencyKey + "x" }), { message: "wanda_cli_failed" });
    const history = join(named.cwd, "history"), files = readdirSync(history).filter(name => name.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const row = JSON.parse(readFileSync(join(history, files[0]!), "utf8"));
    assert.deepEqual([row.id, row.role, row.kind, row.origin, row.chatKey, row.sessionId, row.text],
      [saved.id, input.role, input.kind, input.origin, input.chatKey, agentId, input.text]);

    // Unlike target_mismatch, a failed write exits nonzero and is converted to the runner's closed error.
    renameSync(history, history + ".saved"); writeFileSync(history, "not a directory");
    const raw = spawnSync(wandaBinary, ["-p", "reader", "history", "append", "--stdin", "--json"],
      { env: { HOME: pluginHome, WANDA_HOME: wandaHome, PATH: process.env.PATH }, input: JSON.stringify(input), encoding: "utf8", timeout: 15000 });
    assert.equal(raw.status, 1); assert.deepEqual(JSON.parse(raw.stdout), { kind: "error", status: "failed" });
    await assert.rejects(append({}), { message: "wanda_cli_failed" });
    assert.equal(readFileSync(history, "utf8"), "not a directory");
  });

  // A real ACP pipe, but a local Node echo in place of agy. Keep stdin open until
  // the response drains: upstream EOF is intentionally a shutdown signal.
  const echo = `process.stdin.once('data', chunk => { process.stdout.write(chunk); process.stdin.destroy(); })`;
  for (const args of [
    ["dist/acp-proxy.js", "-e", echo, "acp"],
    ["--", "dist/acp-proxy.js", "--env-file", envFile, "--exec", process.execPath, "-e", echo],
    ["--", "dist/cli.js", "acp-proxy", "--env-file", envFile, "--exec=" + process.execPath, "-e", echo],
    ["--", "dist/cli.js", "acp-proxy", "--env-file", envFile, "--exec", process.execPath, "-e", echo, "--", "--env-file", "/must-not-exist-adapter.env"],
  ]) {
    const proxy = spawn(process.execPath, args, { cwd: app, env, timeout: 15_000 });
    proxy.stdin.write(ping);
    const output = proxy.stdout.toArray();
    const status = await new Promise<number | null>((done, fail) => proxy.once("error", fail).once("close", done));
    assert.equal(status, 0);
    assert.equal(Buffer.concat(await output).toString(), ping);
  }
});
