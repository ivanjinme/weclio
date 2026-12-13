import { mkdirSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../src/cli.js";
import { buildBackendChildEnv } from "../src/backend/child-environment.js";
import { isSensitiveCommand } from "../src/backend/permission-policy.js";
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
