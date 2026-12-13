import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { canonicalPath } from "./core/paths.js";
import { isMissing } from "./core/safe-fs.js";
import { readProfileEnv, type ProfileDependencies } from "./profiles.js";

export function launchPath(path: string, baseDir: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : resolve(baseDir, path);
}

export function resolveWandaHome(env: NodeJS.ProcessEnv = process.env, home = homedir(), baseDir = process.cwd()): string {
  const raw = env.WANDA_HOME?.trim();
  return raw ? launchPath(raw, baseDir, home) : resolve(home, ".wanda");
}

export function readEnvFileSafe(envFile: string, allowMissing = true, deps: ProfileDependencies = {}): NodeJS.ProcessEnv {
  // Allow system aliases above the containing directory (e.g. macOS /var), not a linked directory or file.
  const dir = dirname(resolve(envFile)), profileDir = resolve(canonicalPath(dirname(dir)), basename(dir));
  try { return readProfileEnv({ envFile: resolve(profileDir, basename(envFile)), profileDir }, deps); }
  catch (error) { if (allowMissing && isMissing(error)) return {}; throw error; }
}

export function resolveEnvFile(explicit: string | undefined, appRoot: string, env: NodeJS.ProcessEnv, home: string, cwd: string, exists = existsSync): string {
  const selected = explicit || env.WANDA_ENV_FILE?.trim();
  if (selected) return launchPath(selected, cwd, home);
  const root = resolveWandaHome(env, home, cwd), repo = resolve(appRoot, ".env");
  return canonicalPath(appRoot) !== canonicalPath(resolve(root, "app")) && exists(repo) ? repo : resolve(root, ".env");
}

/** Only configuration paths are launch-relative. KNOWLEDGE_INBOX belongs to the vault. */
export function normalizeLaunchEnv(env: NodeJS.ProcessEnv, baseDir: string, home: string): NodeJS.ProcessEnv {
  const out = { ...env };
  const absolute = (path: string) => launchPath(path, baseDir, home);
  for (const key of ["DEFAULT_CWD", "STATE_FILE"]) {
    if (env[key] !== undefined) out[key] = absolute(env[key]);
  }
  for (const key of ["KNOWLEDGE_ROOT", "WANDA_HOME"]) {
    if (env[key]?.trim()) out[key] = absolute(env[key].trim());
  }
  if (env.ALLOWED_CWD_ROOTS?.trim())
    out.ALLOWED_CWD_ROOTS = env.ALLOWED_CWD_ROOTS.split(",").map(p => absolute(p.trim())).join(",");
  for (const key of ["CLAUDE_BINARY", "CODEX_BINARY", "PI_BINARY", "AGY_BINARY"]) {
    const binary = env[key]?.trim();
    if (binary?.includes("/")) out[key] = absolute(binary);
  }
  return out;
}

export function mergeEnv(env: NodeJS.ProcessEnv, fileEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged = { ...env };
  for (const [key, value] of Object.entries(fileEnv)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  delete merged.WANDA_RUNTIME_ROUTE;
  return merged;
}

export function mergeLaunchEnv(env: NodeJS.ProcessEnv, fileEnv: NodeJS.ProcessEnv, baseDir: string, home: string): NodeJS.ProcessEnv {
  return normalizeLaunchEnv(mergeEnv(env, fileEnv), baseDir, home);
}
