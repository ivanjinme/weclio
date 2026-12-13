import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonicalPath, expandPath } from "../path-utils.js";
import { isMissing, optionalStat, readBoundedFile, writeFileAtomic } from "../core/safe-fs.js";
import { discoverProfiles, ProfileError, readProfileEnv, resolveProfileLayout, validateProfileName, type ProfileLayout } from "../profiles.js";
import { DEFAULT_BACKEND, isAgentBackendKind, type AgentBackendKind } from "../backend/types.js";

type Json = Record<string, unknown>;
type HookMode = Exclude<AgentBackendKind, "agy">;
type ProviderMode = HookMode | "plugin" | "acp";
const isHookMode = (value: unknown): value is HookMode => isAgentBackendKind(value) && value !== "agy";
const RESERVED_PROVIDER_IDS = new Set(["acp", "antigravity", "better-paseo-antigravity", "claude", "codex", "copilot", "muse", "omp", "opencode", "pi"]);
export const PASEO_CONFIG_MAX_BYTES = 2 * 1024 * 1024;
export const PROVIDERS_MAP_MAX_BYTES = 64 * 1024;
export const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;
// Must match better-paseo-antigravity/server/provider-config.ts suffix validation.
export const BPA_SUFFIX_RE = /^[a-z0-9][a-z0-9-]*$/;
export const PROXY_SOURCE_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const BPA_PLUGIN_ID = "better-paseo-antigravity";
export const BPA_PREFIX = `${BPA_PLUGIN_ID}-`;
export const BRAIN_PLUGIN_ID = "paseo-wanda-brain";

export interface ParsedPaseoArgs {
  action: "status" | "sync" | "unlink"; all: boolean; dryRun: boolean; json: boolean;
  mode: "auto" | "acp" | "plugin"; providerId?: string; label?: string; installPlugin: boolean; reload: boolean; paseoHome?: string;
}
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


interface PaseoPlanChange {
  profile: string; backend: AgentBackendKind; providerId: string; mode: ProviderMode;
  action: "create" | "update" | "unchanged" | "remove" | "unmap" | "skip"; label?: string; reason?: string;
}
interface BotStatus {
  profile: string; backend: AgentBackendKind; expectedProviderId: string; expectedMode: ProviderMode;
  configuredProviderId?: string; configuredMode?: ProviderMode; status: "synced" | "drift" | "unlinked" | "backend_mismatch";
  brainMapped?: boolean; note?: string;
}
export interface PaseoCommandResult {
  kind: "ok" | "error"; action: ParsedPaseoArgs["action"]; exitCode: number; dryRun?: boolean;
  paseoHome: string; configPath: string; providersMapPath: string;
  pluginsEnabled: boolean; bpaPluginEnabled: boolean; brainPluginEnabled: boolean;
  bots?: BotStatus[]; changes?: PaseoPlanChange[]; warnings: string[]; nextSteps: string[]; error?: string;
}
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface BotMetadata {
  profile: ProfileLayout;
  backend: AgentBackendKind;
  piModel?: string;
  historyArchiveEnabled: boolean;
  mcpEnabled: boolean;
}

