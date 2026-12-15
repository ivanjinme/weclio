import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { runCli, type CliContext } from "../src/cli.js";
import { temp } from "./fixture-helpers.js";

type Overrides = Partial<Omit<CliContext, "stdout" | "stderr" | "jsonOutput">>;

// Keep raw calls as well as text: silence, stream selection and ordering are CLI contracts.
export async function captureCli(home: string, args: string[], overrides: Overrides = {}) {
  const stdout: string[] = [], stderr: string[] = [], combined: string[] = [];
  const collect = (stream: string[]) => (line: string) => { stream.push(line); combined.push(line); };
  const code = await runCli(args, {
    home, cwd: home, appRoot: home, env: {}, isTTY: false, ...overrides,
    stdout: collect(stdout), stderr: collect(stderr),
  });
  const out = stdout.join("\n"), err = stderr.join("\n");
  return { code, stdout, stderr, combined, out, err, text: combined.join("\n"), json: () => JSON.parse(out) };
}

export function cliFixture(t: TestContext) {
  const root = temp(t), home = join(root, "home"), wandaHome = join(home, ".wanda"), appRoot = join(wandaHome, "app");
  mkdirSync(home, { mode: 0o700 });
  const cli = (args: string[], overrides: Overrides = {}) => captureCli(home, args, {
    appRoot, env: { WANDA_HOME: wandaHome }, ...overrides,
  });
  return { root, home, wandaHome, appRoot, cli };
}
