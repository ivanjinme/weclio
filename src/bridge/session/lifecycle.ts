import { isApprovalMode } from "../../backend/permission-policy.js";
import { DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_EFFORT } from "../../config.js";
import type {
  AgentBackendKind, BackendCapabilities, AgentBackend, SessionInfo, SessionUpdate,
} from "../../backend/types.js";
import { canonicalPath } from "../../path-utils.js";
import { UiError, UiErrorCode, type CardStatus } from "../../i18n.js";
import type { MemoryOptions } from "../memory/memory.js";
import { snapshotBotSkills } from "../skills/skills.js";
import { sessionBackend, type FrontendProvider, type StateStore } from "../state-store.js";
import { detachSession, StaleChatOperation, type LiveSession, type Runtime } from "./types.js";

export function recentUniqueSessions(sessions: SessionInfo[]): SessionInfo[] {
  const timestamp = (s: SessionInfo) => { const n = Date.parse(s.updatedAt ?? ""); return Number.isFinite(n) ? n : 0; };
  const sorted = [...sessions].sort((a, b) => timestamp(b) - timestamp(a));
  const seen = new Set<string>();
  return sorted.filter(s => { if (seen.has(s.sessionId)) return false; seen.add(s.sessionId); return true; });
}

export function normalizedCwd(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  try { return canonicalPath(path); } catch { return path; } // History may reference inaccessible paths.
}

export interface SessionLifecycleHost {
  readonly controls: import("./chat-control.js").ChatControl;
  readonly runtimes: Map<string, Runtime>;
  readonly earlyMetadata: Map<string, Map<string, SessionUpdate>>;
  readonly sessionInstructionsEnabled: boolean;
  readonly store: StateStore;
  readonly config: {
    cancelTimeoutMs: number;
    defaultCwd: string;
    sessionRolloverHandoff?: boolean;
    geminiFallbackModel?: string;
    geminiFallbackEffort?: string;
  };
  client(): AgentBackend;
  provider(): FrontendProvider;
  backendCapabilities(): Readonly<BackendCapabilities>;
  isStopping(): boolean;
  isSwitching(): boolean;
  hasIsolatedRun(client: AgentBackend, sessionId: string): boolean;
  runtime(chatKey: string): Runtime;
  cwd(path: string): string;
  memoryOptions(): MemoryOptions;
  userInput(chatKey: string): void;
  save(chatKey: string, r: Pick<Runtime, "state">): void;
  metadata(r: LiveSession, update: SessionUpdate): void;
  clearQueue(chatKey: string, notify?: boolean): void;
  readonly asyncOutput: import("./async-output.js").AsyncOutputBuffer;
  invalidateApprovals(chatKey: string, status: CardStatus): void;
  invalidateQuestions(chatKey: string, status: CardStatus): void;
  cancelRuntime(chatKey: string, r: Runtime): Promise<boolean>;
  adjustOpeningSessions(delta: number): number;
  adjustReadOnlyInFlight(delta: number): void;
}

/** Owns session acquisition, adoption, preference replay, listing/resolution, and config/cwd mutations. */
export class SessionLifecycle {
  private resumingSessions = new Map<string, string>();
  private sessionProviders = new WeakMap<SessionInfo, FrontendProvider>();
  private sessionBackends = new WeakMap<SessionInfo, AgentBackendKind>();

  constructor(private readonly host: SessionLifecycleHost) {}