function buildPiModels(
  existingEntry: Record<string, unknown> | undefined,
  basePiEntry: Record<string, unknown> | undefined,
  preferredModel: string | undefined,
): unknown[] | undefined {
  if (existingEntry && Array.isArray(existingEntry.models) && existingEntry.models.length > 0) return existingEntry.models;
  if (!basePiEntry || !Array.isArray(basePiEntry.models) || basePiEntry.models.length === 0) return undefined;
  const cloned = structuredClone(basePiEntry.models) as unknown[];
  if (preferredModel && cloned.some((m) => isPlainObject(m) && m.id === preferredModel)) {
    for (const item of cloned) {
      if (!isPlainObject(item)) continue;
      if (item.id === preferredModel) item.isDefault = true;
      else delete item.isDefault;
    }
  }
  return cloned;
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


type Owner = { profile: string; mode: ProviderMode; paseoHome?: string };
function object(value: unknown, name: string): Json {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new Error("invalid_" + name + "_shape");
  return value;
}
export function validateAndExtractObjects(config: Json, brainMap: Json) {
  const agents = object(config.agents, "paseo_agents"), paseoProviders = object(agents.providers, "paseo_providers");
  const brainProviders = object(brainMap.providers, "brain_providers"), managed = object(brainMap.managedProviders, "managed_providers");
  for (const value of [brainMap.wandaBinary, brainMap.wandaHome])
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error("invalid_brain_config_shape");
  for (const [id, row] of Object.entries(managed)) {
    if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || !isPlainObject(row) ||
        typeof row.profile !== "string" || !isValidProfileOrDefault(row.profile) ||
        (!isHookMode(row.mode) && row.mode !== "acp" && row.mode !== "plugin") ||
        (row.paseoHome !== undefined && (typeof row.paseoHome !== "string" || !row.paseoHome.trim())))
      throw new Error("invalid_managed_providers_shape");
  }
  return { agents, paseoProviders, brainProviders, managedProviders: managed as Record<string, Owner> };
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


function profileSlug(profileName: string): string {
  const raw = profileName === "default" ? "wanda" : profileName;
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "wanda";
}

function defaultLabel(profileName: string): string {
  const base = profileName === "default" ? "Wanda" : profileName.charAt(0).toUpperCase() + profileName.slice(1);
  return `${base} · 共享大脑`;
}

function expectedProviderIdFor(profileName: string, mode: ProviderMode): string {
  const slug = profileSlug(profileName);
  if (mode === "plugin") return `${BPA_PREFIX}${slug}`;
  return profileName === "default" ? "wanda" : `wanda-${slug}`;
}


function validateTargetProviderId(id: string, mode: ProviderMode) {
  if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || id in Object.prototype)
    throw new ProfileError("Invalid or reserved Paseo provider ID.");
  if (id.startsWith(BPA_PREFIX) !== (mode === "plugin")) throw new ProfileError("Invalid provider prefix for this mode.");
  if (mode === "plugin" && !BPA_SUFFIX_RE.test(id.slice(BPA_PREFIX.length)))
    throw new ProfileError("Plugin suffix must start with a letter or digit.");
}
function buildAgyCommand(wandaBinary: string, profileName: string): string[] {
  // Always pass explicit -p <profile> (including "default") to prevent ambient selector drift.
  return [wandaBinary, "-p", profileName, "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"];
}


interface PlanInput {
  args: ParsedPaseoArgs;
  bots: readonly BotMetadata[];
  documents: ReturnType<typeof validateAndExtractObjects> & { brainMap: Record<string, unknown> };
  canonicalPaseoHome: string;
  wandaBinary: string;
  configPath: string;
  providersMapPath: string;
  bpaPluginEnabled: boolean;
  brainPluginEnabled: boolean;
}


