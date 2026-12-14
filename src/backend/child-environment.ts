import { homedir } from "node:os";
import { WANDA_CONFIG_KEYS } from "../config.js";
import { resolveWandaHome } from "../env-file.js";
import { encodeRuntimeRouting, type RuntimeBotRouting } from "../runtime-routing.js";
import { claudeEnvironment } from "./claude/environment.js";

export type { RuntimeBotRouting };

export function sanitizeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.TELEGRAM_BOT_TOKEN;
  delete clean.TELEGRAM_ALLOWED_USER_IDS;
  delete clean.CWD_BOOKMARKS;
  delete clean.PERMISSION_POLICY;
  delete clean.GEMINI_FALLBACK_API_KEY;
  delete clean.GEMINI_API_KEY;
  return clean;
}

/** Only session backends get a route. Standalone clients retain their original environment policy. */
export function buildBackendChildEnv(env: NodeJS.ProcessEnv = process.env, routing?: RuntimeBotRouting, policy: "claude" | "standard" = "standard"): NodeJS.ProcessEnv {
  const child = policy === "claude" ? claudeEnvironment(env) : sanitizeChildEnv(env);
  child.WANDA_AGENT_SUBPROCESS = "1";
  if (!routing) return child;
  for (const key of WANDA_CONFIG_KEYS) delete child[key];
  for (const key of ["WANDA_PROFILE", "WANDA_BOT", "WANDA_ENV_FILE", "AGY_BOT_ENV_FILE", "WANDA_RUNTIME_ROUTE", "WANDA_HOME"])
    delete child[key];
  for (const key of Object.keys(child)) if (/^GEMINI_.*_API_KEY$/.test(key)) delete child[key];
  // The installer wrapper uses this to locate its executable. Never derive it from stateFile.
  if (env.WANDA_HOME?.trim())
    child.WANDA_HOME = resolveWandaHome(env, env.HOME || homedir(), routing.kind === "unresolved" ? process.cwd() : routing.baseDir);
  child.WANDA_RUNTIME_ROUTE = encodeRuntimeRouting(routing);
  return child;
}
