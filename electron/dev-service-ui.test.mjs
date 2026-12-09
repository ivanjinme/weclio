import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { main } from "./dev-service-ui.mjs";

async function listen() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "weclio-dev-ui-"));
  const servers = [await listen(), await listen()];
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  const stateDir = join(cwd, "custom-state");
  mkdirSync(stateDir);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    WECLIO_DEV_SERVICE_PORT: String(ports[0]),
    WECLIO_DEV_UI_PORT: String(ports[1]),
    WECLIO_AGENT_STATE_DIR: stateDir,
    WECLIO_AGENT_TOKEN_FILE: join(cwd, "explicit-token"),
  };
  writeFileSync(join(stateDir, "service-token"), "wrong-state-token");
  writeFileSync(env.WECLIO_AGENT_TOKEN_FILE, "exact-token\n");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { cwd, env };
}

function readyCode(env) {
  return `process.stdout.write('WECLIO_AGENT_');
    setTimeout(() => process.stdout.write('READY '+JSON.stringify({url:'http://127.0.0.1:${env.WECLIO_DEV_SERVICE_PORT}'})+'\\n'), 30);`;
}

function spawnFixtures(serviceCode, uiCode) {
  const children = [];
  const calls = [];
  return {
    children, calls,
    spawnChild(command, args, options) {
      calls.push({ command, args, options });
      assert.equal(command, process.execPath, "both children use the invoking system Node");
      const child = spawn(command, ["--eval", children.length ? uiCode : serviceCode], options);
      children.push(child);
      return child;
    },
  };
}

async function assertStopped(children) {
  for (const child of children) {
    for (let attempt = 0; attempt < 50; attempt++) {
      let alive = true;
      try { process.kill(child.pid, 0); } catch (error) {
        if (error.code === "ESRCH") alive = false;
        else throw error;
      }
      if (!alive) break;
      if (attempt === 49) assert.fail(`owned child ${child.pid} survived cleanup`);
      await delay(20);
    }
  }
}

function desktopFixtures(options, assetDir, desktopCode = "process.exit(0)") {
  const calls = [];
  const children = [];
  const scripts = [`${readyCode(options.env)} setInterval(() => {}, 1000);`, desktopCode];
  return {
    calls, children,
    spawnChild(command, args, childOptions) {
      const index = calls.length;
      calls.push({ command, args, options: childOptions });
      assert.equal(command, index === 0 ? process.execPath : "fixture-electron");
      const child = spawn(process.execPath, ["--eval", scripts[index]], childOptions);
      children.push(child);
      return child;
    },
  };
}

