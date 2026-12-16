import assert from "node:assert/strict";
import test from "node:test";
import fs, { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { approvedPiProfileFiles } from "../src/backend/pi/resources.js";
import { PiRpcClient } from "../src/backend/pi/rpc-client.js";
import type { PiProfileFiles } from "../src/core-runtime.js";
import { temp, writeNote } from "./fixture-helpers.js";
import { piSetup } from "./pi-helpers.js";

const strict = { disableUntrustedExtensions: true };
const invalid = { message: "invalid_pi_profile_file" };
const unavailable = { message: "pi_profile_file_unavailable" };
const disallowed = { message: "pi_profile_settings_disallowed" };

test("Pi rejects malformed profile maps and unsafe names and sources before opening a session", t => {
  const root = temp(t), stateFile = resolve(root, "state/state.json"), path = resolve(root, "source.json");
  const make = (files: unknown) => new PiRpcClient({ stateFile, piProfileFiles: files as PiProfileFiles });
  const allowed = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [i + ".json", path]));
  const snapshot = approvedPiProfileFiles(allowed, stateFile)!;
  assert.ok(Object.isFrozen(snapshot));
  assert.deepEqual({ ...snapshot }, allowed);
  let invoked = false;
  const getter = Object.defineProperty({}, "x.json", { enumerable: true, get() { invoked = true; return path; } });
  for (const files of [null, true, [], "file", new Date(), new Proxy({}, {}), Object.create({ "x.json": path }),
    getter, { [Symbol()]: path }, { ["__proto__"]: path }, { "Settings.json": path, "settings.json": path },
    { ...allowed, "extra.json": path }])
    assert.throws(() => make(files), invalid);
  assert.equal(invoked, false);
  for (const name of ["mcp.json", "AUTH.JSON", "Models.json", ".env.json", "sub/a.json", "sub\\a.json",
    "a..b.json", "x\n.json", "ext.js", "a.cjs", "b.mjs", "c.ts", "extensions", "skills", "prompts", "sessions",
    "x".repeat(65) + ".json"]) assert.throws(() => make({ [name]: path }), invalid);
  for (const source of [false, null, "", "relative.json", root + "/../source", root + "/x\\..\\source",
    path + "\0", path + "\n", path + "\u202e", path + "\u2028", path + "\u2029", path + "\ud800",
    resolve(root, ".env"), resolve(root, ".ssh/config.json"), resolve(root, "auth.json"), stateFile,
    stateFile + "-wal", resolve(root, "state/cron-state.json"), resolve(root, "state/pi-sessions/private.json")])
    assert.throws(() => make({ "x.json": source }), invalid);
});

test("Pi projects only approved JSON snapshots alongside providers and never writes back", async t => {
  const root = temp(t), provider = resolve(root, "provider");
  writeNote(provider, "models.json", "{}");
  writeNote(provider, "settings.json", '{"packages":["not-approved"]}');
  const settings = '{"compaction":{"enabled":false},"defaultProvider":"test","defaultModel":"local","quietStartup":true}\n';
  const source = writeNote(root, "managed/settings", settings);
  const extension = writeNote(root, "managed/config", '[1,"配置"]\n');
  const files = { "settings.json": source, "audited-config.json": extension };
  const h = piSetup(t, { piProfileFiles: files, capabilityPolicy: strict, piExtensions: [resolve(root, "audited.js")],
    env: { PI_CODING_AGENT_DIR: provider } }, root);
  files["settings.json"] = resolve(provider, "settings.json");
  Object.assign(files, { "mcp.json": source });
  for (const ephemeral of [false, true]) {
    const { sessionId } = await h.client.newSession(h.cwd, { ephemeral });
    const { args, env } = h.launches.at(-1)!;
    const dir = env.PI_CODING_AGENT_DIR!;
    assert.ok(dir.startsWith(resolve(h.client.sessionDir, ".policy-")));
    assert.equal(args[args.indexOf("--agent-dir") + 1], dir);
    assert.deepEqual(readdirSync(dir).sort(), ["audited-config.json", "models.json", "settings.json"]);
    for (const [name, path] of [["settings.json", source], ["audited-config.json", extension]] as const) {
      const target = resolve(dir, name);
      assert.equal(statSync(target).mode & 0o777, 0o600);
      assert.deepEqual(readFileSync(target), readFileSync(path));
      writeFileSync(target, "{}");
    }
    await h.client.closeSession(sessionId);
    assert.deepEqual(readdirSync(h.client.sessionDir).filter(name => name.startsWith(".policy-")), []);
    assert.equal(readFileSync(source, "utf8"), settings);
    assert.equal(readFileSync(extension, "utf8"), '[1,"配置"]\n');
    assert.deepEqual(readdirSync(provider).sort(), ["models.json", "settings.json"]);
    assert.equal(readFileSync(resolve(provider, "settings.json"), "utf8"), '{"packages":["not-approved"]}');
  }
});

