import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { canonicalPath, expandPath } from "../../path-utils.js";
import { isMissing } from "../../bridge/safe-io.js";
import { discoverProfiles, ProfileError, readProfileEnv, resolveProfileLayout, validateProfileName, type ProfileLayout } from "../../profiles.js";
import { DEFAULT_BACKEND, isAgentBackendKind } from "../../backend/types.js";
import {
  BPA_SUFFIX_RE, PROXY_SOURCE_RE, isWandaExecutable, BPA_PREFIX, RESERVED_PROVIDER_IDS, type ProviderMode, isHookMode,
  type ParsedPaseoArgs, type PaseoCommandDeps, isPlainObject, type BotMetadata,
} from "./model.js";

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

export interface AgyDetectContext {
  wandaHome: string;
  home: string;
  knownAcpProxyScripts: Set<string>;
}

function isKnownWandaAcpProxyScript(cmd: string[], knownScripts: Set<string>): boolean {
  if (cmd.length < 2) return false;
  const base = basename(cmd[0]!).toLowerCase();
  if (base !== "node" && base !== "node.exe") return false;
  const script = cmd[1]!;
  return knownScripts.has(resolve(script)) || knownScripts.has(canonicalPath(script));
}

/** Strictly identifies a Wanda `acp-proxy` launch command matching parseProxyArgs() rules. */
function detectWandaAgyProfileFromEntry(entry: Record<string, unknown>, ctx: AgyDetectContext): string | undefined {
  const cmd = entry.command;
  if (!Array.isArray(cmd) || cmd.length < 2 || !cmd.every((item): item is string => typeof item === "string")) {
    return undefined;
  }

  let argsBeforeProxy: string[];
  let argsAfterProxy: string[];
  if (isWandaExecutable(cmd[0]!)) {
    const acpProxyIdx = cmd.indexOf("acp-proxy");
    if (acpProxyIdx < 1) return undefined;
    argsBeforeProxy = cmd.slice(1, acpProxyIdx);
    argsAfterProxy = cmd.slice(acpProxyIdx + 1);
  } else if (isKnownWandaAcpProxyScript(cmd, ctx.knownAcpProxyScripts)) {
    argsBeforeProxy = [];
    argsAfterProxy = cmd.slice(2);
  } else {
    return undefined;
  }

  // Match parseProxyArgs(): any --env-file before `--` (even after `acp`) indicates an independent env file.
  const endOfOptions = argsAfterProxy.indexOf("--");
  const proxyOptions = endOfOptions < 0 ? argsAfterProxy : argsAfterProxy.slice(0, endOfOptions);
  if (!argsAfterProxy.includes("acp")) return undefined;
  if (proxyOptions.some((arg) => arg === "--env-file" || arg.startsWith("--env-file="))) {
    return undefined;
  }

  let selected: string | undefined;
  for (let i = 0; i < argsBeforeProxy.length; i++) {
    const arg = argsBeforeProxy[i]!;
    if (arg === "-p" || arg === "--profile" || arg === "-b" || arg === "--bot") {
      const value = argsBeforeProxy[++i];
      if (!value || value.startsWith("-") || selected !== undefined) return undefined;
      selected = value.trim();
      continue;
    }
    if (arg.startsWith("--profile=") || arg.startsWith("--bot=")) {
      if (selected !== undefined) return undefined;
      const value = arg.slice(arg.indexOf("=") + 1).trim();
      if (!value) return undefined;
      selected = value;
      continue;
    }
    return undefined;
  }

  if (entry.env !== undefined && !isPlainObject(entry.env)) return undefined;
  const envObj = isPlainObject(entry.env) ? entry.env : undefined;
  if (envObj) {
    if (typeof envObj.WANDA_ENV_FILE === "string" && envObj.WANDA_ENV_FILE.trim()) return undefined;
    if (typeof envObj.AGY_BOT_ENV_FILE === "string" && envObj.AGY_BOT_ENV_FILE.trim()) return undefined;
    if (typeof envObj.WANDA_HOME === "string" && envObj.WANDA_HOME.trim()) {
      if (canonicalPath(expandPath(envObj.WANDA_HOME, ctx.home)) !== canonicalPath(ctx.wandaHome)) {
        return undefined;
      }
    }
  }

  if (selected) return selected;
  const envProfile = typeof envObj?.WANDA_PROFILE === "string"
    ? envObj.WANDA_PROFILE.trim()
    : (typeof envObj?.WANDA_BOT === "string" ? envObj.WANDA_BOT.trim() : "");
  return envProfile || "default";
}

export function detectAgyEntryMode(providerId: string, entry: Record<string, unknown>): "plugin" | "acp" | undefined {
  if (providerId.startsWith(BPA_PREFIX) && BPA_SUFFIX_RE.test(providerId.slice(BPA_PREFIX.length)) && !Object.hasOwn(entry, "extends")) {
    return "plugin";
  }
  return entry.extends === "acp" ? "acp" : undefined;
}

