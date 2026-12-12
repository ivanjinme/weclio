import * as fs from "node:fs";
import { log, setLogStream } from "../../logger.js";
import { type CliContext, resolveEnvFile } from "./context.js";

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
  const runProxy = ctx.runProxy ?? (await import("../../backend/agy/proxy.js")).runProxy;
  try {
    const result = await runProxy(args, proxyEnv, ctx.runtimeLaunch);
    if (result.signal) { process.kill(process.pid, result.signal); return 1; }
    return result.code ?? 1;
  } catch {
    log("startup_failed");
    return 1;
  }
}