export function planPaseo(input: PlanInput) {
  const { args, bots, canonicalPaseoHome: home, wandaBinary, bpaPluginEnabled: bpa, brainPluginEnabled: brain } = input;
  const docs = structuredClone(input.documents);
  const { paseoProviders: providers, brainMap, brainProviders: bindings, managedProviders: owners } = docs;
  const changes: PaseoPlanChange[] = [], items: BotStatus[] = [], warnings: string[] = [], steps = new Set<string>();
  const bound = (id: string, profile: string) => {
    const b = inspectBrainBinding(bindings, id);
    return b.kind === "profile" && b.profile === profile;
  };
  for (const bot of bots) {
    const { backend, profile: { name: profile } } = bot;
    const mode = backend !== "agy" ? backend : args.mode === "auto" ? bpa ? "plugin" : "acp" : args.mode;
    const managed = Object.keys(owners).filter(id => owners[id]!.profile === profile && owners[id]!.paseoHome === home);
    const expected = args.providerId ?? managed.find(id => owners[id]!.mode === mode) ?? expectedProviderIdFor(profile, mode);
    const command = buildAgyCommand(wandaBinary, profile);
    // Never infer ownership from arbitrary argv, names or another daemon's records.
    const matches = (entry: unknown, kind: ProviderMode) => isPlainObject(entry) && (isHookMode(kind)
      ? entry.extends === kind && entry.command === undefined
      : entry.extends === (kind === "acp" ? "acp" : undefined) && equal(entry.command, command));
    // v2.2 had no owner row. Only sync may claim an exact launch/binding;
    // status is observational and unlink must never infer deletion rights.
    const legacy = (id: string) => !owners[id] && matches(providers[id], mode) && (isHookMode(mode)
      ? bound(id, profile) : id === expectedProviderIdFor(profile, mode) && !(id in bindings));
    if (args.action === "status") {
      const id = managed.includes(expected) ? expected : managed[0] ?? expected;
      const entry = providers[id], mapped = bound(id, profile), owner = owners[id];
      const actual = owner?.mode ?? (isPlainObject(entry) && isHookMode(entry.extends) ? entry.extends : mode);
      const disabled = isPlainObject(entry) && entry.enabled === false;
      const note = disabled ? "Provider is disabled in Paseo." : legacy(id) ? "Exact legacy configuration; run sync to record ownership." : undefined;
      const status = disabled ? "drift" : !entry ? owner || mapped ? "drift" : "unlinked" : actual !== mode && (isHookMode(actual) || isHookMode(mode))
        ? "backend_mismatch" : (!legacy(id) && (owner?.paseoHome !== home || owner.profile !== profile)) || !matches(entry, actual) ||
          (isHookMode(actual) ? !mapped || !brain : actual === "plugin" && !bpa) ? "drift" : "synced";
      items.push({ profile, backend, expectedProviderId: expected, expectedMode: mode, status, note,
        ...(entry ? { configuredProviderId: id, configuredMode: actual } : {}), brainMapped: isHookMode(mode) ? mapped : undefined });
      if (isHookMode(mode) && !brain) steps.add("Install and enable " + BRAIN_PLUGIN_ID + " in Paseo so " +
        ({ pi: "Pi", claude: "Claude", codex: "Codex" })[mode] + " bots receive shared-brain hooks.");
      continue;
    }
    if (args.action === "unlink") {
      const ids = args.providerId ? [args.providerId] : new Set([...managed, ...Object.keys(bindings).filter(id => bound(id, profile))]);
      for (const id of ids) {
        if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || id in Object.prototype) continue;
        const owner = owners[id], entry = providers[id], mapped = bound(id, profile);
        if (owner && !managed.includes(id) || !owner && !mapped) continue;
        const kind = owner?.mode ?? mode;
        if (owner && (entry !== undefined && !matches(entry, kind) || id in bindings && (!mapped || !isHookMode(kind)))) {
          warnings.push("Changed provider kept: " + id); continue;
        }
        if (mapped) delete bindings[id];
        if (owner) { delete owners[id]; delete providers[id]; }
        changes.push({ profile, backend, mode: kind, providerId: id, action: owner && entry ? "remove" : "unmap" });
      }
      continue;
    }
    validateTargetProviderId(expected, mode);
    const id = expected, owner = owners[id], current = providers[id], hook = isHookMode(mode);
    const b = inspectBrainBinding(bindings, id);
    if (!hook && b.kind !== "absent") throw new ProfileError("Provider already has a mapping: " + id);
    if (b.kind === "external_or_invalid") throw new ProfileError("Refusing to overwrite independent envFile or unrecognized mapping.");
    if ((owner && (!managed.includes(id) || owner.mode !== mode)) || (b.kind === "profile" && b.profile !== profile) ||
        (current !== undefined && ((!owner && !legacy(id)) || !matches(current, mode) || hook && !bound(id, profile))))
      throw new ProfileError("Refusing to overwrite existing non-Wanda or differently bound Paseo provider " + id);
    const before = object(current, "provider"), label = args.label ?? (typeof before.label === "string" ? before.label : defaultLabel(profile));
    const models = mode === "pi" ? buildPiModels(before, isPlainObject(providers.pi) ? providers.pi : undefined, bot.piModel) : undefined;
    const next = hook ? { ...before, extends: mode, label, ...(models ? { models } : {}) } :
      { ...before, ...(mode === "acp" ? { extends: mode } : {}), label, command };
    let changed = !equal(current, next) || !owner;
    if (hook) {
      const old = bindings[id], base = isPlainObject(old) ? old : {};
      bindings[id] = { ...base, profile, archiveHistory: base.archiveHistory ?? bot.historyArchiveEnabled };
      changed ||= !equal(old, bindings[id]) || !brainMap.wandaBinary;
      brainMap.wandaBinary ??= wandaBinary;
    }
    if (mode === "plugin" && !bpa) warnings.push(BPA_PLUGIN_ID + " is not enabled.");
    owners[id] = { profile, mode, paseoHome: home };
    providers[id] = next;
    changes.push({ profile, backend, providerId: id, mode, label, action: !current ? "create" : changed ? "update" : "unchanged" });
  }
  if (args.action === "status") return { kind: "status" as const, items, nextSteps: [...steps] };
  return { kind: "changes" as const, ...docs, changes, warnings,
    paseoConfigDirty: !equal(providers, input.documents.paseoProviders), brainMapDirty: !equal(brainMap, input.documents.brainMap) ||
      !equal(bindings, input.documents.brainProviders) || !equal(owners, input.documents.managedProviders),
    needsBrainPlugin: changes.some(c => isHookMode(c.mode)) };
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9._/@:~-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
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
    const plan = planPaseo({ args, bots, configPath, providersMapPath, wandaBinary, canonicalPaseoHome: canonicalPath(paseoHome),
      bpaPluginEnabled: result.bpaPluginEnabled, brainPluginEnabled: result.brainPluginEnabled,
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
    if (plan.paseoConfigDirty) result.nextSteps.push((reloadBpa ? "paseo plugin reload " + BPA_PLUGIN_ID + " && " : "") + "paseo reload");
    return result;
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    return fail(error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "Paseo configuration failed; inspect both files before retrying.");
  }
}
