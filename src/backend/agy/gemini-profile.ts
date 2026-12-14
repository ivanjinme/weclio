import * as fs from "node:fs";
import { writeFileAtomic } from "../../core/safe-fs.js";
import { basename, dirname, resolve } from "node:path";
import { type CoreRuntimeConfig } from "../../config.js";
import { within } from "../../core/paths.js";
import type { RuntimeBotRouting } from "../child-environment.js";
import { StdioTransport } from "./transport.js";

export type GeminiProfileConfig = Pick<CoreRuntimeConfig, "stateFile" | "defaultCwd" | "knowledgeRoot">;
type ProfileIo = Pick<typeof fs, "lstatSync" | "realpathSync" | "readdirSync">;
const APP_DATA_DIR = "antigravity-api";
const SETTINGS = '{"modelProvider": "gemini"}\n';
function unsafe(): never { throw new Error("gemini_api_profile_unsafe"); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function stat(path: string, io: ProfileIo): fs.Stats | undefined {
  try { return io.lstatSync(path); } catch (error) { if (missing(error)) return undefined; throw error; }
}
function ancestors(path: string): string[] {
  const paths: string[] = [];
  for (let p = resolve(path);; p = dirname(p)) { paths.unshift(p); if (dirname(p) === p) return paths; }
}
function canonical(path: string, io: ProfileIo): string {
  if (stat(path, io)) return String(io.realpathSync(path));
  return resolve(canonical(dirname(path), io), basename(path));
}
function owned(s: fs.Stats): boolean { return !process.getuid || s.uid === process.getuid(); }
export function getGeminiApiProfileDir(config: Pick<CoreRuntimeConfig, "stateFile">): string {
  return resolve(dirname(config.stateFile), "gemini-api-profile");
}
/** Read-only, including missing profiles. Never follows a profile/ancestor symlink. */
export function validateGeminiApiProfile(config: GeminiProfileConfig, io: ProfileIo = fs): string {
  try {
    const profile = getGeminiApiProfileDir(config), parents = ancestors(profile);
    // A custom STATE_FILE must never relocate the API profile into subscription data.
    // Reject lexically before inspecting any of those directories (case-insensitive for macOS).
    if (parents.some(path => [".gemini", "antigravity-cli"].includes(basename(path).toLowerCase()))) unsafe();
    for (const path of parents) {
      const s = stat(path, io);
      if (s && (s.isSymbolicLink() || !s.isDirectory())) unsafe();
    }
    for (const workspace of [config.defaultCwd, config.knowledgeRoot]) {
      if (!workspace) continue;
      for (const root of [resolve(workspace), canonical(resolve(workspace), io)])
        if (within(profile, root) || within(root, profile)) unsafe();
    }
    // agy also writes cache/session files: reject redirected descendants, not just settings.
    let budget = 100000;
    const inspect = (path: string): void => {
      if (--budget < 0) unsafe();
      const s = stat(path, io);
      if (!s) return;
      if (s.isSymbolicLink() || !owned(s)) unsafe();
      if (s.isDirectory()) for (const name of io.readdirSync(path)) inspect(resolve(path, name));
      else if (!s.isFile() || s.nlink !== 1) unsafe();
    };
    inspect(profile);
    const app = stat(resolve(profile, APP_DATA_DIR), io);
    if (app && !app.isDirectory()) unsafe();
    const settings = stat(resolve(profile, APP_DATA_DIR, "settings.json"), io);
    if (settings && !settings.isFile()) unsafe();
    return profile;
  } catch { return unsafe(); } // Native errors must not disclose config values or paths.
}

/** Prepare only at API-client activation, never during configuration loading. */
export function prepareGeminiApiProfile(config: GeminiProfileConfig): string {
  try {
    const profile = validateGeminiApiProfile(config), app = resolve(profile, APP_DATA_DIR);
    fs.mkdirSync(app, { recursive: true, mode: 0o700 });
    fs.chmodSync(profile, 0o700);
    writeFileAtomic(resolve(app, "settings.json"), SETTINGS, { privateDirectory: true });
    return profile;
  } catch { return unsafe(); }
}

export function createGeminiApiTransport(config: GeminiProfileConfig & Pick<CoreRuntimeConfig, "geminiFallbackApiKey" | "agyBinary" | "processPerSession">, runtimeRouting?: RuntimeBotRouting, env?: NodeJS.ProcessEnv): StdioTransport {
  if (!config.geminiFallbackApiKey?.trim()) throw new Error("gemini_fallback_key_missing");
  const profile = prepareGeminiApiProfile(config);
  return new StdioTransport({
    binary: config.agyBinary, cwd: config.defaultCwd, env, runtimeRouting,
    args: ["acp", "--disable-telemetry", ...(config.processPerSession ? ["--process-per-session"] : []),
      "--gemini-dir", profile, "--app-data-dir", APP_DATA_DIR],
    geminiApiKey: config.geminiFallbackApiKey,
  });
}