type BrainBindingInspection =
  | { kind: "absent" }
  | { kind: "profile"; profile: string }
  | { kind: "external_or_invalid" };

function isValidProfileOrDefault(name: string): boolean {
  if (name === "default") return true;
  try { validateProfileName(name); return true; } catch { return false; }
}

export function inspectBrainBinding(brainProviders: Record<string, unknown>, providerId: string): BrainBindingInspection {
  if (!(providerId in brainProviders)) return { kind: "absent" };
  const raw = brainProviders[providerId];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed && isValidProfileOrDefault(trimmed) ? { kind: "profile", profile: trimmed } : { kind: "external_or_invalid" };
  }
  if (!isPlainObject(raw)) return { kind: "external_or_invalid" };
  if (raw.envFile !== undefined) return { kind: "external_or_invalid" };
  if (raw.archiveHistory !== undefined && typeof raw.archiveHistory !== "boolean") return { kind: "external_or_invalid" };
  if (raw.mcpEnabled !== undefined && typeof raw.mcpEnabled !== "boolean") return { kind: "external_or_invalid" };
  if (raw.proxySource !== undefined && (typeof raw.proxySource !== "string" || !PROXY_SOURCE_RE.test(raw.proxySource.trim()))) {
    return { kind: "external_or_invalid" };
  }
  if (raw.profile === undefined) return { kind: "profile", profile: "default" };
  if (typeof raw.profile === "string" && raw.profile.trim() && isValidProfileOrDefault(raw.profile.trim())) {
    return { kind: "profile", profile: raw.profile.trim() };
  }
  return { kind: "external_or_invalid" };
}

export interface ManagedProviderRecord {
  profile: string;
  mode: ProviderMode;
  paseoHome?: string;
}

export function validateAndExtractObjects(paseoConfig: Record<string, unknown>, brainMap: Record<string, unknown>) {
  if (paseoConfig.agents !== undefined && !isPlainObject(paseoConfig.agents)) throw new Error("invalid_paseo_agents_shape");
  const agents: Record<string, unknown> = isPlainObject(paseoConfig.agents) ? paseoConfig.agents : {};
  if (agents.providers !== undefined && !isPlainObject(agents.providers)) throw new Error("invalid_paseo_providers_shape");
  const paseoProviders: Record<string, unknown> = isPlainObject(agents.providers) ? agents.providers : {};

  if (brainMap.providers !== undefined && !isPlainObject(brainMap.providers)) throw new Error("invalid_brain_providers_shape");
  if (brainMap.wandaBinary !== undefined && (typeof brainMap.wandaBinary !== "string" || !brainMap.wandaBinary.trim())) {
    throw new Error("invalid_brain_config_shape");
  }
  if (brainMap.wandaHome !== undefined && (typeof brainMap.wandaHome !== "string" || !brainMap.wandaHome.trim())) {
    throw new Error("invalid_brain_config_shape");
  }
  const brainProviders: Record<string, unknown> = isPlainObject(brainMap.providers) ? brainMap.providers : {};

  const managedProviders: Record<string, ManagedProviderRecord> = {};
  if (brainMap.managedProviders !== undefined) {
    if (!isPlainObject(brainMap.managedProviders)) throw new Error("invalid_managed_providers_shape");
    for (const [id, entry] of Object.entries(brainMap.managedProviders)) {
      if (
        !isPlainObject(entry) ||
        typeof entry.profile !== "string" ||
        !entry.profile.trim() ||
        !isValidProfileOrDefault(entry.profile.trim()) ||
        (entry.mode !== "plugin" && entry.mode !== "acp" && !isHookMode(entry.mode)) ||
        (entry.paseoHome !== undefined && (typeof entry.paseoHome !== "string" || !entry.paseoHome.trim()))
      ) {
        throw new Error("invalid_managed_providers_shape");
      }
      managedProviders[id] = {
        profile: entry.profile.trim(),
        mode: entry.mode,
        ...(typeof entry.paseoHome === "string" ? { paseoHome: entry.paseoHome.trim() } : {}),
      };
    }
  }
  return { agents, paseoProviders, brainProviders, managedProviders };
}

export function detectPluginEnabled(config: Record<string, unknown>, pluginId: string): boolean {
  if (config.pluginsEnabled !== true) return false;
  const plugins = isPlainObject(config.plugins) ? config.plugins : undefined;
  const entry = plugins && isPlainObject(plugins[pluginId]) ? plugins[pluginId] : undefined;
  return Boolean(entry && entry.enabled !== false);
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


/** Resolve filesystem-dependent ownership once, before diffing the cloned documents. */
export function detectAgyProfiles(providers: Record<string, unknown>, context: AgyDetectContext): Map<string, string> {
  const profiles = new Map<string, string>();
  for (const [id, entry] of Object.entries(providers)) {
    if (RESERVED_PROVIDER_IDS.has(id) || !isPlainObject(entry)) continue;
    const profile = detectWandaAgyProfileFromEntry(entry, context);
    if (profile !== undefined) profiles.set(id, profile);
  }
  return profiles;
}
