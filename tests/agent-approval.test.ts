import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { memoryWrite } from "../src/bridge/memory/store.js";
import { listMemoryBackups, MEMORY_BACKUPS_DIR } from "../src/bridge/memory/backups.js";
import { SkillProposalService } from "../src/bridge/skills/store.js";
import { body, ok as skillOk } from "./skill-lifecycle-helpers.js";
import { reviewFixture, ok as reviewOk } from "./review-helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../src/cli.js";
import { buildBackendChildEnv } from "../src/backend/child-environment.js";
import { isSensitiveCommand } from "../src/policy/permission-policy.js";
import { temp } from "./helpers.js";

test("approval redlines account for selectors, absolute paths, Node and dotenv flags", () => {
  for (const cmd of ["wanda -p p skills approve deadbeef", "/bin/wanda --bot=x skills rollback deadbeef",
    "node dist/cli.js --profile bot review --env-file /tmp/b approve deadbeef",
    "/opt/node /app/dist/cli.js -b p memory restore a", "wanda memory restore a --apply"])
    assert.ok(isSensitiveCommand(cmd), cmd);
  for (const cmd of ["wanda skills proposals", "wanda review list", "wanda memory backups"]) assert.ok(!isSensitiveCommand(cmd));
});

test("agent CLI refuses self-approval before opening stores; terminal, previews and reads remain available", async t => {
  const home = temp(t), agent = buildBackendChildEnv({ HOME: home });
  mkdirSync(home + "/.wanda/workspace", { recursive: true });
  const invoke = async (command: string, env = agent) => {
    const out: string[] = [];
    const code = await runCli([...command.split(" "), "--json"], { home, cwd: home, appRoot: home, env,
      stdout: m => out.push(m), stderr: m => out.push(m) });
    return { code, body: out.join("") };
  };
  for (const cmd of ["skills approve deadbeef", "skills rollback deadbeef", "review approve deadbeef",
    "memory restore backup --yes", "memory restore backup --apply"]) {
    const result = await invoke(cmd);
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.body).error, "agent_approval_forbidden");
    assert.doesNotMatch((await invoke(cmd, {})).body, /agent_approval_forbidden/);
  }
  for (const cmd of ["skills proposals", "skills history", "review list", "memory read", "memory topics", "memory backups"])
    assert.equal((await invoke(cmd)).code, 0, cmd);
  assert.doesNotMatch((await invoke("memory restore backup")).body, /agent_approval_forbidden/);
});

test("agent selectors and explicit env files refuse approval on stderr without touching live proposals or backups", async t => {
  const f = reviewFixture(t), home = temp(t), bot = resolve(home, ".wanda/bots/local"), file = resolve(bot, ".env");
  mkdirSync(bot, { recursive: true });
  writeFileSync(file, ["DEFAULT_CWD=" + f.brain, "ALLOWED_CWD_ROOTS=" + f.brain, "STATE_FILE=" + f.options.stateFile].join("\n"));
  const env = buildBackendChildEnv({ HOME: home });
  const skill = new SkillProposalService(f.options);
  const proposal = skillOk(skill.propose({ name: "demo", action: "create", rationale: "Verify approval", content: body() })).proposal!;
  const initial = memoryWrite(f.options, { op: "add", text: "old", expectedVersion: "missing" });
  assert.equal(initial.kind, "ok");
  const changed = memoryWrite(f.options, { op: "add", text: "new", expectedVersion: initial.version });
  assert.equal(changed.kind, "ok"); assert.ok(changed.backupId);
  f.archive([f.row("anchor")]);
  const review = reviewOk(await f.service().run()).proposals![0]!;
  const snapshot = () => [skill.list(), f.service().list(), listMemoryBackups(f.options),
    readFileSync(resolve(f.brain, "MEMORY.md")), readFileSync(resolve(f.state, MEMORY_BACKUPS_DIR, changed.backupId!))];
  const before = snapshot();
  const approve = ["skills", "approve", proposal.proposalId];
  const invoke = async (args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await runCli(args, { home, cwd: home, env, stdout: m => out.push(m), stderr: m => err.push(m) });
    assert.equal(code, 1); assert.deepEqual(out, []); return err.join("\n");
  };
  for (const args of [["-p", "local", ...approve], ["--profile=local", "skills", "rollback", proposal.proposalId],
    ["--bot", "local", "review", "approve", review.proposalId], ["memory", "restore", changed.backupId, "--apply", "--env-file", file]])
    assert.match(await invoke(args), /^agent_approval_forbidden: .*host terminal/);
  assert.match(await invoke(["--profile", "local", ...approve, "--env-file", file]), /cannot be combined/);
  const child = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--bot=local", ...approve, "--json"],
    { env, encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 1, child.stderr); assert.equal(JSON.parse(child.stdout).error, "agent_approval_forbidden");
  assert.deepEqual(snapshot(), before); assert.ok(!existsSync(resolve(f.brain, ".agents/skills/demo/SKILL.md")));
});
