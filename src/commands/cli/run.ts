import * as fs from "node:fs";
import { log, setLogStream } from "../../logger.js";
import { argumentsFor, value } from "../../core/args.js";
import { expandPath } from "../../core/paths.js";
import { rememberSensitive } from "../../profiles.js";
import { RestartGuard } from "../../runtime/restart-guard.js";
import { acquireInstanceLock, inspectInstanceLock, type InstanceLock } from "../../runtime/instance-lock.js";
import { resolveEnvFile } from "../../env-file.js";
import { type CliContext, loadCliLaunch } from "./context.js";

export async function runForegroundCommand(args: string[], ctx: CliContext): Promise<number> {
  let explicitEnv: string | undefined;
  try { explicitEnv = argumentsFor(args, { "env-file": value }).values["env-file"]; }
  catch { ctx.stderr("[FAIL] Usage: wanda run [--env-file <path>]"); return 1; }
  const launch = loadCliLaunch(ctx, explicitEnv);
  rememberSensitive(launch.env, ctx.secrets!);
  const { env } = launch;
  // Explicit foreground invocation is a human recovery action, unlike the daemon entry.
  const stateFile = expandPath(env.STATE_FILE ?? "~/.wanda/state/state.json", ctx.home);
  const status = inspectInstanceLock(stateFile);
  if (status === "occupied" || status === "unknown") {
    ctx.stderr("[FAIL] Instance already running or lock unsafe; restart guard retained."); return 1;
  }
  let lock: InstanceLock;
  try { lock = acquireInstanceLock(stateFile); }
  catch { ctx.stderr("[FAIL] Instance lock unavailable; restart guard retained."); return 1; }
  try {
    new RestartGuard(stateFile).reset();
    if (ctx.runForeground) { await ctx.runForeground(env); return 0; }
    const { main } = await import("../../app.js");
    return await main(lock, launch);
  } finally { lock.release(); }
}

export async function runAcpProxyCommand(args: string[], ctx: CliContext): Promise<number> {
  setLogStream("stderr");
  const endOfOptions = args.indexOf("--");
  const hasEnvArg = (endOfOptions < 0 ? args : args.slice(0, endOfOptions)).some(arg => arg === "--env-file" || arg.startsWith("--env-file="));
  const proxyEnv: NodeJS.ProcessEnv = { ...ctx.env };
  if (ctx.runtimeLaunch) proxyEnv.WANDA_ENV_FILE = ctx.runtimeLaunch.source!.envFile;
  else if (!hasEnvArg && !proxyEnv.WANDA_ENV_FILE?.trim() && !proxyEnv.AGY_BOT_ENV_FILE?.trim()) {
    const candidate = resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd);
    if (fs.existsSync(candidate)) proxyEnv.WANDA_ENV_FILE = candidate;
  }
  const runProxy = ctx.runProxy ?? (await import("../../acp-proxy/proxy.js")).runProxy;
  try {
    const result = await runProxy(args, proxyEnv, ctx.runtimeLaunch);
    if (result.signal) { process.kill(process.pid, result.signal); return 1; }
    return result.code ?? 1;
  } catch {
    log("startup_failed");
    return 1;
  }
}

export async function runMcpCommand(args: string[], ctx: CliContext): Promise<number> {
  setLogStream("stderr");
  if (args.length) { ctx.stderr("wanda mcp accepts no arguments; configure brain environment explicitly."); return 1; }
  const startMcp = ctx.startMcp ?? (await import("../../mcp/entry.js")).startMcp;
  try { await startMcp(ctx.env); return 0; }
  catch { ctx.stderr("wanda_mcp_failed"); return 1; }
}
