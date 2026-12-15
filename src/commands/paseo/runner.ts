import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { isPlainObject } from "../../core/values.js";
import { canonicalPath, expandPath } from "../../core/paths.js";
import { isMissing, optionalStat, readBoundedFile, writeFileAtomic } from "../../core/safe-fs.js";
import { discoverProfiles, ProfileError, readProfileEnv, resolveProfileLayout, type ProfileLayout } from "../../profiles.js";
import { DEFAULT_BACKEND, isAgentBackendKind } from "../../backend/kind.js";
import { BPA_PLUGIN_ID, BRAIN_PLUGIN_ID, detectPluginEnabled, planPaseo, shellQuote, validateAndExtractObjects,
  type BotMetadata, type Json, type ParsedPaseoArgs, type PaseoCommandResult } from "./planner.js";

export const PASEO_CONFIG_MAX_BYTES = 2 * 1024 * 1024;
export const PROVIDERS_MAP_MAX_BYTES = 64 * 1024;

type PaseoExecResult = {status: number; stdout: string; stderr: string};
export interface PaseoCommandDeps {
  home?: string;
  appRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  wandaHome: string;
  selectedProfile?: ProfileLayout;
  wandaBinary?: string;
  execPaseo?: (binary: string, args: string[]) => PaseoExecResult;
}

function inspectBot(profile: ProfileLayout): BotMetadata {
  let env: NodeJS.ProcessEnv = {};
  try { env = readProfileEnv(profile); }
  catch (error) { if (!isMissing(error)) throw error; }
  const backend = env.AGENT_BACKEND?.trim() || DEFAULT_BACKEND;
  if (!isAgentBackendKind(backend)) {
    throw new ProfileError(`Unsupported AGENT_BACKEND "${backend}" for bot "${profile.name}".`);
  }
  const parseBool = (raw: string | undefined, fallback: boolean) => {
    const low = raw?.trim().toLowerCase();
    return low === "true" || low === "1" ? true : (low === "false" || low === "0" ? false : fallback);
  };
  return {
    profile,
    backend,
    piModel: env.PI_MODEL?.trim() || undefined,
    historyArchiveEnabled: parseBool(env.HISTORY_ARCHIVE_ENABLED, true),
    mcpEnabled: parseBool(env.WANDA_MCP_ENABLED, true),
  };
}

export function resolveTargetBots(args: ParsedPaseoArgs, deps: PaseoCommandDeps): { bots: BotMetadata[]; warnings: string[] } {
  const home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform;
  if (args.all) {
    const discovery = discoverProfiles(deps.wandaHome, { home, platform });
    return { bots: discovery.profiles.map(inspectBot), warnings: [...discovery.warnings] };
  }
  const layout = deps.selectedProfile ?? resolveProfileLayout(deps.wandaHome, "default", platform, home);
  return { bots: [inspectBot(layout)], warnings: [] };
}

function resolvePaseoHome(override: string | undefined, env: NodeJS.ProcessEnv, home: string): string {
  return expandPath(override?.trim() || env.PASEO_HOME?.trim() || "~/.paseo", home);
}

function resolveProvidersMapPath(wandaHome: string, env: NodeJS.ProcessEnv, home: string): string {
  return env.WANDA_PASEO_PROVIDERS_FILE?.trim()
    ? expandPath(env.WANDA_PASEO_PROVIDERS_FILE, home)
    : resolve(wandaHome, "paseo-providers.json");
}

function resolveWandaBinary(wandaHome: string, home: string, override?: string): string {
  if (override?.trim()) return override.trim();
  for (const candidate of [resolve(home, ".local/bin/wanda"), resolve(wandaHome, "bin/wanda")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "wanda";
}

function resolvePaseoBinary(env: NodeJS.ProcessEnv, platform: string): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, "paseo");
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* continue */ }
  }
  if (platform === "darwin") {
    const bundled = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
    try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch { /* continue */ }
  }
  return undefined;
}

