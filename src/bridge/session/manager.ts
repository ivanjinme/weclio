import { BackendEvents } from "./backend-events.js";
import { SessionRuntimes, sessionManagerOptions, type SessionEnvironment, type SessionManagerOptions } from "./runtime.js";
export { sessionManagerOptions, type SessionManagerOptions } from "./runtime.js";
import { PromptDelivery } from "./prompt-delivery.js";
export { MEMORY_FLUSH_PROMPT } from "./prompt-delivery.js";
import { parseChatKey } from "../chat-key.js";
import {
  capabilitiesFor,
  type AgentBackendKind, type CompactResult, type AgentBackend, type AcpConfigOption, type ModelSelection,
  type PromptContentBlock,
  type SessionInfo, type SessionUsageStats,
} from "../../backend/types.js";
import { Watch } from "./watch.js";
import { log } from "../../logger.js";
import { StateStore, type ChatState, type FrontendProvider } from "../state-store.js";
import { FailedInputs, RETRY_TTL, type FailedInput } from "./failed-inputs.js";
import { turnText, type TurnOutcome, type ActiveTurn, type CancelSource } from "./turn-tracker.js";
import { UiError, UiErrorCode, type Locale, type CardStatus } from "../../i18n.js";
import { recordSkillUsage } from "../skills/usage.js";
import { extractSkillProposalDirectives } from "../skills/store.js";
import { prepareOutboundFile, extractOutboundFiles, type OutboundFile } from "../outbound-files.js";
import { appendHistory, type HistoryOrigin } from "../memory/history.js";
import type { MemoryOptions } from "../memory/memory.js";
import { AsyncOutputBuffer } from "./async-output.js";
import { InteractionCoordinator } from "./interactions.js";
import { IsolatedRunner, type IsolatedTaskOptions } from "./isolated-runner.js";
import { ChatControl } from "./chat-control.js";
import { SessionLifecycle } from "./lifecycle.js";
import { SessionTaskQueue } from "./task-queue.js";
import {
  detachSession, MAX_TASK_TEXT_CHARS, StaleChatOperation, type BackgroundTaskInfo, type IsolatedTaskResult,
  type AvailableCommand, type BridgeEvent, type InboundBatch, type QueuedTask, type Runtime,
} from "./types.js";
export type { PendingQuestion } from "./questions.js";
export type { PendingApproval, BackgroundTaskInfo, IsolatedTaskResult } from "./types.js";
export type { IsolatedTaskOptions } from "./isolated-runner.js";
export { MAX_TASK_QUEUE_SIZE, MAX_TASK_TEXT_CHARS, type AvailableCommand, type BridgeEvent, type InboundBatch, type QueuedTask } from "./types.js";