function desktopAssetDir(t) {
  const directory = mkdtempSync(join(tmpdir(), "weclio-desktop-ui-"));
  writeFileSync(join(directory, "index.html"), "<!doctype html><title>fixture</title>");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("desktop loads prebuilt static assets and never starts a UI server", async (t) => {
  const options = await fixture(t);
  const assetDir = desktopAssetDir(t);
  const guiEnvFile = join(options.cwd, "gui-env");
  const children = desktopFixtures(options, assetDir, `const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(guiEnvFile)}, JSON.stringify(process.env)); process.exit(0);`);
  const output = [];
  await main({ ...options, env: { ...options.env, WECLIO_DESKTOP_UI_DIR: assetDir }, spawnChild: children.spawnChild,
    desktop: { executable: "fixture-electron", args: ["main.mjs", "--fixture"] }, onOutput: (chunk) => output.push(chunk) });
  assert.equal(children.calls.length, 2, "only Service and Electron are spawned");
  assert.deepEqual(children.calls[1].args, ["main.mjs", "--fixture"]);
  for (const [index, call] of children.calls.entries()) {
    assert.equal(call.options.windowsHide, index !== 1, "the GUI is visible, Node children are hidden");
    assert.equal(call.options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(call.options.detached, process.platform !== "win32");
  }
  const serviceUrl = `http://127.0.0.1:${options.env.WECLIO_DEV_SERVICE_PORT}`;
  assert.equal(children.calls[0].options.env.WECLIO_AGENT_ALLOWED_ORIGINS, "weclio://app");
  const guiEnv = JSON.parse(readFileSync(guiEnvFile, "utf8"));
  assert.equal(guiEnv.WECLIO_DESKTOP_AGENT_URL, serviceUrl);
  assert.equal(guiEnv.WECLIO_DESKTOP_AGENT_TOKEN_FILE, options.env.WECLIO_AGENT_TOKEN_FILE);
  assert.equal(guiEnv.WECLIO_DESKTOP_UI_DIR, assetDir);
  assert.equal(guiEnv.WECLIO_DESKTOP_URL, undefined, "no HTTP UI origin is passed to the GUI");
  assert.equal(guiEnv.NEXT_PUBLIC_WECLIO_AGENT_TOKEN, undefined, "the raw token never reaches the renderer environment");
  assert.equal(guiEnv.NEXT_PUBLIC_WECLIO_API_URL, undefined);
  assert.ok(output.some((chunk) => chunk.includes("WECLIO_AGENT_")));
  await assertStopped(children.children);
});

test("desktop refuses to start without prebuilt static assets", async (t) => {
  const options = await fixture(t);
  const assetDir = join(options.cwd, "missing-assets");
  const env = { ...options.env, WECLIO_DESKTOP_UI_DIR: assetDir };
  await assert.rejects(main({ ...options, env, spawnChild() { assert.fail("must not spawn"); },
    desktop: { executable: "fixture-electron" } }), /Desktop UI not found.*build:desktop-ui/);
});

test("desktop does not reserve or require the Web UI port", async (t) => {
  const options = await fixture(t);
  const assetDir = desktopAssetDir(t);
  // Web UI 端口被无关进程占用也不影响 Desktop 启动。
  const occupied = await listen();
  t.after(() => occupied.close());
  const env = { ...options.env, WECLIO_DEV_UI_PORT: String(occupied.address().port), WECLIO_DESKTOP_UI_DIR: assetDir };
  const children = desktopFixtures(options, assetDir);
  await main({ ...options, env, spawnChild: children.spawnChild, desktop: { executable: "fixture-electron" } });
  assert.equal(children.calls.length, 2);
  await assertStopped(children.children);
});

test("desktop never launches when the Service fails readiness", async (t) => {
  const options = await fixture(t);
  const assetDir = desktopAssetDir(t);
  const env = { ...options.env, WECLIO_DESKTOP_UI_DIR: assetDir };
  const failing = spawnFixtures("process.exit(3)", "process.exit(0)");
  await assert.rejects(main({ ...options, env, spawnChild: failing.spawnChild, timeoutMs: 500,
    desktop: { executable: "fixture-electron" } }), /\[service\] exited \(3\)/);
  assert.equal(failing.children.length, 1);
  await assertStopped(failing.children);
});

for (const spawnError of [false, true]) {
  test(`desktop ${spawnError ? "spawn error" : "nonzero exit"} stops the owned Service`, async (t) => {
    const options = await fixture(t);
    const assetDir = desktopAssetDir(t);
    const env = { ...options.env, WECLIO_DESKTOP_UI_DIR: assetDir };
    const children = desktopFixtures(options, assetDir, "process.exit(7)");
    const spawnChild = (command, args, opts) => command === "fixture-electron" && spawnError
      ? spawn(join(options.cwd, "missing-electron"), args, opts)
      : children.spawnChild(command, args, opts);
    await assert.rejects(main({ ...options, env, spawnChild, desktop: { executable: "fixture-electron" } }), /\[desktop\].*(ENOENT|exited \(7\))/);
    await assertStopped(children.children);
  });
}

test("desktop asset directory may be an absolute override", async (t) => {
  const options = await fixture(t);
  const assetDir = desktopAssetDir(t);
  const children = desktopFixtures(options, assetDir);
  await main({ ...options, env: { ...options.env, WECLIO_DESKTOP_UI_DIR: assetDir }, spawnChild: children.spawnChild,
    desktop: { executable: "fixture-electron" } });
  assert.equal(children.calls[1].options.env.WECLIO_DESKTOP_UI_DIR, assetDir);
  await assertStopped(children.children);
});

for (const forceExit of [false, true]) {
  test(`supervisor ${forceExit ? "process.exit" : "SIGINT"} stops its own children and descendants, not unrelated Node`, async (t) => {
    const options = await fixture(t);
    const assetDir = desktopAssetDir(t);
    const pidsFile = join(options.cwd, "owned-pids");
    const descendantFile = join(options.cwd, "descendant-pid");
    const unrelated = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(() => unrelated.kill());
    const serviceCode = `const child = require('node:child_process').spawn(process.execPath,
      ['--eval', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
      require('node:fs').writeFileSync(${JSON.stringify(descendantFile)}, String(child.pid));
      ${readyCode(options.env)} setInterval(() => {}, 1000);`;
    const script = `import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { main } from ${JSON.stringify(new URL("./dev-service-ui.mjs", import.meta.url).href)};
      const scripts = ${JSON.stringify([serviceCode, "setInterval(() => {}, 1000)"])};
      const pids = [];
      await main({ cwd: ${JSON.stringify(options.cwd)}, env: { ...process.env, WECLIO_DESKTOP_UI_DIR: ${JSON.stringify(assetDir)} },
        desktop: { executable: 'fixture-electron' },
        spawnChild(command, args, opts) {
          const child = spawn(process.execPath, ['--eval', scripts[pids.length]], opts);
          pids.push(child.pid);
          writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify(pids));
          if (pids.length === 2) setTimeout(() => ${forceExit ? "process.exit(0)" : "process.emit('SIGINT')"}, 150);
          return child;
        }
      });`;
    const supervisor = spawn(process.execPath, ["--input-type=module", "--eval", script], { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    supervisor.stderr.on("data", (chunk) => { stderr += chunk; });
    supervisor.stdout.resume();
    const [code] = await once(supervisor, "exit");
    assert.equal(code, 0, stderr);
    const pids = JSON.parse(readFileSync(pidsFile, "utf8"));
    assert.equal(pids.length, 2);
    pids.push(Number(readFileSync(descendantFile, "utf8")));
    await assertStopped(pids.map((pid) => ({ pid })));
    assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
  });
}
