import { argumentsFor, flag, value } from "../../core/args.js";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { guardProfileDirectory, profileServiceInstalled, type ProfileLayout } from "../../profiles.js";
import { resolveWandaHome } from "../../env-file.js";
import { type CliContext } from "./context.js";
import { profilesFor, profileService } from "./service.js";

export async function runUpdate(args: string[], ctx: CliContext): Promise<number> {
  let parsed;
  try { parsed = argumentsFor(args, { "no-restart": flag, "from-source": flag, version: value, local: value }); }
  catch { ctx.stderr("[FAIL] Usage: wanda update [--no-restart] [--from-source] [--version <version>] [--local <path>]"); return 1; }
  const noRestart = parsed.values["no-restart"];
  const passThrough = parsed.tokens.flatMap(token => token.kind === "option" && token.name !== "no-restart"
    ? ["--" + token.name, ...(token.value ? [token.value] : [])] : []);
  const installer = resolve(ctx.appRoot, "install.sh");
  if (!fs.existsSync(installer)) {
    ctx.stderr("[FAIL] install.sh not found in app directory. Re-run the remote installer instead.");
    return 1;
  }
  try { guardProfileDirectory(resolveWandaHome(ctx.env, ctx.home)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const found = profilesFor(ctx), running: ProfileLayout[] = [];
  for (const warning of found.warnings) ctx.stdout(warning);
  for (const profile of found.profiles) {
    if (profileServiceInstalled(profile) && (await profileService("status", [], ctx, profile)).exitCode === 0) running.push(profile);
  }
  const env = { ...ctx.env, WANDA_HOME: resolveWandaHome(ctx.env, ctx.home) };
  let status: number;
  if (ctx.executeInstaller) status = ctx.executeInstaller(installer, ["--update", ...passThrough], env);
  else {
    ctx.stdout("Updating shared runtime (profiles and user data are preserved)...");
    const result = spawnSync("bash", [installer, "--update", ...passThrough], { stdio: ["inherit", "pipe", "pipe"], encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 });
    if (result.stdout) ctx.stdout(result.stdout.trimEnd());
    if (result.stderr) ctx.stderr(result.stderr.trimEnd());
    status = result.status ?? 1;
  }
  if (status !== 0) return status;
  const failed: string[] = [];
  if (!noRestart) for (const profile of running) {
    ctx.stdout(`=== profile: ${profile.name} ===`);
    const result = await profileService("restart", [], ctx, profile);
    ctx.stdout(result.output);
    if (result.exitCode) failed.push(profile.name);
  }
  if (failed.length) ctx.stderr(`[FAIL] Rolling restart failed: ${failed.join(", ")}`);
  return failed.length ? 1 : 0;
}