function defaultExecPaseo(binary: string, args: string[]): PaseoExecResult {
  const result = spawnSync(binary, args, { encoding: "utf8", shell: false, timeout: 30_000 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}


function readConfig(path: string, max: number, privateMap: boolean) {
  const stat = optionalStat(path), dir = optionalStat(dirname(path));
  if (dir && !dir.isDirectory() || stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("unsafe_config_file");
  if (process.platform !== "win32" && ((stat && (stat.mode & 0o022 || stat.uid !== process.getuid?.())) ||
      privateMap && dir && (dir.uid !== process.getuid?.() || dir.mode & 0o022))) throw new Error("unsafe_config_permissions");
  if (!stat) return { data: {} as Json, stat: null };
  const file = readBoundedFile(path, max, { singleLink: true, noFollow: true });
  try {
    const data: unknown = JSON.parse(new TextDecoder("utf8", {fatal:true}).decode(file.data));
    if (isPlainObject(data)) return { data, stat: file.stat };
  } catch { /* Never echo a malformed document. */ }
  throw new Error("invalid_json");
}

export function runPaseoCommand(args: ParsedPaseoArgs, deps: PaseoCommandDeps): PaseoCommandResult {
  const home = deps.home ?? homedir(), env = deps.env ?? process.env, platform = deps.platform ?? process.platform;
  const paseoHome = resolvePaseoHome(args.paseoHome, env, home), configPath = resolve(paseoHome, "config.json");
  const providersMapPath = resolveProvidersMapPath(deps.wandaHome, env, home);
  const wandaBinary = resolveWandaBinary(deps.wandaHome, home, deps.wandaBinary);
  const result: PaseoCommandResult = { kind: "ok", action: args.action, exitCode: 0, dryRun: args.dryRun,
    paseoHome, configPath, providersMapPath, pluginsEnabled: false, bpaPluginEnabled: false, brainPluginEnabled: false, warnings: [], nextSteps: [] };
  const fail = (error: string): PaseoCommandResult => ({ ...result, error, kind: "error", exitCode: 1 });
  try {
    if (canonicalPath(configPath) === canonicalPath(providersMapPath)) return fail("unsafe_config_file");
    const config = readConfig(configPath, PASEO_CONFIG_MAX_BYTES, false), map = readConfig(providersMapPath, PROVIDERS_MAP_MAX_BYTES, true);
    result.pluginsEnabled = config.data.pluginsEnabled === true;
    result.bpaPluginEnabled = detectPluginEnabled(config.data, BPA_PLUGIN_ID);
    result.brainPluginEnabled = detectPluginEnabled(config.data, BRAIN_PLUGIN_ID);
    const { bots, warnings } = resolveTargetBots(args, deps);
    result.warnings.push(...warnings);
    const canonicalPaseoHome = canonicalPath(paseoHome);
    const nonDefaultPaseoHome = canonicalPaseoHome !== canonicalPath(resolve(home, ".paseo"));
    const plan = planPaseo({ args, bots, configPath, providersMapPath, wandaBinary, canonicalPaseoHome, nonDefaultPaseoHome,
      canonicalWandaHome: canonicalPath(deps.wandaHome), bpaPluginEnabled: result.bpaPluginEnabled, brainPluginEnabled: result.brainPluginEnabled,
      documents: { ...validateAndExtractObjects(config.data, map.data), brainMap: map.data } });
    if (plan.kind === "status") return { ...result, bots: plan.items, nextSteps: plan.nextSteps };
    result.changes = plan.changes; result.warnings.push(...plan.warnings);
    const pluginDir = resolve(deps.appRoot ?? resolve(deps.wandaHome, "app"), "plugins", BRAIN_PLUGIN_ID);
    const missing = args.action === "sync" && plan.needsBrainPlugin && !result.brainPluginEnabled;
    const install = missing && args.installPlugin && !args.dryRun, reload = args.reload && !args.dryRun;
    const reloadBpa = result.bpaPluginEnabled && plan.changes.some(c => c.mode === "plugin");
    if ((install || reload) && (args.paseoHome || env.PASEO_HOST?.trim())) return fail("Refusing to target a non-default Paseo daemon.");
    if (install && !result.pluginsEnabled) return fail("Paseo pluginsEnabled is not true.");
    if (install && !fs.existsSync(resolve(pluginDir, "paseo-plugin.json"))) return fail("Bundled plugin missing.");
    const binary = deps.execPaseo ? "paseo" : install || reload ? resolvePaseoBinary(env, platform) : undefined;
    if ((install || reload) && !binary) return fail("paseo CLI not found in PATH.");
    const next = { ...config.data, agents: { ...plan.agents, providers: plan.paseoProviders } };
    plan.brainMap.providers = plan.brainProviders;
    if (Object.keys(plan.managedProviders).length) plan.brainMap.managedProviders = plan.managedProviders;
    else delete plan.brainMap.managedProviders;
    const serialize = (data: Json, max: number) => {
      const text = JSON.stringify(data, null, 2) + "\n";
      if (Buffer.byteLength(text) > max) throw new Error("configuration_too_large");
      return text;
    };
    const writes = [
      { file: providersMapPath, text: plan.brainMapDirty && serialize(plan.brainMap, PROVIDERS_MAP_MAX_BYTES), stat: map.stat },
      { file: configPath, text: plan.paseoConfigDirty && serialize(next, PASEO_CONFIG_MAX_BYTES), stat: config.stat },
    ];
    if (args.action === "unlink") writes.reverse();
    if (!args.dryRun) for (const { file, text, stat } of writes) {
      if (text && writeFileAtomic(file, text, { expectedStat: stat }).uncertain) return fail("Commit uncertain. Inspect configuration before retrying.");
    }
    const run = (argv: string[]) => {
      if ((deps.execPaseo ?? defaultExecPaseo)(binary!, argv).status !== 0) return fail("paseo " + argv.slice(0, 2).join(" ") + " failed.");
    };
    if (install) { const error = run(["plugin", "install", pluginDir]); if (error) return error; }
    else if (missing) result.nextSteps.push("paseo plugin install " + shellQuote(pluginDir));
    if (reload) {
      if (reloadBpa) { const error = run(["plugin", "reload", BPA_PLUGIN_ID]); if (error) return error; }
      return run(["reload"]) ?? result;
    }
    if (plan.paseoConfigDirty) {
      const host = env.PASEO_HOST?.trim();
      if (nonDefaultPaseoHome || host) {
        const target = host ? "the Paseo instance selected by PASEO_HOST" : "the Paseo instance";
        result.nextSteps.push(`Reload ${reloadBpa ? BPA_PLUGIN_ID + " and " : ""}the configuration on ${target} (home: ${paseoHome}).`);
      } else {
        result.nextSteps.push((reloadBpa ? "paseo plugin reload " + BPA_PLUGIN_ID + " && " : "") + "paseo reload");
      }
    }
    return result;
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    return fail(error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "Paseo configuration failed; inspect both files before retrying.");
  }
}