export class SessionManager {
  private controls = new ChatControl({
    hasRuntime: key => this.runtimes.has(key),
    isSwitching: () => !!this.switching,
    isStopping: () => this.stopping,
  });
  private readonly queues = this.controls.queues;
  private readonly generation = this.controls.generation.bind(this.controls);
  private readonly checkGeneration = this.controls.checkGeneration.bind(this.controls);
  private readonly guarded = this.controls.guarded.bind(this.controls);
  private readonly control = this.controls.control.bind(this.controls);
  private runtimes: SessionRuntimes;
  private events: BackendEvents;
  private readOnlyInFlight = 0;
  private interactions: InteractionCoordinator;
  private isolatedRunner: IsolatedRunner;
  private taskQueue: SessionTaskQueue;
  private lifecycle: SessionLifecycle;
  private listeners = new Map<(event: BridgeEvent) => void, () => void>();
  private watch: Watch;
  private asyncOutput: AsyncOutputBuffer;
  private stopping = false;
  private delivery: PromptDelivery;
  private get provider() { return this.subscriptionClient.providerControl?.active ?? "subscription"; }
  supportsProviders() { return !!this.subscriptionClient.providerControl; }
  private switching?: Promise<boolean>;
  private failedInputs = new FailedInputs();
  private failedInputTimer?: ReturnType<typeof setInterval>;
  private now: () => number;
  get client(): AgentBackend { return this.subscriptionClient.providerControl?.current ?? this.subscriptionClient; }
  activeProvider(): FrontendProvider { return this.provider; }
  providerPreferences(state: ChatState | undefined, provider = this.activeProvider()) {
    return this.runtimes.providerPreferences(state, provider);
  }
  recoveryTarget() { return this.subscriptionClient.providerControl?.recoveryTarget?.(); }
  backendKind(): AgentBackendKind { return this.backendCapabilities().kind; }
  backendCapabilities() { return capabilitiesFor(this.subscriptionClient.capabilities); }
  private readonly config: SessionManagerOptions;
  constructor(readonly subscriptionClient: AgentBackend, private store: StateStore, options: SessionManagerOptions) {
    // Headless callers may pass a structurally wider object than the production launcher.
    const config = this.config = sessionManagerOptions(options);
    this.now = config.now ?? Date.now;
    this.asyncOutput = new AsyncOutputBuffer({
      onOutput: (chatKey, sessionId, text) => {
        this.runtimes.resetIdle(chatKey);
        this.archive(chatKey, "assistant", "async", extractOutboundFiles(extractSkillProposalDirectives(text).text).text, sessionId);
        this.emit({ kind: "async-output", chatKey, text });
      },
      onTyping: chatKey => this.emit({ kind: "async-typing", chatKey }),
    }, config.asyncOutput);
    this.watch = new Watch({ cancelTimeoutMs: config.cancelTimeoutMs, quietNoticeMs: config.quietNoticeMs,
      onTimeout: id => this.resetAfterCancel(id, "cancel_timeout"),
      onQuiet: id => { const match = this.runtimes.findSession(id); if (match) this.emit({ kind: "notice", chatKey: match[0],
        code: "quietNotice" }); },
    });
    const env: SessionEnvironment = {
      config, store, controls: this.controls, now: () => this.now(), client: () => this.client,
      isStopping: () => this.stopping, isSwitching: () => !!this.switching, emit: event => this.emit(event),
    };
    const userInput = (key: string) => this.userInput(key);
    const runtimes = this.runtimes = new SessionRuntimes(env, subscriptionClient, this.watch, userInput,
      (key, r, turn, outcome) => this.completeTurn(key, r, turn, outcome));
    const interactions = this.interactions = new InteractionCoordinator(env, {
      runtimes, watch: this.watch, isolatedRun: (client, id) => this.isolatedRunner.getRun(client, id),
    });
    const queue = this.taskQueue = new SessionTaskQueue(env, {
      runtimes, userInput, ensure: (r, key, gen, at) => this.delivery.ensureInteractive(r, key, gen, at),
      startPrompt: (key, r, text, options) => this.delivery.startPrompt(key, r, text, options),
    });
    const events = this.events = new BackendEvents(env, {
      runtimes, interactions, queue, watch: this.watch, asyncOutput: this.asyncOutput,
      isolated: () => this.isolatedRunner, cancelRuntime: (key, r, source) => this.cancelRuntime(key, r, source),
    });
    this.isolatedRunner = new IsolatedRunner(env, {
      runtimes, subscriptionClient, retain: client => events.retain(client),
      clearEarlyMetadata: id => events.forget(id),
      invalidateApprovals: (key, status, respond, task) => interactions.invalidateApprovals(key, status, respond, task),
    }, MAX_TASK_TEXT_CHARS);
    this.lifecycle = new SessionLifecycle(env, {
      runtimes, events, interactions, queue, userInput, asyncOutput: this.asyncOutput,
      hasIsolatedRun: (client, id) => !!this.isolatedRunner.getRun(client, id),
      cancelRuntime: (key, r) => this.cancelRuntime(key, r),
      adjustReadOnlyInFlight: delta => { this.readOnlyInFlight += delta; },
    });
    this.delivery = new PromptDelivery(env, {
      runtimes, lifecycle: this.lifecycle, interactions, queue, watch: this.watch, asyncOutput: this.asyncOutput,
      failedInputs: this.failedInputs, userInput, archive: (...args) => this.archive(...args),
    });
    subscriptionClient.providerControl?.bind(store.activeProvider(), client => events.attachClient(client));
    if (store.activeProvider() !== this.provider) {
      store.setActiveProvider(this.provider); log("provider_fallback_key_missing");
    }
    events.attachClient(subscriptionClient);
    this.lifecycle.startIdleTimer();
    this.failedInputTimer = setInterval(() => this.failedInputs.prune(), 60_000);
    this.failedInputTimer.unref();
  }
  switchProvider(provider: FrontendProvider): Promise<boolean> {
    const control = this.subscriptionClient.providerControl;
    if (!control) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    if (this.stopping) return Promise.reject(new UiError(UiErrorCode.Stopping));
    if (this.switching) return Promise.reject(new UiError(UiErrorCode.ProviderSwitching));
    if (provider === this.provider) return Promise.resolve(false);
    if (provider !== "subscription" && !control.available) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    // Acquisition/configuration controls are also protected: never change clients across an await.
    if (this.queues.size || this.readOnlyInFlight > 0 || [...this.runtimes.all.values()].some(r => r.tracker.activeTurn))
      return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    const previous = this.provider, oldClient = this.client;
    const job = control.switchTo(provider, () => {
      if (this.stopping) throw new UiError(UiErrorCode.Stopping);
      this.store.setActiveProvider(provider);
      const closing: Promise<void>[] = [];
      for (const [chatKey, r] of this.runtimes.all) {
        this.clearQueue(chatKey, true);
        r.retryOffered = false; r.rateLimitRevision = undefined;
        this.invalidateApprovals(chatKey, { code: "closed" });
        this.invalidateQuestions(chatKey, { code: "closed" });
        this.asyncOutput.flush(chatKey); this.asyncOutput.resetSession(chatKey);
        const id = r.state.activeSessionId;
        if ((r.state.activeSessionProvider ?? "subscription") !== provider) {
          if (!r.handoffPending || r.handoffPending.reason === "session_rollover")
            r.handoffPending = { reason: "provider_switch", fromProvider: r.state.activeSessionProvider ?? previous, previousSessionId: id };
        } else r.handoffPending = undefined;
        if (r.session && id) closing.push(this.closeProviderSession(oldClient, id));
        detachSession(r); r.version++;
      }
      this.failedInputs.clear(); this.events.forget();
      return closing;
    }).then(() => {
      log("provider_switched");
      this.emit({ kind: "provider-switched", provider });
      return true;
    }, () => { throw new UiError(UiErrorCode.ProviderUnavailable); });
    this.switching = job;
    void job.finally(() => { if (this.switching === job) this.switching = undefined; }).catch(() => {});
    return job;
  }
  private closeProviderSession(client: AgentBackend, id: string): Promise<void> {
    return this.lifecycle.closeProviderSession(client, id);
  }
  private matchesInput(r: Runtime, input: FailedInput): boolean {
    return !this.stopping && !this.switching && !this.controls.isDeleting(input.chatKey) &&
      this.runtimes.get(input.chatKey) === r && this.runtimes.ownsSession(r) && this.backendKind() === input.backendKind &&
      this.provider === input.provider && r.state.activeSessionId === input.sessionId && r.state.activeSessionCwd === input.cwd;
  }
  isRetryCurrent(chatKey: string, failureId: string): boolean {
    const input = this.failedInputs.get(chatKey), r = this.runtimes.get(chatKey);
    return !!input && !!r && input.failureId === failureId && input.inputRevision === r.inputRevision && this.matchesInput(r, input);
  }
  async retryFailed(chatKey: string, failureId: string, options?: { model?: string }): Promise<"started" | "expired" | "busy" | "model_switched_only"> {
    const r = this.runtimes.get(chatKey), model = options?.model;
    if (!r || !this.isRetryCurrent(chatKey, failureId) ||
      (model !== undefined && !this.failedInputs.get(chatKey)?.modelCandidates.includes(model))) return "expired";
    const busy = () => !!(r.tracker.activeTurn || r.compactFlushPending ||
      (!r.queuePaused && (r.queueDrain || r.taskQueue.length)));
    if (busy()) return "busy";
    // Claim synchronously. No callback, including a stale sibling, can claim the next failure.
    const gen = this.generation(chatKey);
    // Keep the payload in the bounded store (not this async frame) until synchronous dispatch.
    // Revision mismatch revokes all public claims, and new input/expiry can still free it.
    const revision = this.advanceInput(chatKey, true);
    let switched = false;
    const assertLive = () => {
      this.checkGeneration(chatKey, gen);
      const input = this.failedInputs.get(chatKey);
      if (!input || input.failureId !== failureId || r.inputRevision !== revision || !this.matchesInput(r, input) || busy())
        throw new StaleChatOperation();
      return input;
    };
    try {
      return await this.control(chatKey, async () => {
        assertLive();
        await this.lifecycle.ensure(r, chatKey, gen, assertLive);
        const currentModel = assertLive().currentModel;
        if (!r.session) throw new StaleChatOperation();
        if (model !== undefined) {
          const current = r.session?.options.find(o => o.id === "model")?.currentValue;
          if (current === model || current !== currentModel) throw new StaleChatOperation();
          await this.lifecycle.applyConfig(chatKey, r, gen, "model", model, () => { switched = true; });
          if (!r.session || r.session.options.find(o => o.id === "model")?.currentValue !== model) throw new StaleChatOperation();
        }
        const input = assertLive();
        this.failedInputs.delete(chatKey);
        this.delivery.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill });
        return "started" as const;
      });
    } catch {
      if (this.failedInputs.get(chatKey)?.failureId === failureId) this.failedInputs.delete(chatKey);
      return switched ? "model_switched_only" : "expired";
    }
  }
  isRateLimitCurrent(chatKey: string, revision: number): boolean {
    const r = this.runtimes.get(chatKey);
    return !this.stopping && !this.switching && !!this.recoveryTarget() &&
      !!r && r.inputRevision === revision && r.rateLimitRevision === revision && !r.tracker.activeTurn;
  }
  canRetryLastFailed(chatKey: string): boolean {
    const input = this.failedInputs.get(chatKey);
    return !!input?.canProviderRetry && this.isRetryCurrent(chatKey, input.failureId) && this.isRateLimitCurrent(chatKey, input.inputRevision);
  }
  async retryLastFailed(chatKey: string): Promise<void> {
    const input = this.failedInputs.get(chatKey);
    const target = this.recoveryTarget();
    if (!target || !input || !this.canRetryLastFailed(chatKey)) throw new UiError(UiErrorCode.ProviderChanged);
    this.failedInputs.delete(chatKey); // Consume before switching can yield.
    await this.switchProvider(target);
    // No fresh user input may slip between the switch and replay registration.
    const revision = input.inputRevision;
    await this.guarded(chatKey, async gen => {
      const r = this.runtimes.acquire(chatKey);
      if (this.provider !== target || r.inputRevision !== revision || r.tracker.activeTurn)
        throw new UiError(UiErrorCode.ProviderChanged);
      await this.lifecycle.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.inputRevision !== revision) throw new UiError(UiErrorCode.ProviderChanged);
      this.delivery.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill,
        excludeHandoffUserText: input.archiveText });
    }, undefined);
  }
  onEvent(handler: (event: BridgeEvent) => void, onError: () => void = () => log("session_listener_error")): () => void {
    this.listeners.set(handler, onError);
    return () => this.listeners.delete(handler);
  }
  private emit(event: BridgeEvent): void {
    for (const [handler, report] of this.listeners) {
      const failed = () => { try { report(); } catch { /* Do not strand subsequent listeners. */ } };
      try {
        const result: unknown = handler(event);
        if (result instanceof Promise) void result.catch(failed);
      } catch { failed(); }
    }
  }
  private completeTurn(chatKey: string, r: Runtime, turn: ActiveTurn, outcome: TurnOutcome) {
    r.idleMs = 0;
    const origin = r.archiveOrigin;
    const hadToolCalls = turn.hadToolCalls || !!turn.activeToolsOverflow || turn.launchedAgents > 0 ||
      turn.completedTools + turn.failedTools + turn.cancelledTools + turn.activeTools.size > 0;
    const revision = r.inputRevision;
    const eligible = origin === "interactive" && r.interactiveInputRevision === revision && outcome !== "completed" &&
      !turn.cancelSource && !turn.loopAborted && turn.terminationReason !== "authentication_required" && !this.stopping &&
      !this.controls.isDeleting(chatKey);
    const fallback = eligible && turn.failureKind === "rate_limited" && !!this.recoveryTarget();
    const expiresAt = Date.now() + RETRY_TTL;
    const retryOffer = eligible && turn.steerCount === 0 ? this.failedInputs.fail(chatKey, revision, {
      failureId: turn.turnId, expiresAt, replayRisk: turn.replayRisk || !!turn.activeToolsOverflow,
      reason: turn.terminationReason === "upstream_aborted" ? "upstream_aborted" : turn.failureKind ?? "unknown",
    }, r.session?.options ?? [], fallback && !hadToolCalls) : undefined;
    if (!retryOffer) this.failedInputs.delete(chatKey);
    r.retryOffered = !!retryOffer;
    if (fallback) r.rateLimitRevision = revision;
    r.interactiveInputRevision = undefined;
    this.watch.finish(turn.sessionId);
    // TurnTracker detaches the turn before this callback. Clear the event
    // snapshot before listeners see the corresponding card-end events.
    turn.pendingApprovals.clear(); turn.pendingQuestions.clear(); turn.activeTools.clear();
    this.invalidateApprovals(chatKey, { code: "ended" });
    this.invalidateQuestions(chatKey, { code: "ended" });

    if (r.compactFlushPending?.turn === turn) r.compactFlushPending.outcome = outcome;
    if (r.archiveTurn) this.archive(chatKey, "assistant", outcome === "completed" ? "message" : "partial", extractOutboundFiles(extractSkillProposalDirectives(turnText(turn)).text).text, turn.sessionId, origin);
    this.emit({ kind: "turn-end", chatKey, turn, outcome, origin, retryOffer, rateLimitPending: fallback });
    if (fallback) this.emit({ kind: "rate-limit-detected", chatKey, hadToolCalls, revision, expiresAt, retryOffer });
    if (origin === "interactive") {
      try { recordSkillUsage(this.memoryOptions(), { skills: [...turn.usedSkills], explicitSkills: [...turn.explicitSkills],
        channel: this.config.channel ?? "telegram", hadFailure: outcome !== "completed" || turn.failedTools > 0 }); } catch { /* Best-effort observation. */ }
    }
    if (outcome === "completed") this.warnContext(chatKey, turn.sessionId);
    if (outcome !== "completed" || turn.loopAborted) this.pauseQueue(chatKey, r);
    else this.scheduleQueue(chatKey, r);
  }
  memoryOptions(): MemoryOptions { return this.runtimes.memoryOptions(); }
  private archive(chatKey: string, role: "user" | "assistant", kind: "message" | "async" | "partial", text: string, sessionId?: string, origin: HistoryOrigin = "interactive"): void {
    const state = this.runtimes.get(chatKey)?.state;
    appendHistory({ ...this.memoryOptions(), now: new Date(this.now()), historyArchiveEnabled: this.config.historyArchiveEnabled ?? true }, {
      role, kind, origin, text, chatKey, threadId: parseChatKey(chatKey).threadId,
      sessionId: sessionId ?? state?.activeSessionId, cwd: state?.activeSessionCwd,
    });
  }
  private warnContext(chatKey: string, sessionId: string): void {
    const r = this.runtimes.get(chatKey), warn = this.config.contextWarnPercent ?? 75;
    if (!warn || !r?.session?.contextUsage || r.session.contextUsage.estimated || r.state.activeSessionId !== sessionId) return;
    const { used, size } = r.session.contextUsage, percent = used / size * 100;
    const tier = warn < 90 && percent >= 90 ? 2 : percent >= warn ? 1 : 0;
    if (tier > r.session.contextWarnTier) {
      r.session.contextWarnTier = tier;
      this.emit({ kind: "context-warning", chatKey, sessionId, tier: tier as 1 | 2, usage: { used, size, percent } });
    }
  }
  // Invalidate synchronously, before queued controls, downloads or other awaits.
  userInput(chatKey: string): void { this.advanceInput(chatKey); }
  private advanceInput(chatKey: string, claiming = false): number {
    const revision = this.runtimes.nextRevision();
    const r = this.runtimes.get(chatKey);
    const invalidate = r?.retryOffered || r?.rateLimitRevision !== undefined;
    if (r) {
      r.retryOffered = false;
      r.interactiveInputRevision = r.rateLimitRevision = undefined;
      r.compactFlushPending = undefined; r.idleMs = 0; r.inputRevision = revision; r.input?.abort();
    }
    if (!claiming) this.failedInputs.delete(chatKey);
    if (invalidate) this.emit({ kind: "retry-invalidated", chatKey });
    return revision;
  }
  locale(chatKey: string): Locale { return this.runtimes.locale(chatKey); }
  setLocale(chatKey: string, locale: Locale): void { this.runtimes.setLocale(chatKey, locale); }
  footerEnabled(chatKey: string): boolean { return this.runtimes.footerEnabled(chatKey); }
  setFooterEnabled(chatKey: string, enabled: boolean): boolean { return this.runtimes.setFooterEnabled(chatKey, enabled); }
  // Admission hint only: never create a runtime or count background work as a turn.
  isChatIdleForTurn(chatKey: string): boolean {
    if (this.stopping || this.switching || this.controls.isDeleting(chatKey) || this.queues.has(chatKey)) return false;
    const r = this.runtimes.get(chatKey);
    return !r || (!r.tracker.activeTurn && !r.compactFlushPending && !r.queueDrain &&
      (r.queuePaused || !r.taskQueue.length) && !this.interactions.hasForegroundPending(chatKey));
  }
  snapshot(chatKey: string) { return this.runtimes.snapshot(chatKey); }
  async listSubscriptionModelOptions(chatKey: string, { model, signal }: { model?: string; signal?: AbortSignal } = {}) {
    if (this.stopping || signal?.aborted) return;
    const client = this.subscriptionClient;
    const local = this.runtimes.get(chatKey);
    const loaded = (r?: Runtime) => this.provider === "subscription" && r?.session?.options.length && this.runtimes.ownsSession(r);
    const main = loaded(local) ? local : undefined;
    const state = local?.state ?? this.store.get(chatKey);
    const current = (id: string) => main?.session?.options.find(o => o.id === id)?.currentValue;
    const saved = this.providerPreferences(state, "subscription");
    const inheritedModel = current("model") || saved.model;
    const inheritedEffort = current("thought_level") || saved.effort;
    const read = (options: AcpConfigOption[], selection?: ModelSelection) => {
      const entry = options.find(o => o.id === "model");
      if (!entry || client.resolveModelSelection && !selection) return;
      const models = selection ? entry.options.filter(m => selection.models.has(m.value)) : entry.options;
      const effort = options.find(o => o.id === "thought_level");
      return { models, efforts: effort?.options ?? [], currentModel: entry.currentValue, provider: selection?.provider,
        ...(selection && { modelIds: selection.models }),
        inheritedModel: inheritedModel || entry.currentValue, inheritedEffort: inheritedEffort || effort?.currentValue };
    };
    try {
      if (this.provider === "subscription") {
        const reuse = (r: Runtime) => {
          if (!loaded(r) || !r.state.activeSessionId) return;
          const selection = client.resolveModelSelection?.(r.state.activeSessionId, { inheritedModel, requestedModel: model });
          if (selection && !selection.sameProvider) return;
          const result = read(r.session!.options, selection);
          if (!result || model && (selection?.selectedModel ?? model) !== result.currentModel) return;
          return result;
        };
        const match = main && reuse(main);
        if (match) return match;
        for (const r of this.runtimes.all.values()) {
          if (r === main) continue;
          const other = reuse(r);
          if (other) return other;
        }
      }
      let inspected: ReturnType<typeof read>;
      const result = await this.isolatedRunner.probeModels({ chatKey, cwd: this.runtimes.cwd(this.config.defaultCwd), signal,
        cronModel: model, inspect: (options, selection) => { inspected = read(options, selection); } });
      if (result.status === "ok" && !signal?.aborted && !this.stopping) return inspected;
    } catch { /* Discovery is optional; exact IDs and reset still work offline. */ }
  }
  async getRateLimits(options?: { signal?: AbortSignal }) {
    const client = this.subscriptionClient;
    if (this.stopping || options?.signal?.aborted || this.backendCapabilities().usageQuery !== "rate_limits" || !client.getRateLimits)
      throw new UiError(UiErrorCode.UnsupportedOption);
    this.readOnlyInFlight++;
    try { return await client.getRateLimits(options); }
    finally { this.readOnlyInFlight--; }
  }
  async getSessionStats(chatKey: string, options?: { signal?: AbortSignal }): Promise<SessionUsageStats | undefined> {
    // Protect client ownership across awaits without occupying the control queue or resetting idle timers.
    this.readOnlyInFlight++;
    try {
      const gen = this.generation(chatKey);
      await this.queues.get(chatKey)?.catch(() => {});
      const r = this.runtimes.get(chatKey);
      if (this.stopping || this.switching || this.generation(chatKey) !== gen ||
        this.backendCapabilities().usageQuery !== "session_stats" || !r?.session || !r.state.activeSessionId) return undefined;
      const client = this.client;
      if (!client.getSessionStats) throw new UiError(UiErrorCode.UnsupportedOption);
      const sessionId = r.state.activeSessionId, epoch = r.sessionEpoch;
      const stale = () => this.generation(chatKey) !== gen || !r.session || r.sessionEpoch !== epoch || r.state.activeSessionId !== sessionId;
      try {
        const stats = await client.getSessionStats(sessionId, options);
        return stale() ? undefined : stats;
      } catch (error) {
        // Hibernation/deletion may close the queried process while this read-only RPC is pending.
        if (stale()) return undefined;
        throw error;
      }
    } finally { this.readOnlyInFlight--; }
  }
  ensureSession(chatKey: string): Promise<void> { return this.guarded(chatKey, gen => this.lifecycle.ensure(this.runtimes.acquire(chatKey), chatKey, gen), undefined); }
  prompt(chatKey: string, content: string | PromptContentBlock[], archiveText?: string, explicitSkill?: string): Promise<void> {
    return this.delivery.prompt(chatKey, content, archiveText, explicitSkill);
  }
  promptSkillDraft(chatKey: string, expectedSessionId: string, prompt: string, archiveText: string) {
    return this.delivery.promptSkillDraft(chatKey, expectedSessionId, prompt, archiveText);
  }
  promptMemory(chatKey: string, expectedSessionId: string, prompt: string) {
    return this.delivery.promptMemory(chatKey, expectedSessionId, prompt);
  }
  compact(chatKey: string, instructions?: string, options?: { skipFlush?: boolean; commandSuffix?: string }): Promise<CompactResult | undefined> {
    return this.delivery.compact(chatKey, instructions, options);
  }
  listNativeCommands(chatKey: string): Promise<AvailableCommand[]> { return this.delivery.listNativeCommands(chatKey); }
  nativeCommand(chatKey: string, text: string): Promise<boolean> { return this.delivery.nativeCommand(chatKey, text); }
  outboundBaseCwd(chatKey: string): string { return this.runtimes.outboundBaseCwd(chatKey); }
  prepareOutboundFile(chatKey: string, rawPath: string, caption?: string, baseCwd = this.outboundBaseCwd(chatKey)): OutboundFile {
    // Read-only: no session acquisition, control queue.
    return prepareOutboundFile(rawPath, { baseCwd,
      allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile, caption });
  }
  document(chatKey: string, data: Buffer, name: string, mimeType: string, caption?: string): Promise<void> {
    return this.submitBatch(chatKey, { images: [], documents: [{ data, name, mimeType }], text: caption });
  }
  submitBatch(chatKey: string, batch: InboundBatch): Promise<void> {
    if (!batch.images.length && !batch.documents.length) return batch.text ? this.prompt(chatKey, batch.text) : Promise.resolve();
    return this.delivery.submitBatch(chatKey, batch);
  }
  cancel(chatKey: string): Promise<boolean> {
    this.userInput(chatKey);
    const r = this.runtimes.get(chatKey);
    if (r?.tracker.activeTurn) r.tracker.activeTurn.cancelSource ??= "user";
    if (r) this.pauseQueue(chatKey, r);
    return this.control(chatKey, () => this.cancelRuntime(chatKey, this.runtimes.acquire(chatKey), "user"));
  }
  private resetAfterCancel(sessionId: string, reason: "cancel_timeout" | "cancel_failed"): void {
    if (this.backendCapabilities().cancelResetScope === "session") {
      this.events.backendDisconnected(this.client, reason, sessionId);
      void this.client.closeSession(sessionId).catch(() => {});
      return;
    }
    void this.client.forceReset(reason).catch(() => {});
  }
  private async cancelRuntime(chatKey: string, r: Runtime, source: CancelSource = "lifecycle"): Promise<boolean> {
    const turn = r.tracker.activeTurn;
    if (!turn) return false;
    r.tracker.cancel(source);
    this.watch.cancel(turn.sessionId); // Arm before attempting a potentially backpressured write.
    this.invalidateApprovals(chatKey, { code: "cancelled" });
    this.invalidateQuestions(chatKey, { code: "cancelled" });
    void this.client.cancel(turn.sessionId, source === "user").catch(() => this.resetAfterCancel(turn.sessionId, "cancel_failed"));
    await r.tracker.done;
    return true;
  }
  newSession(chatKey: string, path?: string, force = false): Promise<void> {
    return this.lifecycle.newSession(chatKey, path, force);
  }
  deleteChat(chatKey: string, force = false): Promise<void> {
    const turn = this.runtimes.get(chatKey)?.tracker.activeTurn;
    if (turn && !force) return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    if (turn) turn.cancelSource ??= "lifecycle";
    const finishDeletion = this.controls.beginDeletion(chatKey);
    const sideDones = this.isolatedRunner.abortChatSideRuns(chatKey);
    this.userInput(chatKey);
    return this.control(chatKey, async () => {
      await Promise.allSettled(sideDones);
      const r = this.runtimes.get(chatKey);
      if (r) {
        if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
        if (r.tracker.activeTurn) await this.cancelRuntime(chatKey, r);
        this.asyncOutput.resetSession(chatKey); // Discard, never flush to a deleted topic.
        const wasLoaded = !!r.session, activeSessionId = r.state.activeSessionId;
        detachSession(r);
        this.invalidateApprovals(chatKey, { code: "closed" });
        this.invalidateQuestions(chatKey, { code: "closed" });
        if (activeSessionId && wasLoaded) {
          try { await this.client.closeSession(activeSessionId, { timeoutMs: this.config.cancelTimeoutMs, resetOnTimeout: false }); } catch { /* idempotent */ }
        }
      } else this.asyncOutput.resetSession(chatKey);
      this.runtimes.delete(chatKey);
      this.emit({ kind: "chat-deleted", chatKey });
    }).finally(finishDeletion);
  }
  listQueue(chatKey: string): { items: QueuedTask[]; paused: boolean } { return this.taskQueue.list(chatKey); }
  enqueueTask(chatKey: string, text: string): Promise<{ position: number; item?: QueuedTask } | undefined> { return this.taskQueue.enqueue(chatKey, text); }
  removeQueuedTask(chatKey: string, idOrIndex: string | number): boolean { return this.taskQueue.remove(chatKey, idOrIndex); }
  clearQueue(chatKey: string, notify = false): void { this.taskQueue.clear(chatKey, notify); }
  resumeQueue(chatKey: string): void { this.userInput(chatKey); this.taskQueue.resume(chatKey); }
  private pauseQueue(chatKey: string, r: Runtime): void { this.taskQueue.pause(chatKey, r); }
  private scheduleQueue(chatKey: string, r: Runtime): void { this.taskQueue.schedule(chatKey, r); }
  resumeSession(chatKey: string, session: SessionInfo): Promise<void> { return this.lifecycle.resumeSession(chatKey, session); }
  listSessions(chatKey: string, all = false): Promise<SessionInfo[]> { return this.lifecycle.listSessions(chatKey, all); }
  resolveSession(chatKey: string, query: string, cached: SessionInfo[] = []): Promise<SessionInfo> { return this.lifecycle.resolveSession(chatKey, query, cached); }
  setConfig(chatKey: string, id: string, value: string): Promise<void> { return this.lifecycle.setConfig(chatKey, id, value); }
  canSetCwdBookmark(chatKey: string): boolean { return this.runtimes.canSetCwdBookmark(chatKey); }
  setCwdBookmark(chatKey: string, rawPath: string, expectedCanonicalPath: string, live: () => boolean = () => true) {
    return this.runtimes.setCwdBookmark(chatKey, rawPath, expectedCanonicalPath, live);
  }
  resetCwd(chatKey: string): Promise<void> { return this.lifecycle.resetCwd(chatKey); }
  setCwd(chatKey: string, path: string): Promise<void> { return this.lifecycle.setCwd(chatKey, path); }
  answerQuestion(chatKey: string, token: string, action: string, callbackId?: string): Promise<"submitted" | "updated" | "expired" | "invalid"> {
    return this.interactions.answerQuestion(chatKey, token, action, callbackId);
  }
  hasPendingTextQuestion(chatKey: string): boolean {
    return this.interactions.hasPendingTextQuestion(chatKey);
  }
  answerQuestionText(chatKey: string, text: string): Promise<boolean> {
    return this.interactions.answerQuestionText(chatKey, text);
  }
  private invalidateQuestions(chatKey: string, status: CardStatus, respond = true): void {
    this.interactions.invalidateQuestions(chatKey, status, respond);
  }
  approve(chatKey: string, token: string, index: number): Promise<boolean> {
    return this.interactions.approve(chatKey, token, index);
  }
  private invalidateApprovals(chatKey: string, status: CardStatus, respond = true, bgTaskId?: string): void {
    this.interactions.invalidateApprovals(chatKey, status, respond, bgTaskId);
  }
  runSideQuestion(chatKey: string, question: string): Promise<IsolatedTaskResult> {
    return this.isolatedRunner.runSideQuestion(chatKey, question);
  }
  startBackgroundTask(chatKey: string, task: string): BackgroundTaskInfo {
    return this.isolatedRunner.startBackgroundTask(chatKey, task);
  }
  listBackgroundTasks(chatKey: string): BackgroundTaskInfo[] {
    return this.isolatedRunner.listBackgroundTasks(chatKey);
  }
  cancelBackgroundTask(chatKey: string, id: string): number {
    return this.isolatedRunner.cancelBackgroundTask(chatKey, id);
  }
  runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> {
    return this.isolatedRunner.runIsolatedTask(options);
  }
  async dispose(): Promise<void> {
    this.stopping = true; this.asyncOutput.dispose(); this.watch.dispose();
    clearInterval(this.failedInputTimer);
    this.failedInputs.clear();
    for (const [chatKey, r] of this.runtimes.all) {
      if (r.tracker.activeTurn) r.tracker.activeTurn.cancelSource ??= "lifecycle";
      this.emit({ kind: "retry-invalidated", chatKey });
    }
    this.lifecycle.stopIdleTimer();
    for (const r of this.runtimes.all.values()) r.session?.commandsWaiters.forEach(done => done());
    await this.isolatedRunner.dispose();
    await this.switching?.catch(() => {});
    await Promise.allSettled([this.events.release(this.subscriptionClient), this.subscriptionClient.providerControl?.dispose()]);
  }
}