  async closeProviderSession(client: AgentBackend, id: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.host.config.cancelTimeoutMs;
    try {
      await Promise.race([
        Promise.resolve().then(() => client.closeSession(id, { timeoutMs, resetOnTimeout: false })).catch(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref(); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async ensure(r: Runtime, chatKey: string, gen: number, assertLive?: () => void, shouldRoll?: () => boolean): Promise<void> {
    this.host.controls.checkGeneration(chatKey, gen);
    r.idleMs = 0;
    await this.host.client().ensureConnected(); this.host.controls.checkGeneration(chatKey, gen);
    assertLive?.();
    if (r.state.activeSessionId && sessionBackend(r.state) !== this.host.backendCapabilities().kind) {
      delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend;
      delete r.state.activeSessionProvider; delete r.state.sessionInstructionsPending;
      r.handoffPending = undefined; detachSession(r); r.version++;
      this.host.save(chatKey, r);
    }
    if ((r.state.activeSessionProvider ?? "subscription") !== this.host.provider()) {
      r.handoffPending ??= { reason: "provider_switch", fromProvider: r.state.activeSessionProvider ?? "subscription", previousSessionId: r.state.activeSessionId };
      delete r.state.activeSessionId; detachSession(r);
    }
    if (r.state.activeSessionId && this.isSessionInUse(chatKey, r.state.activeSessionId))
      throw new UiError(UiErrorCode.SessionInUse);
    const rolloverFrom = r.state.activeSessionId && shouldRoll?.() ? r.state.activeSessionId : undefined;
    if (r.session && !rolloverFrom) return;
    const cwd = this.host.cwd(r.state.activeSessionCwd ?? r.state.defaultCwd);
    if (rolloverFrom) {
      // Unlike /new, never clear a queue or revoke interactions. Keep the durable
      // binding until openSession has replayed preferences and saved its replacement.
      if (r.session) {
        detachSession(r);
        this.host.asyncOutput.resetSession(chatKey);
        await this.closeProviderSession(this.host.client(), rolloverFrom);
      }
      await this.openSession(chatKey, r, cwd, gen, { rolloverFrom });
      this.host.controls.checkGeneration(chatKey, gen);
      return;
    }
    if (assertLive && (!r.state.activeSessionId || cwd !== r.state.activeSessionCwd)) throw new StaleChatOperation();
    await this.openSession(chatKey, r, cwd, gen, { sessionId: r.state.activeSessionId, assertLive });
    this.host.controls.checkGeneration(chatKey, gen);
  }

  private async openSession(chatKey: string, r: Runtime, cwd: string, gen: number, options: {
    sessionId?: string; explicitResume?: boolean; assertLive?: () => void; rolloverFrom?: string;
  } = {}): Promise<void> {
    const { sessionId, explicitResume, assertLive, rolloverFrom } = options;
    this.host.controls.checkGeneration(chatKey, gen);
    // Reserve synchronously before the RPC await: different chat queues may resume concurrently.
    if (sessionId) {
      if (this.isSessionInUse(chatKey, sessionId)) throw new UiError(UiErrorCode.SessionInUse);
      this.resumingSessions.set(sessionId, chatKey);
    }
    const client = this.host.client();
    const epoch = r.sessionEpoch;
    this.host.asyncOutput.resetSession(chatKey);
    this.host.adjustOpeningSessions(1);
    try {
      // Scoped modes must be in effect at thread creation, before preference replay.
      const initial = this.host.backendCapabilities().approval === "guarded" && r.state.preferredMode
        ? { approvalMode: r.state.preferredMode } : undefined;
      const session = sessionId
        ? await client.resumeSession(sessionId, cwd, assertLive ? { ...initial, requireExisting: true } : initial)
        : await client.newSession(cwd, initial);
      try {
        this.host.controls.checkGeneration(chatKey, gen);
        assertLive?.();
        if (assertLive && session.sessionId !== sessionId) throw new StaleChatOperation();
        if (this.isSessionInUse(chatKey, session.sessionId)) throw new UiError(UiErrorCode.SessionInUse);
        this.resumingSessions.set(session.sessionId, chatKey);
        const live: LiveSession = { options: session.configOptions, contextWarnTier: 0,
          availableCommands: new Map(), commandsReady: false, commandsWaiters: new Set() };
        await this.replay(live, session.sessionId, r.state, chatKey, gen, assertLive);
        this.host.controls.checkGeneration(chatKey, gen); assertLive?.();
        if (this.host.runtimes.get(chatKey) !== r || r.sessionEpoch !== epoch) throw new StaleChatOperation();
        for (const update of this.host.earlyMetadata.get(session.sessionId)?.values() ?? []) this.host.metadata(live, update);
        if (sessionId && this.host.sessionInstructionsEnabled) live.skillSnapshot = snapshotBotSkills(this.host.memoryOptions());
        // Read durable preferences after replay: locale/footer may change outside the queue.
        const state = { ...r.state, activeSessionId: session.sessionId, activeSessionCwd: cwd,
          activeSessionProvider: this.host.provider(), activeSessionBackend: this.host.backendCapabilities().kind };
        // A new binding (including manual /resume) starts without an idle baseline.
        if (!sessionId || explicitResume) delete state.lastInteractiveAt;
        if (explicitResume) delete state.sessionInstructionsPending;
        if (!sessionId && this.host.sessionInstructionsEnabled) state.sessionInstructionsPending = true;
        this.host.save(chatKey, { state });
        this.host.controls.checkGeneration(chatKey, gen);
        r.state = state; r.session = live; r.version++; r.sessionEpoch++; r.idleMs = 0;
        if (rolloverFrom) r.handoffPending = this.host.config.sessionRolloverHandoff === false ? undefined :
          { reason: "session_rollover", previousSessionId: rolloverFrom };
      } catch (error) {
        // The original binding was never changed: failed new stays unbound, failed
        // resume retains its retryable ID. Do not release another chat's live handle.
        if (!this.isSessionInUse(chatKey, session.sessionId) && !this.host.hasIsolatedRun(client, session.sessionId)) {
          try { await client.closeSession(session.sessionId, { timeoutMs: this.host.config.cancelTimeoutMs, resetOnTimeout: false }); }
          catch { /* Cleanup is scoped to this handle, never reset the shared backend. */ }
        }
        throw error;
      } finally {
        this.host.earlyMetadata.delete(session.sessionId);
        if (this.resumingSessions.get(session.sessionId) === chatKey) this.resumingSessions.delete(session.sessionId);
      }
    } finally {
      if (sessionId && this.resumingSessions.get(sessionId) === chatKey) this.resumingSessions.delete(sessionId);
      if (!this.host.adjustOpeningSessions(-1)) this.host.earlyMetadata.clear();
    }
  }

  private async replay(r: LiveSession, sessionId: string, state: Runtime["state"], chatKey: string, gen: number, assertLive?: () => void): Promise<void> {
    const provider = this.host.provider(), cfg = this.host.config;
    const model = provider === "gemini_api" ? state.apiPreferredModel ?? cfg.geminiFallbackModel ?? DEFAULT_GEMINI_MODEL : state.preferredModel;
    const effort = provider === "gemini_api" ? state.apiPreferredEffort ?? cfg.geminiFallbackEffort ?? DEFAULT_GEMINI_EFFORT : state.preferredEffort;
    // Model selection changes the available thought levels; inspect the refreshed options next.
    for (const [id, value] of [["model", model], ["thought_level", effort], ["mode", state.preferredMode]]) {
      const option = r.options.find(o => o.id === id);
      if (value && option && option.currentValue !== value && option.options.some(o => o.value === value)) {
        const options = await this.host.client().setConfigOption(sessionId, id!, value);
        this.host.controls.checkGeneration(chatKey, gen); assertLive?.(); r.options = options;
      }
    }
  }

  async closeCurrent(chatKey: string, r: Runtime, gen: number, preserveBinding = false): Promise<void> {
    this.host.controls.checkGeneration(chatKey, gen);
    this.host.clearQueue(chatKey, true);
    this.host.asyncOutput.flush(chatKey); this.host.asyncOutput.resetSession(chatKey);
    const wasLoaded = r.session;
    r.handoffPending = undefined;
    if (r.session) detachSession(r);
    this.host.invalidateApprovals(chatKey, { code: "closed" });
    this.host.invalidateQuestions(chatKey, { code: "closed" });
    if (r.state.activeSessionId && wasLoaded) {
      // A missing close acknowledgement must not reset other topics on the shared transport.
      try { await this.host.client().closeSession(r.state.activeSessionId, { resetOnTimeout: false }); } catch { /* already closed is idempotent */ }
    }
    this.host.controls.checkGeneration(chatKey, gen);
    if (preserveBinding) return; // Keep the original retryable binding until adoption commits.
    r.version++;
    delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend; delete r.state.sessionInstructionsPending;
    this.host.save(chatKey, r);
  }

  isSessionInUse(chatKey: string, sessionId: string): boolean {
    const resuming = this.resumingSessions.get(sessionId);
    const backendKind = this.host.backendCapabilities().kind, provider = this.host.provider();
    return this.host.hasIsolatedRun(this.host.client(), sessionId) || (resuming !== undefined && resuming !== chatKey) ||
      [...this.host.runtimes].some(([key, other]) => key !== chatKey && other.state.activeSessionId === sessionId && sessionBackend(other.state) === backendKind && (other.state.activeSessionProvider ?? "subscription") === provider) ||
      this.host.store.entries().some(([key, state]) => key !== chatKey && state.activeSessionId === sessionId && sessionBackend(state) === backendKind && (state.activeSessionProvider ?? "subscription") === provider);
  }

  newSession(chatKey: string, path?: string, force = false): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.controls.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey);
      if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
      const cwd = this.host.cwd(path ?? r.state.defaultCwd);
      if (r.tracker.activeTurn) await this.host.cancelRuntime(chatKey, r);
      this.host.controls.checkGeneration(chatKey, gen);
      await this.host.client().ensureConnected(); this.host.controls.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen); this.host.controls.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen);
    }, undefined);
  }

  resumeSession(chatKey: string, session: SessionInfo): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.controls.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey);
      if (r.tracker.activeTurn) throw new UiError(UiErrorCode.ResumeWhileRunning);
      const backendKind = this.host.backendCapabilities().kind, provider = this.host.provider();
      const sourceBackend = this.sessionBackends.get(session);
      if ((sourceBackend !== undefined && sourceBackend !== backendKind) ||
        (sourceBackend === undefined && this.host.store.entries().some(([, state]) =>
          state.activeSessionId === session.sessionId && sessionBackend(state) !== backendKind)))
        throw new UiError(UiErrorCode.BackendChanged);
      const source = this.sessionProviders.get(session);
      if (source !== undefined && source !== provider) throw new UiError(UiErrorCode.ProviderChanged);
      // Old subscription callers may supply an ID directly. API/unowned cross-provider
      // candidates must first be proven to exist in the current provider's own list.
      if (source === undefined && (provider === "gemini_api" ||
        (r.state.activeSessionId === session.sessionId && (r.state.activeSessionProvider ?? "subscription") !== provider))) {
        const candidates = await this.providerSessions(r.state.defaultCwd); this.host.controls.checkGeneration(chatKey, gen);
        if (!candidates.some(candidate => candidate.sessionId === session.sessionId &&
          normalizedCwd(candidate.cwd) === normalizedCwd(session.cwd))) throw new UiError(UiErrorCode.ProviderChanged);
      }
      // A session must not be simultaneously owned by two chats.
      if (this.isSessionInUse(chatKey, session.sessionId))
        throw new UiError(UiErrorCode.SessionInUse);
      const cwd = this.host.cwd(session.cwd ?? r.state.defaultCwd);
      await this.host.client().ensureConnected(); this.host.controls.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen, true); this.host.controls.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen, { sessionId: session.sessionId, explicitResume: true });
    }, undefined);
  }

  private async providerSessions(cwd: string): Promise<SessionInfo[]> {
    // Keep local-first selection in the manager even when the backend scans all headers.
    const provider = this.host.provider(), { kind: backendKind, listSessionsScope } = this.host.backendCapabilities();
    const sessions = await this.host.client().listSessions(listSessionsScope === "all" ? undefined : cwd);
    for (const session of sessions) { this.sessionProviders.set(session, provider); this.sessionBackends.set(session, backendKind); }
    return sessions;
  }

  async listSessions(chatKey: string, all = false): Promise<SessionInfo[]> {
    // Wait for existing controls without becoming control work ourselves, but fence provider switches.
    this.host.adjustReadOnlyInFlight(1);
    try {
      await this.host.controls.queues.get(chatKey)?.catch(() => {});
      if (this.host.isStopping()) throw new UiError(UiErrorCode.Stopping);
      if (this.host.isSwitching()) throw new UiError(UiErrorCode.ProviderSwitching);
      const cwd = this.host.runtime(chatKey).state.defaultCwd;
      const sessions = await this.providerSessions(cwd);
      const unique = recentUniqueSessions(sessions);
      const currentCwd = normalizedCwd(cwd);
      const local = unique.filter(s => normalizedCwd(s.cwd) === currentCwd);
      return (all || !local.length ? unique : local).slice(0, 8);
    } finally { this.host.adjustReadOnlyInFlight(-1); }
  }

  async resolveSession(chatKey: string, query: string, cached: SessionInfo[] = []): Promise<SessionInfo> {
    if (/^[1-8]$/.test(query)) {
      const selected = cached[Number(query) - 1];
      if (selected) return selected;
      throw new UiError(UiErrorCode.SessionsRequired);
    }
    const all = recentUniqueSessions(await this.host.controls.control(chatKey, () => this.providerSessions(this.host.runtime(chatKey).state.defaultCwd)));
    const exact = all.find(s => s.sessionId === query);
    if (exact) return exact;
    const matches = query ? all.filter(s => s.sessionId.startsWith(query)) : [];
    if (matches.length !== 1) throw new UiError(UiErrorCode.SessionNotUnique);
    return matches[0]!;
  }

  setConfig(chatKey: string, id: string, value: string): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.controls.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey); await this.ensure(r, chatKey, gen); this.host.controls.checkGeneration(chatKey, gen);
      await this.applyConfig(chatKey, r, gen, id, value);
    }, undefined);
  }

  /** Inside the caller's control transaction. A successful remote change is not rolled back. */
  async applyConfig(chatKey: string, r: Runtime, gen: number, id: string, value: string, onApplied?: () => void): Promise<void> {
    const epoch = r.sessionEpoch;
    const option = r.session?.options.find(o => o.id === id);
    if (id === "mode" && !isApprovalMode(value) || !option?.options.some(o => o.value === value)) throw new UiError(UiErrorCode.UnsupportedOption);
    const options = await this.host.client().setConfigOption(r.state.activeSessionId!, id, value);
    onApplied?.();
    if (!r.session || r.sessionEpoch !== epoch || this.host.isStopping()) throw new StaleChatOperation();
    this.host.controls.checkGeneration(chatKey, gen); r.session.options = options; r.version++;
    const provider = this.host.provider();
    if (id === "model") {
      if (provider === "gemini_api") r.state.apiPreferredModel = value; else r.state.preferredModel = value;
    } else if (id === "thought_level") {
      if (provider === "gemini_api") r.state.apiPreferredEffort = value; else r.state.preferredEffort = value;
    } else if (id === "mode") {
      r.modeRevision++;
      this.host.invalidateApprovals(chatKey, { code: "cancelled" });
      if (options.find(o => o.id === "mode")?.currentValue !== value) throw new UiError(UiErrorCode.UnsupportedOption);
      r.state.preferredMode = value;
      const caps = this.host.backendCapabilities();
      if (caps.approval === "guarded") r.state.preferredModeBackend = caps.kind;
      else delete r.state.preferredModeBackend;
    }
    this.host.save(chatKey, r);
  }

  resetCwd(chatKey: string): Promise<void> {
    return this.setCwd(chatKey, this.host.config.defaultCwd);
  }

  setCwd(chatKey: string, path: string): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.controls.control(chatKey, async () => this.saveDefaultCwd(chatKey, this.host.runtime(chatKey), this.host.cwd(path)));
  }

  /** Called inside a chat control with an already validated directory. save() also mutates updatedAt. */
  saveDefaultCwd(chatKey: string, r: Runtime, defaultCwd: string): void {
    const previous = r.state;
    r.state = { ...previous, defaultCwd };
    try { this.host.save(chatKey, r); } catch (error) { r.state = previous; throw error; }
  }
}