test("only non-empty projections request a private profile without a policy; system temp aliases work", async t => {
  const root = mkdtempSync("/tmp/wanda-profile-test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = writeNote(root, "bounded", "{}".padEnd(1024 * 1024));
  const cases: Array<PiProfileFiles | undefined> = [undefined, {}, { "config.json": source }];
  for (const piProfileFiles of cases) {
    const h = piSetup(t, { piProfileFiles });
    await h.client.newSession(h.cwd);
    const { args, env } = h.launches[0]!;
    const projected = !!piProfileFiles && Object.keys(piProfileFiles).length > 0;
    assert.equal(args.includes("--agent-dir"), projected);
    if (projected) assert.equal(statSync(resolve(env.PI_CODING_AGENT_DIR!, "config.json")).size, 1024 * 1024);
    else assert.equal(env.PI_CODING_AGENT_DIR, "");
  }
});

async function rejectsLaunch(h: ReturnType<typeof piSetup>, error: { message: string }) {
  await assert.rejects(h.client.newSession(h.cwd), error);
  assert.equal(h.launches.length, 0);
  assert.deepEqual(readdirSync(h.client.sessionDir), []);
}

test("Pi fails before spawn and removes partial projections for unsafe or unreadable sources", async t => {
  const root = temp(t), valid = writeNote(root, "nested/source.json", "{}");
  symlinkSync(valid, resolve(root, "leaf"));
  symlinkSync(resolve(root, "nested"), resolve(root, "alias"));
  const linked = writeNote(root, "linked", "{}");
  linkSync(linked, resolve(root, "hard"));
  mkdirSync(resolve(root, "directory"));
  for (const source of [resolve(root, "leaf"), resolve(root, "alias/source.json"), resolve(root, "hard"),
    resolve(root, "missing"), resolve(root, "directory"), writeNote(root, "oversize", "{}".padEnd(1024 * 1024 + 1)),
    writeNote(root, "binary", "{}\0"), writeNote(root, "utf8", Buffer.from([34, 0xff, 34])),
    writeNote(root, "bad", "{invalid")]) {
    const h = piSetup(t, { piProfileFiles: { "first.json": valid, "second.json": source } }, root);
    await rejectsLaunch(h, unavailable);
  }
});

test("a failed atomic publication aborts startup and discards the private profile", async t => {
  const root = temp(t), source = writeNote(root, "approved", "{}");
  const h = piSetup(t, { piProfileFiles: { "approved.json": source } }, root);
  const publish = t.mock.method(fs, "linkSync", () => { throw new Error("private diagnostic"); });
  await rejectsLaunch(h, unavailable);
  assert.equal(publish.mock.callCount(), 1);
});

test("every new Pi process checks the latest settings against the bound policy", async t => {
  const root = temp(t), source = writeNote(root, "managed.json", '{"quietStartup":true}');
  const h = piSetup(t, { piProfileFiles: { "settings.json": source } }, root);
  h.client.configureCapabilityPolicy(strict);
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.closeSession(sessionId);
  writeFileSync(source, '{"packages":[]}');
  await assert.rejects(h.client.newSession(h.cwd, { ephemeral: true }), disallowed);
  assert.equal(h.launches.length, 1);
  assert.deepEqual(readdirSync(h.client.sessionDir).filter(name => name.startsWith(".policy-")), []);
});

for (const name of ["oauth.json", "mcp-auth.json", "trust.json", "models-store.json"])
  test("Pi reserves internal profile file " + name + " regardless of case", t => {
    const root = temp(t), source = writeNote(root, "managed", "{}");
    for (const target of [name, name.toUpperCase()])
      assert.throws(() => approvedPiProfileFiles({ [target]: source }, resolve(root, "state.json")), invalid);
  });

test("Pi rejects projected apiKeys before credential migration even without a policy", async t => {
  const root = temp(t), source = resolve(root, "managed");
  for (const capabilityPolicy of [undefined, { disableShell: true }, strict]) {
    for (const settings of [{ apiKeys: {} }, { APIKEYS: null }]) {
      writeFileSync(source, JSON.stringify(settings));
      await rejectsLaunch(piSetup(t, { piProfileFiles: { "Settings.json": source }, capabilityPolicy }, root), disallowed);
    }
  }
});

test("isolated Pi profiles cannot restore project trust through settings", async t => {
  const root = temp(t), source = resolve(root, "managed");
  for (const capabilityPolicy of [{ allowedMcpServers: ["wanda-brain"] }, { allowedMcpServers: [] },
    strict, { allowedTools: ["read"] }, { filesystem: { enforceRoots: true, allowedRoots: [root] } }]) {
    for (const settings of [{ defaultProjectTrust: "trusted" }, { DEFAULTprojectTRUST: false }]) {
      writeFileSync(source, JSON.stringify(settings));
      await rejectsLaunch(piSetup(t, { piProfileFiles: { "settings.json": source }, capabilityPolicy }, root), disallowed);
    }
  }
});

test("settings must be objects and cannot restore resource discovery or MCP when restricted", async t => {
  const root = temp(t), source = resolve(root, "settings-source");
  for (const settings of [null, true, 1, "text", [], { packages: [] }, { packages: ["test"] }, { Packages: ["test"] },
    { extensions: null }, { mcpServers: {} }, { skills: [] }, { PROMPTS: false }, { themes: [] }]) {
    writeFileSync(source, JSON.stringify(settings));
    const h = piSetup(t, { piProfileFiles: { "Settings.JSON": source }, capabilityPolicy: strict }, root);
    await rejectsLaunch(h, disallowed);
  }
  writeFileSync(source, '{"McpServers":null}');
  for (const allowedMcpServers of [[], ["wanda-brain"]]) {
    const h = piSetup(t, { piProfileFiles: { "settings.json": source }, capabilityPolicy: { allowedMcpServers } }, root);
    await rejectsLaunch(h, disallowed);
  }
  writeFileSync(source, "[]");
  await rejectsLaunch(piSetup(t, { piProfileFiles: { "settings.json": source } }, root), disallowed);
});
