import { basename } from "node:path";
import { type ProfileLayout } from "../../profiles.js";
import { isAgentBackendKind, type AgentBackendKind } from "../../backend/types.js";

export const PASEO_CONFIG_MAX_BYTES = 2 * 1024 * 1024;
export const PROVIDERS_MAP_MAX_BYTES = 64 * 1024;
export const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;
// Must match better-paseo-antigravity/server/provider-config.ts suffix validation.
export const BPA_SUFFIX_RE = /^[a-z0-9][a-z0-9-]*$/;
export const PROXY_SOURCE_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const BPA_PLUGIN_ID = "better-paseo-antigravity";
export const BPA_PREFIX = `${BPA_PLUGIN_ID}-`;
export const BRAIN_PLUGIN_ID = "paseo-wanda-brain";

export const RESERVED_PROVIDER_IDS = new Set([
  "acp",
  "antigravity",
  "better-paseo-antigravity",
  "claude",
  "codex",
  "copilot",
  "muse",
  "omp",
  "opencode",
  "pi",
]);

export type ProxyMode = "plugin" | "acp";
export type PaseoAgyMode = "auto" | ProxyMode;

// Proxy slots share a backend. Hook slots must match the exact built-in provider they extend.
type PaseoBackend = { type: "proxy" } | {
  type: "hooks";
  name: string;
  models(current: Record<string, unknown> | undefined, providers: Record<string, unknown>, bot: BotMetadata): unknown[] | undefined;
};
export const paseoBackends = {
  agy: { type: "proxy" },
  claude: { type: "hooks", name: "Claude", models: () => undefined },
  codex: { type: "hooks", name: "Codex", models: () => undefined },
  pi: {
    type: "hooks", name: "Pi",
    models: (current, providers, bot) => buildPiModels(current, isPlainObject(providers.pi) ? providers.pi : undefined, bot.piModel),
  },
} satisfies Record<AgentBackendKind, PaseoBackend>;

type HookMode = { [K in AgentBackendKind]: typeof paseoBackends[K]["type"] extends "hooks" ? K : never }[AgentBackendKind];
export type ProviderMode = ProxyMode | HookMode;

export function isHookMode(value: unknown): value is HookMode {
  return isAgentBackendKind(value) && paseoBackends[value].type === "hooks";
}

export function providerMode(backend: AgentBackendKind, proxyMode: ProxyMode): ProviderMode {
  return isHookMode(backend) ? backend : proxyMode;
}

export function sameBackend(mode: ProviderMode, expected: ProviderMode): boolean {
  return isHookMode(expected) ? mode === expected : !isHookMode(mode);
}

export type PaseoSubcommand = "status" | "sync" | "unlink";

export interface ParsedPaseoArgs {
  action: PaseoSubcommand;
  all: boolean;
  dryRun: boolean;
  json: boolean;
  mode: PaseoAgyMode;
  providerId?: string;
  label?: string;
  installPlugin: boolean;
  reload: boolean;
  paseoHome?: string;
}

export interface PaseoExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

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

export interface PaseoBotStatusItem {
  profile: string;
  backend: AgentBackendKind;
  expectedProviderId: string;
  expectedMode: ProviderMode;
  configuredProviderId?: string;
  configuredMode?: ProviderMode;
  status: "synced" | "drift" | "unlinked" | "backend_mismatch";
  brainMapped?: boolean;
  note?: string;
}

export interface PaseoPlanChange {
  profile: string;
  backend: AgentBackendKind;
  providerId: string;
  mode: ProviderMode;
  action: "create" | "update" | "unchanged" | "remove" | "unmap" | "skip";
  label?: string;
  reason?: string;
}

export interface PaseoCommandResult {
  kind: "ok" | "error";
  action: PaseoSubcommand;
  exitCode: number;
  dryRun?: boolean;
  paseoHome: string;
  configPath: string;
  providersMapPath: string;
  pluginsEnabled: boolean;
  bpaPluginEnabled: boolean;
  brainPluginEnabled: boolean;
  bots?: PaseoBotStatusItem[];
  changes?: PaseoPlanChange[];
  warnings: string[];
  nextSteps: string[];
  error?: string;
}

export function isWandaExecutable(cmd0: string): boolean {
  const base = basename(cmd0).toLowerCase();
  return base === "wanda" || base === "wanda.cmd" || base === "wanda.exe";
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
