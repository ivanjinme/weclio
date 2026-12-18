import { resolve } from "node:path";
import { localFileReason, reportLocalDiagnostic } from "../core/diagnostics.js";
import { PrivateJsonStore } from "../core/safe-fs.js";
import { z } from "zod";
import { systemLocale, t, type Locale } from "../i18n.js";
import { AGENT_BACKENDS, type AgentBackendKind, type BackendProvider } from "../backend/types.js";
import { log, redactSecrets } from "../logger.js";

export const MAX_STATE_BYTES = 4 * 1024 * 1024;
export type StateCommit = "not_committed" | "committed" | "uncertain";

export type FrontendProvider = BackendProvider;
const providerSchema = z.enum(["subscription", "gemini_api"]);
export function isFrontendProvider(value: unknown): value is FrontendProvider {
  return providerSchema.safeParse(value).success;
}
export interface ChatState {
  activeSessionBackend?: AgentBackendKind;
  locale?: Locale;
  footerEnabled?: boolean;
  sessionInstructionsPending?: boolean;
  lastInteractiveAt?: string;
  activeSessionId?: string; activeSessionCwd?: string; activeSessionProvider?: FrontendProvider; defaultCwd: string;
  apiPreferredModel?: string; apiPreferredEffort?: string;
  preferredModeBackend?: AgentBackendKind;
  // Native provider of preferredModel, independent of the frontend subscription/API channel.
  preferredModelProvider?: string;
  preferredModel?: string; preferredEffort?: string; preferredMode?: string; updatedAt: string;
}
const preferenceKeys = {
  subscription: { model: "preferredModel", thought_level: "preferredEffort" },
  gemini_api: { model: "apiPreferredModel", thought_level: "apiPreferredEffort" },
} as const;
export function providerPreferences(state: ChatState | undefined, provider: FrontendProvider,
  defaults: { model?: string; effort?: string } = {}) {
  const keys = preferenceKeys[provider];
  return { model: state?.[keys.model] ?? defaults.model, effort: state?.[keys.thought_level] ?? defaults.effort };
}
export function savedModelProvider(state: ChatState | undefined, provider: FrontendProvider) {
  return provider === "subscription" && state?.preferredModel ? state.preferredModelProvider : undefined;
}
export function setProviderPreference(state: ChatState, provider: FrontendProvider, id: "model" | "thought_level", value: string,
  modelProvider?: string) {
  state[preferenceKeys[provider][id]] = value;
  if (provider === "subscription" && id === "model") {
    if (modelProvider) state.preferredModelProvider = modelProvider;
    else delete state.preferredModelProvider;
  }
}
export function inheritPreferences(state: ChatState, parent: ChatState) {
  for (const field of ["locale", "footerEnabled", "preferredModel", "preferredModelProvider", "preferredEffort",
    "preferredMode", "preferredModeBackend", "apiPreferredModel", "apiPreferredEffort"] as const) {
    // Copy only initial preferences, never session ownership or cwd.
    Object.assign(state, parent[field] !== undefined ? { [field]: parent[field] } : {});
  }
}

/** Untagged v1 sessions belong to agy, regardless of the configured default. Never rewrite them on read. */
export function sessionBackend(state: ChatState): AgentBackendKind {
  return state.activeSessionBackend ?? "agy";
}
export interface PersistedState { version: 1; activeProvider?: FrontendProvider; chats: Record<string, ChatState> }
const chatSchema = z.object({
  activeSessionBackend: z.enum(AGENT_BACKENDS).optional(),
  locale: z.enum(["zh", "en", "zh-TW"]).optional(),
  footerEnabled: z.boolean().optional(),
  sessionInstructionsPending: z.boolean().optional(),
  lastInteractiveAt: z.iso.datetime({ offset: true }).optional(),
  activeSessionProvider: providerSchema.optional(),
  apiPreferredModel: z.string().optional(), apiPreferredEffort: z.string().optional(),
  activeSessionId: z.string().optional(), activeSessionCwd: z.string().optional(), defaultCwd: z.string(),
  preferredModeBackend: z.enum(AGENT_BACKENDS).optional(),
  preferredModelProvider: z.string().optional(),
  preferredModel: z.string().optional(), preferredEffort: z.string().optional(), preferredMode: z.string().optional(),
  updatedAt: z.string(),
});
const stateSchema = z.object({ version: z.literal(1), activeProvider: providerSchema.optional(), chats: z.record(z.string(), chatSchema) });
export class StateStore {
  private state: PersistedState;
  private readonly store: PrivateJsonStore<PersistedState>;
  private outcome?: StateCommit;
  /** Outcome of the last attempted write. Missing-key deletes are not writes. */
  get lastCommit(): StateCommit | undefined { return this.outcome; }

  constructor(readonly file: string, locale?: Locale) {
    this.store = new PrivateJsonStore(resolve(file), stateSchema, MAX_STATE_BYTES, { privateDirectory: true });
    try {
      this.state = this.store.read() ?? { version: 1, chats: {} };
    } catch (error) {
      reportLocalDiagnostic("session state", error instanceof z.ZodError ? "invalid schema" : localFileReason(error));
      throw new Error(t(locale ?? systemLocale(), "invalidStateFile"));
    }
  }
  activeProvider(): FrontendProvider { return this.state.activeProvider ?? "subscription"; }
  setActiveProvider(provider: FrontendProvider): void { this.write({ ...this.state, activeProvider: provider }); }
  get(chatKey: string): ChatState | undefined { return Object.hasOwn(this.state.chats, chatKey) ? { ...this.state.chats[chatKey]! } : undefined; }
  entries(): Array<[string, ChatState]> { return Object.entries(this.state.chats).map(([key, state]) => [key, { ...state }]); }
  set(chatKey: string, value: ChatState): void {
    this.write({ ...this.state, chats: { ...this.state.chats, [chatKey]: { ...value } } });
  }
  delete(chatKey: string): boolean {
    if (!Object.hasOwn(this.state.chats, chatKey)) return false;
    const chats = { ...this.state.chats };
    delete chats[chatKey];
    this.write({ ...this.state, chats });
    return true;
  }
  private write(next: PersistedState): void {
    this.outcome = "not_committed";
    const result = this.store.write(next, text => {
      if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error("state_too_large");
      // Redacted session IDs cannot be resumed safely.
      if (redactSecrets(text) !== text) throw new Error("sensitive_state_rejected");
    });
    this.state = result.value;
    this.outcome = result.uncertain ? "uncertain" : "committed";
    if (result.uncertain) try { log("state_commit_uncertain"); } catch { /* Already published. */ }
  }
}
