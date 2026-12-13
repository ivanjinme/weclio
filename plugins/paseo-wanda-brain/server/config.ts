import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

const reserved = new Set("acp antigravity better-paseo-antigravity claude codex copilot muse omp opencode pi".split(" "));
const profiles = new Set("all app bin bots profiles shared state workspace".split(" "));
export interface ResolvedProviderBinding {
  providerId: string; bindingKey: string; wandaHome: string; wandaBinary: string;
  profile?: string; envFile?: string; archiveHistory?: boolean; mcpEnabled?: boolean; proxySource?: string;
}
export interface LoadBindingOptions { home?: string; env?: NodeJS.ProcessEnv; configPath?: string }
export type LoadBindingResult =
  | { kind: "unbound" }
  | { kind: "bound"; binding: ResolvedProviderBinding }
  | { kind: "config_error"; reason: string }
  | { kind: "invalid_binding"; reason: string };


export function expandPath(value: string, home = homedir()) {
  const path = value.trim();
  return path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : resolve(path);
}
export function resolveProvidersFilePath(options: LoadBindingOptions = {}) {
  const home = options.home ?? homedir(), env = options.env ?? process.env;
  const path = options.configPath || env.WANDA_PASEO_PROVIDERS_FILE?.trim();
  return path ? expandPath(path, home) : resolve(expandPath(env.WANDA_HOME?.trim() || "~/.wanda", home), "paseo-providers.json");
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const configError = (reason: string) => ({ kind: "config_error" as const, reason });
const invalid = (reason: string) => ({ kind: "invalid_binding" as const, reason });
export function loadProviderBinding(providerId: string, options: LoadBindingOptions = {}): LoadBindingResult {
  if (reserved.has(providerId)) return { kind: "unbound" };
  const home = options.home ?? homedir(), env = options.env ?? process.env, file = resolveProvidersFilePath(options);
  let raw: unknown;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { kind: "unbound" };
    const dir = lstatSync(dirname(file));
    if (!stat.isFile() || stat.nlink !== 1 || !dir.isDirectory()) return configError("unsafe_config_file");
    if (process.platform !== "win32" && [dir, stat].some(s => s.uid !== process.getuid?.() || s.mode & 0o022))
      return configError("unsafe_config_permissions");
    if (stat.size > 65536) return configError("config_too_large");
    raw = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(readFileSync(file)));
  } catch { return configError("invalid_json"); }
  if (!object(raw)) return configError("invalid_config_shape");
  if (raw.providers === undefined) return { kind: "unbound" };
  if (!object(raw.providers)) return configError("invalid_providers_map");
  if (!Object.hasOwn(raw.providers, providerId)) return { kind: "unbound" };
  const value = raw.providers[providerId], entry = typeof value === "string" ? { profile: value } : value;
  if (!object(entry)) return invalid("invalid_provider_binding");
  const { archiveHistory, mcpEnabled, proxySource } = entry;
  if ([entry.profile, entry.envFile].some(v => v !== undefined && (typeof v !== "string" || !v.trim())) ||
      archiveHistory !== undefined && typeof archiveHistory !== "boolean" || mcpEnabled !== undefined && typeof mcpEnabled !== "boolean" ||
      proxySource !== undefined && (typeof proxySource !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(proxySource.trim())))
    return invalid("invalid_provider_binding");
  if (entry.profile && entry.envFile) return invalid("conflicting_profile_and_env_file");
  const envFile = typeof entry.envFile === "string" ? expandPath(entry.envFile, home) : undefined;
  const profile = envFile ? undefined : typeof entry.profile === "string" ? entry.profile.trim() : "default";
  if (profile && (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(profile) || profiles.has(profile))) return invalid("invalid_profile_name");
  if ([raw.wandaHome, raw.wandaBinary].some(v => v !== undefined && (typeof v !== "string" || !v.trim()))) return configError("invalid_config_shape");
  const wandaHome = expandPath(typeof raw.wandaHome === "string" ? raw.wandaHome : env.WANDA_HOME?.trim() || "~/.wanda", home);
  const bin = typeof raw.wandaBinary === "string" ? raw.wandaBinary.trim() :
    [resolve(home, ".local/bin/wanda"), resolve(wandaHome, "bin/wanda")].find(path => existsSync(path)) ?? "wanda";
  const wandaBinary = isAbsolute(bin) || bin.startsWith("~") ? expandPath(bin, home) : bin;
  return { kind: "bound", binding: { providerId, wandaHome, wandaBinary, profile, envFile, archiveHistory, mcpEnabled,
    proxySource: proxySource?.trim(), bindingKey: envFile ? "env:" + envFile : "profile:" + profile } };
}
