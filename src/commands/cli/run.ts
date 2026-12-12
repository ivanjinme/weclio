import { expandPath } from "../../path-utils.js";
import { rememberSensitive } from "../../profiles.js";
import { RestartGuard } from "../../runtime/restart-guard.js";
import { acquireInstanceLock, inspectInstanceLock, type InstanceLock } from "../../runtime/instance-lock.js";
import { type CliContext, loadCliLaunch } from "./context.js";

export async function runForegroundCommand(args: string[], ctx: CliContext): Promise<number> {
  let explicitEnv: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--env-file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) { ctx.stderr("[FAIL] Missing --env-file path."); return 1; }
      explicitEnv = value;
    } else {
      ctx.stderr(`[FAIL] Unknown option for run: ${args[i]}`);
      return 1;
    }
  }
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
    const { main } = await import("../../index.js");
    return await main(lock, launch);
  } finally { lock.release(); }
}
