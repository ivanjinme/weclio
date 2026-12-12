import * as fs from "node:fs";
import { resolve } from "node:path";
import { canonicalPath } from "../../path-utils.js";
import type { Dependencies } from "../service.js";
import { readProfileEnv, type ProfileLayout } from "../../profiles.js";
import { launchPath, mergeLaunchEnv, readEnvFileSafe, resolveWandaHome } from "../../env-file.js";
import { type LaunchContext } from "../../runtime-routing.js";

export interface CliContext {
  appRoot: string;
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  prompt?: (question: string) => Promise<string>;
  stdinText?: string;
  profile?: ProfileLayout;
  runtimeLaunch?: LaunchContext;
  unbound?: boolean;
  secrets?: Set<string>;
  jsonOutput?: (text: string) => void;
  serviceDependencies?: Partial<Dependencies>;
  executeInstaller?: (installer: string, args: string[], env: NodeJS.ProcessEnv) => number;
  runForeground?: (env: NodeJS.ProcessEnv) => Promise<void>;
  runProxy?: (args: string[], env: NodeJS.ProcessEnv, launch?: LaunchContext) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  startMcp?: (env: NodeJS.ProcessEnv) => Promise<unknown>;
  execPaseo?: (binary: string, args: string[]) => { status: number; stdout: string; stderr: string };
  wandaBinary?: string;
}

export function resolveEnvFile(explicit: string | undefined, appRoot: string, env: NodeJS.ProcessEnv, home: string, cwd: string): string {
  const expand = (p: string) => launchPath(p, cwd, home);
  if (explicit) return expand(explicit);
  if (env.WANDA_ENV_FILE?.trim()) return expand(env.WANDA_ENV_FILE.trim());
  const wandaHome = resolveWandaHome(env, home, cwd);
  const homeEnv = resolve(wandaHome, ".env");
  const repoEnv = resolve(appRoot, ".env");
  if (canonicalPath(appRoot) === canonicalPath(resolve(wandaHome, "app"))) return homeEnv;
  if (fs.existsSync(repoEnv)) return repoEnv;
  if (fs.existsSync(homeEnv)) return homeEnv;
  return homeEnv;
}

export function loadCliLaunch(ctx: CliContext, explicitEnvFile?: string): LaunchContext {
  if (ctx.runtimeLaunch) return ctx.runtimeLaunch;
  const { cwd: baseDir, home, profile } = ctx;
  const envFile = resolveEnvFile(explicitEnvFile, ctx.appRoot, ctx.env, home, baseDir);
  const required = Boolean(explicitEnvFile || ctx.env.WANDA_ENV_FILE?.trim());
  const fileEnv = profile ? readProfileEnv(profile) : required || fs.existsSync(envFile) ? readEnvFileSafe(envFile, false) : undefined;
  return {
    env: mergeLaunchEnv(ctx.env, fileEnv ?? {}, baseDir, home), baseDir, home,
    source: fileEnv ? { envFile, profile: profile?.name, fileEnv } : undefined,
  };
}

export function profileDeps(ctx: CliContext) {
  return { home: ctx.home, platform: ctx.serviceDependencies?.platform ?? process.platform, repoRoot: ctx.appRoot, secrets: ctx.secrets };
}
