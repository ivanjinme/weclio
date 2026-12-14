import { BackendEvents } from "./backend-events.js";
import { SessionRuntimes, sessionManagerOptions, type SessionEnvironment, type SessionManagerOptions } from "./runtime.js";
export { sessionManagerOptions, type SessionManagerOptions } from "./runtime.js";
export const MEMORY_FLUSH_PROMPT = "[Memory Flush] Before compaction, review this session for important settled facts, decisions or user preferences not yet saved to MEMORY.md. Save only these via memory_write (or give a brief proposal if approval is needed). If nothing needs saving, briefly say so. Do not start new tasks or repeat completed work.";
import { basename } from "node:path";
import { SLASH_COMMAND } from "../slash-command.js";
import { parseChatKey } from "../chat-key.js";
import {
  capabilitiesFor, BackendRpcError,
  type AgentBackendKind, type CompactResult, type AgentBackend, type AcpConfigOption, type ModelSelection,
  type PromptContentBlock, type PromptResult,
  type RpcId, type SessionInfo, type SessionUsageStats,
} from "../../backend/types.js";
import { CONSECUTIVE_DENY_LIMIT, isApprovalMode } from "../../policy/permission-policy.js";
import { Watch } from "./watch.js";
import { log } from "../../logger.js";
import { StateStore, type ChatState, type FrontendProvider } from "../state-store.js";
import { buildHandoff } from "./handoff.js";
import { FailedInputs, RETRY_TTL, type FailedInput } from "./failed-inputs.js";
import { turnText, type TurnOutcome, type ActiveTurn, type CancelSource } from "./turn-tracker.js";
import { reservedCommands, t, UiError, UiErrorCode, documentPrompt, type Locale, type CardStatus } from "../../i18n.js";
import { saveUpload, UPLOAD_FAILED } from "../uploads.js";
import { recordSkillUsage } from "../skills/usage.js";
import { extractSkillProposalDirectives } from "../skills/store.js";
import { prepareOutboundFile, extractOutboundFiles, type OutboundFile } from "../outbound-files.js";
import { applySessionInstructions, buildSessionInstructions } from "./instructions.js";
import { appendHistory, type HistoryOrigin } from "../memory/history.js";
import type { MemoryOptions } from "../memory/memory.js";
import { snapshotBotSkills, formatSkillDeltaNotice } from "../skills/skills.js";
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

function cleanMime(mime: string): string {
  return mime.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 100);
}

function promptArchive(content: string | PromptContentBlock[], options?: { archive?: boolean; archiveText?: string }) {
  const images = typeof content === "string" ? 0 : content.filter(b => b.type === "image").length;
  const originalText = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
  const caption = images && [t("en", "imagePrompt"), t("zh", "imagePrompt")].includes(originalText) ? "" : originalText;
  const archiveText = options?.archiveText ?? [images ? images === 1 ? "[image]" : `[${images} images]` : "", caption].filter(Boolean).join("\n");
  const command = SLASH_COMMAND.test(originalText.trimStart());
  const archive = options?.archive !== false && (options?.archiveText !== undefined || typeof content !== "string" || !command);
  return { originalText, archiveText, archive, command };
}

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
  private sessionInstructionsEnabled: boolean;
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
    this.sessionInstructionsEnabled = config.sessionInstructions ?? true;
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
      runtimes, userInput, ensure: (r, key, gen, at) => this.ensureInteractive(r, key, gen, at),
      startPrompt: (key, r, text, options) => this.startPrompt(key, r, text, options),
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
        await this.ensure(r, chatKey, gen, assertLive);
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
        this.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill });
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
      await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.inputRevision !== revision) throw new UiError(UiErrorCode.ProviderChanged);
      this.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill,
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
  private waitForCommands(r: Runtime, timeoutMs = 500): Promise<void> {
    const live = r.session;
    if (!live || live.commandsReady || this.stopping) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); live.commandsWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, timeoutMs).unref();
      live.commandsWaiters.add(done);
    });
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
  ensureSession(chatKey: string): Promise<void> { return this.guarded(chatKey, gen => this.ensure(this.runtimes.acquire(chatKey), chatKey, gen), undefined); }
  private ensure(r: Runtime, chatKey: string, gen: number, assertLive?: () => void): Promise<void> {
    return this.lifecycle.ensure(r, chatKey, gen, assertLive);
  }
  private rolloverBlocked(chatKey: string, r: Runtime): boolean {
    return !!(r.tracker.activeTurn || r.taskQueue.length || r.queueDrain || r.compactFlushPending ||
      r.session?.instructionsInFlight || this.failedInputs.get(chatKey) || this.interactions.hasForegroundPending(chatKey) ||
      this.asyncOutput.hasPending(chatKey) || (r.state.activeSessionId && this.client.hasBackgroundWork?.(r.state.activeSessionId, true)));
  }
  private interactiveInput(chatKey: string) {
    const at = this.now(), r = this.runtimes.get(chatKey);
    // userInput invalidates retry offers and pending flushes synchronously.
    const defer = (this.config.sessionAutoResetIdleMs ?? 0) > 0 && r && this.rolloverBlocked(chatKey, r);
    this.userInput(chatKey);
    return { at, defer };
  }
  private ensureInteractive(r: Runtime, chatKey: string, gen: number, at?: number): Promise<void> {
    const idle = this.config.sessionAutoResetIdleMs ?? 0;
    if (at === undefined || idle <= 0) return this.ensure(r, chatKey, gen);
    return this.lifecycle.ensure(r, chatKey, gen, undefined, () => !!r.state.lastInteractiveAt &&
      at - Date.parse(r.state.lastInteractiveAt) >= idle && !this.rolloverBlocked(chatKey, r));
  }
  private commitInteraction(chatKey: string, r: Runtime, at?: number, instructionsSent = false): void {
    // Late writes and delayed queue dispatch must not move the baseline backwards.
    if (at !== undefined && (!r.state.lastInteractiveAt || at > Date.parse(r.state.lastInteractiveAt)))
      r.state.lastInteractiveAt = new Date(at).toISOString();
    else if (!instructionsSent) return;
    try { this.runtimes.save(chatKey, r); } catch { log("state_invalid"); }
  }
  async prompt(chatKey: string, content: string | PromptContentBlock[], archiveText?: string, explicitSkill?: string): Promise<void> {
    const { at, defer } = this.interactiveInput(chatKey);
    // Queue only session acquisition + synchronous registration, never the prompt response.
    return this.guarded(chatKey, async gen => {
      const r = this.runtimes.acquire(chatKey);
      await this.ensureInteractive(r, chatKey, gen, defer ? undefined : at); this.checkGeneration(chatKey, gen);
      await this.dispatchPrompt(chatKey, r, content, { archiveText, explicitSkill, interactiveAt: at });
    }, undefined);
  }
  promptSkillDraft(chatKey: string, expectedSessionId: string, prompt: string, archiveText: string): Promise<"started" | "busy" | "expired"> {
    return this.promptInSession(chatKey, expectedSessionId, prompt, archiveText);
  }
  promptMemory(chatKey: string, expectedSessionId: string, prompt: string): Promise<"started" | "busy" | "expired"> {
    return this.promptInSession(chatKey, expectedSessionId, prompt);
  }
  private promptInSession(chatKey: string, expectedSessionId: string, prompt: string, archiveText?: string): Promise<"started" | "busy" | "expired"> {
    const current = this.runtimes.get(chatKey) ?? (this.store.get(chatKey) ? this.runtimes.acquire(chatKey) : undefined);
    if (!current || current.state.activeSessionId !== expectedSessionId || !this.runtimes.ownsSession(current)) return Promise.resolve("expired");
    this.runtimes.resetIdle(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtimes.get(chatKey);
      if (!r || r.state.activeSessionId !== expectedSessionId || !this.runtimes.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      this.userInput(chatKey);
      if (!r.session) await this.ensure(r, chatKey, gen);
      this.checkGeneration(chatKey, gen);
      if (!r.session || r.state.activeSessionId !== expectedSessionId || !this.runtimes.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      this.startPrompt(chatKey, r, prompt, { archiveText, origin: "memory_consolidation" });
      return "started";
    }, "expired");
  }
  private startPrompt(chatKey: string, r: Runtime, content: string | PromptContentBlock[], options?: { injectInstructions?: boolean; archive?: boolean; archiveText?: string; origin?: HistoryOrigin; explicitSkill?: string; excludeHandoffUserText?: string; interactiveAt?: number }): ActiveTurn {
    if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
    if (r.tracker.activeTurn && !this.backendCapabilities().steer) throw new UiError(UiErrorCode.TurnBusy);
    const { originalText, archiveText, archive, command } = promptArchive(content, options);
    // Keep the original, not the session instructions, handoff or skill delta.
    const replayable = !r.tracker.activeTurn && archive && (options?.origin ?? "interactive") === "interactive";
    const inputContent = replayable ? (typeof content === "string" ? content : content.map(block => ({ ...block }))) : undefined;
    const liveSession = r.session!;
    const mode = liveSession.options.find(o => o.id === "mode");
    if (mode && !isApprovalMode(mode.currentValue)) throw new UiError(UiErrorCode.InvalidApprovalMode);
    const handoff = !liveSession.instructionsInFlight && options?.injectInstructions !== false ? r.handoffPending : undefined;
    const handoffText = handoff ? buildHandoff({
      ...this.memoryOptions(), historyArchiveEnabled: this.config.historyArchiveEnabled,
      now: handoff.reason === "session_rollover" ? new Date(options?.interactiveAt ?? this.now()) : undefined,
    }, { chatKey, ...handoff, toProvider: this.provider, excludeUserText: options?.excludeHandoffUserText }) : undefined;
    if (handoffText) content = applySessionInstructions(content, handoffText);
    const inject = this.sessionInstructionsEnabled && options?.injectInstructions !== false && r.state.sessionInstructionsPending === true && !liveSession.instructionsInFlight &&
      !(typeof content === "string" && /^\/compact(?:\s|$)/i.test(content));
    // Suppress duplicate deltas while an earlier pipe write is still pending. Only
    // a contiguous chain of acknowledged writes may advance the committed baseline.
    const previousSkills = liveSession.skillSnapshotPending ?? liveSession.skillSnapshot, epoch = r.sessionEpoch;
    const checkSkills = this.sessionInstructionsEnabled && options?.injectInstructions !== false &&
      !command;
    const currentSkills = inject || checkSkills ? snapshotBotSkills(this.memoryOptions()) : undefined;
    const delta = !inject && currentSkills && previousSkills ? formatSkillDeltaNotice(previousSkills, currentSkills) : undefined;
    const nextSkills = inject || !previousSkills || delta ? currentSkills : undefined;
    if (inject) {
      const { text, customSkipped, sharedUserSkipped, sharedUserTruncated, memorySkipped, memoryTruncated, topicMemorySkipped } = buildSessionInstructions({
        ...this.memoryOptions(),
        indexLocalSkills: this.backendCapabilities().indexLocalSkills ?? false,
        sessionCwd: r.state.activeSessionCwd ?? r.state.defaultCwd,
        firstUserText: originalText,
        ...(this.config.channel ? { channel: this.config.channel } : {}),
        ...(this.config.channelInstructions ? { channelInstructions: this.config.channelInstructions } : {}),
      });
      if (customSkipped) log("bot_instructions_skipped");
      if (sharedUserSkipped) log("shared_user_skipped");
      if (sharedUserTruncated) log("shared_user_truncated");
      if (memorySkipped) log("memory_skipped");
      if (memoryTruncated) log("memory_truncated");
      if (topicMemorySkipped) log("topic_memory_skipped");
      content = applySessionInstructions(content, text);
    } else if (delta) content = applySessionInstructions(content, delta);
    this.asyncOutput.flush(chatKey);
    const origin = options?.origin ?? "interactive";
    // Steering input has its own source, but cannot relabel the aggregate assistant reply.
    // Set before prompt/registration callbacks; resets, failures and cancellation keep it too.
    if (!r.tracker.activeTurn) { r.archiveOrigin = origin; r.archiveTurn = !(options?.archive === false && (originalText === MEMORY_FLUSH_PROMPT || /^\/compact(?:\s|$)/.test(originalText))); }
    const sessionId = r.state.activeSessionId!;
    const clearPendingSkills = () => { if (nextSkills && liveSession.skillSnapshotPending === nextSkills) liveSession.skillSnapshotPending = undefined; };
    if (nextSkills) liveSession.skillSnapshotPending = nextSkills;
    // Reserve before prompt(): injected clients may acknowledge synchronously.
    // A steer/command without this token cannot consume or release the first write.
    const instructionToken = inject || handoff ? Symbol() : undefined;
    if (instructionToken) liveSession.instructionsInFlight = instructionToken;
    const releaseInstructions = () => {
      if (instructionToken && liveSession.instructionsInFlight === instructionToken) liveSession.instructionsInFlight = undefined;
    };
    let request: ReturnType<AgentBackend["prompt"]>;
    let started: ActiveTurn | undefined;
    try {
      r.input = new AbortController();
      request = this.client.prompt(sessionId, content, { superseded: r.input.signal, onPermissionAbort: () => {
        // Multiple ACP prompts may share a turn and settle in any order.
        if (started && r.tracker.activeTurn === started && r.sessionEpoch === epoch) this.permissionAbort(chatKey, r, sessionId);
      }, onSent: () => {
        // Resuming the same session id still requires a fresh epoch. Deleted chats
        // must never be resurrected by a late write, including after setLocale().
        const live = this.runtimes.get(chatKey) === r && r.session && r.sessionEpoch === epoch && r.state.activeSessionId === sessionId;
        const instructionsSent = !!instructionToken && liveSession.instructionsInFlight === instructionToken;
        if (live && instructionsSent) {
          releaseInstructions();
          if (inject) delete r.state.sessionInstructionsPending;
          if (handoff && r.handoffPending === handoff) r.handoffPending = undefined;
        }
        if (live) this.commitInteraction(chatKey, r, options?.interactiveAt, instructionsSent);
        if (nextSkills && live && liveSession.skillSnapshot === previousSkills) liveSession.skillSnapshot = nextSkills;
        clearPendingSkills();
      } });
    } catch (error) { releaseInstructions(); clearPendingSkills(); throw error; }
    if (inputContent !== undefined && !this.stopping) {
      r.interactiveInputRevision = r.inputRevision;
      this.failedInputs.capture({ chatKey, inputRevision: r.inputRevision, sessionId, cwd: r.state.activeSessionCwd!,
        backendKind: this.backendKind(), provider: this.provider, content: inputContent, archiveText, explicitSkill: options?.explicitSkill });
    }
    if (archive) this.archive(chatKey, "user", "message", archiveText, undefined, origin);
    started = this.trackPrompt(r, request, options?.explicitSkill, () => { releaseInstructions(); clearPendingSkills(); });
    return started;
  }
  private trackPrompt(r: Runtime, request: { rpcId: RpcId; promise: Promise<PromptResult> },
    explicitSkill?: string, onFailure?: () => void): ActiveTurn {
    const { rpcId, promise } = request;
    const turn = r.tracker.register(r.state.activeSessionId!, rpcId);
    if (explicitSkill) r.tracker.recordSkills([explicitSkill], true);
    this.watch.activity(r.state.activeSessionId!, this.runtimes.busy(r));
    void promise.then(result => {
      if (r.tracker.activeTurn !== turn) return;
      // Do not let a late response from a reset/closed turn repopulate usage.
      if (result.usage !== undefined && r.session) r.session.lastTurnUsage = result.usage;
      if (result.interrupted) turn.cancelSource ??= "lifecycle";
      r.tracker.settle(rpcId, false, result.stopReason === "cancelled");
    }, error => {
      onFailure?.();
      if (r.tracker.activeTurn !== turn) return;
      if (error instanceof BackendRpcError) {
        turn.failureKind = error.kind;
        if (error.interrupted) turn.cancelSource ??= "lifecycle";
      }
      if ((error instanceof BackendRpcError && error.authenticationRequired) || (error instanceof Error && error.message === "authentication_required"))
        turn.terminationReason = "authentication_required";
      r.tracker.settle(rpcId, true);
    });
    return turn;
  }

  private permissionAbort(chatKey: string, r: Runtime, sessionId: string) {
    if (r.tracker.activeTurn?.canceling) return;
    this.pauseQueue(chatKey, r);
    r.tracker.cancel("permission");
    this.invalidateApprovals(chatKey, { code: "cancelled" });
    this.watch.cancel(sessionId);
    this.emit({ kind: "notice", chatKey, code: "permissionCircuitBreak", values: { count: CONSECUTIVE_DENY_LIMIT } });
  }

  private async dispatchPrompt(chatKey: string, r: Runtime, content: string | PromptContentBlock[],
    options?: { injectInstructions?: boolean; archive?: boolean; archiveText?: string; explicitSkill?: string; interactiveAt?: number }): Promise<void> {
    const previous = r.tracker.activeTurn;
    if (previous && !this.backendCapabilities().steer) throw new UiError(UiErrorCode.TurnBusy);
    if (previous && options?.archive !== false) r.interactiveInputRevision = r.inputRevision;
    if (!previous || !this.client.steer) { this.startPrompt(chatKey, r, content, options); return; }
    if (previous.canceling) throw new UiError(UiErrorCode.Canceling);
    const gen = this.generation(chatKey), epoch = r.sessionEpoch;
    const sessionId = r.state.activeSessionId!;
    let started: ActiveTurn | undefined;
    const result = await this.client.steer(sessionId, content, { onPermissionAbort: () => {
      if (started && r.tracker.activeTurn === started && r.sessionEpoch === epoch) this.permissionAbort(chatKey, r, sessionId);
    } });
    this.checkGeneration(chatKey, gen);
    if (result.status === "not_delivered") throw new UiError(UiErrorCode.SteerNotDelivered);
    if (result.status === "possibly_delivered") throw new UiError(UiErrorCode.SteerUncertain);
    if (r.session && r.sessionEpoch === epoch) this.commitInteraction(chatKey, r, options?.interactiveAt);
    const { archive, archiveText } = promptArchive(content, options);
    if (archive) this.archive(chatKey, "user", "message", archiveText);
    if (result.disposition === "started") {
      if (!r.session || r.sessionEpoch !== epoch) throw new UiError(UiErrorCode.SteerUncertain);
      if (result.rpcId === undefined || !result.promise) throw new UiError(UiErrorCode.SteerUncertain);
      started = this.trackPrompt(r, { rpcId: result.rpcId, promise: result.promise }, options?.explicitSkill);
    } else if (r.tracker.activeTurn === previous) {
      previous.steerCount++;
      if (options?.explicitSkill) r.tracker.recordSkills([options.explicitSkill], true);
      this.watch.activity(previous.sessionId, this.runtimes.busy(r));
      this.emit({ kind: "turn-update", chatKey, turn: previous });
    }
  }
  async compact(chatKey: string, instructions?: string, options?: { skipFlush?: boolean; commandSuffix?: string }): Promise<CompactResult | undefined> {
    const current = this.runtimes.get(chatKey);
    if (current?.tracker.activeTurn || current?.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
    this.userInput(chatKey);
    const admitted = await this.guarded(chatKey, async gen => {
      const r = this.runtimes.acquire(chatKey);
      await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn || r.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
      const compact = async () => {
        if (this.client.compact) {
          try { const result = await this.client.compact(r.state.activeSessionId!, instructions); this.scheduleQueue(chatKey, r); return result; }
          catch (error) { this.pauseQueue(chatKey, r); throw error; }
        }
        this.startPrompt(chatKey, r, "/compact" + (options?.commandSuffix ?? (instructions ? " " + instructions : "")), { injectInstructions: false, archive: false });
        return undefined;
      };
      if (options?.skipFlush || r.state.sessionInstructionsPending || !this.sessionInstructionsEnabled)
        return { result: await compact() };
      const pending: NonNullable<Runtime["compactFlushPending"]> = { epoch: r.sessionEpoch, gen };
      r.compactFlushPending = pending;
      this.emit({ kind: "notice", chatKey, code: "compactFlushing" });
      if (r.compactFlushPending !== pending || this.generation(chatKey) !== gen || !r.session) return { result: undefined };
      try {
        pending.turn = this.startPrompt(chatKey, r, MEMORY_FLUSH_PROMPT, { injectInstructions: false, archive: false, origin: "memory_consolidation" });
      } catch (error) { r.compactFlushPending = undefined; throw error; }
      // Return the lifecycle wrapped, not awaited: /cancel must be able to acquire control.
      const finish = r.tracker.done.then(() => this.guarded(chatKey, async () => {
        if (r.compactFlushPending !== pending || r.sessionEpoch !== pending.epoch || this.generation(chatKey) !== gen || !r.session) return undefined;
        r.compactFlushPending = undefined;
        if (pending.outcome !== "completed" || pending.turn?.loopAborted || r.tracker.activeTurn) {
          this.emit({ kind: "notice", chatKey, code: "compactAborted" }); return undefined;
        }
        return compact();
      }, undefined));
      return { finish };
    }, undefined);
    return admitted && ("finish" in admitted ? admitted.finish : admitted.result);
  }
  async listNativeCommands(chatKey: string): Promise<AvailableCommand[]> {
    // Read-only, including during a turn: leave the active turn untouched.
    const r = this.runtimes.acquire(chatKey);
    if (!r.session) await this.ensureSession(chatKey);
    if (!r.session?.commandsReady) await this.waitForCommands(r);
    return [...r.session?.availableCommands.values() ?? []].map(command => ({ ...command }));
  }
  nativeCommand(chatKey: string, text: string): Promise<boolean> {
    const name = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/.exec(text)?.[1];
    if (!name || (name.toLowerCase() !== "compact" && reservedCommands.has(name.toLowerCase()))) return Promise.resolve(false);
    if (name.toLowerCase() === "compact") {
      const suffix = text.slice(name.length + 1), arg = suffix.trim(), flag = /^--(?:skip-flush|no-flush)(?:\s|$)/.exec(arg);
      const instructions = flag ? arg.slice(flag[0].length).trim() : arg;
      return this.compact(chatKey, instructions || undefined, { skipFlush: !!flag, commandSuffix: flag ? undefined : suffix }).then(() => true);
    }
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtimes.acquire(chatKey); await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      const lowered = name.toLowerCase();
      if (lowered !== "compact" && !r.session?.commandsReady) await this.waitForCommands(r);
      this.checkGeneration(chatKey, gen);
      const canonical = r.session?.availableCommands.get(lowered)?.name ?? (lowered === "compact" ? "compact" : undefined);
      if (!canonical) return false;
      await this.dispatchPrompt(chatKey, r, "/" + canonical + text.slice(name.length + 1), { injectInstructions: false, archive: false }); return true;
    }, false);
  }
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
    const { at, defer } = this.interactiveInput(chatKey);
    return this.guarded(chatKey, async gen => {
      if ([...batch.images, ...batch.documents].some(file => file.data.byteLength > 10 * 1024 * 1024) ||
        batch.images.reduce((bytes, image) => bytes + image.data.byteLength, 0) > 10 * 1024 * 1024)
        throw new UiError(UPLOAD_FAILED);
      const r = this.runtimes.acquire(chatKey); await this.ensureInteractive(r, chatKey, gen, defer ? undefined : at); this.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
      const locale = this.locale(chatKey), singleDoc = batch.documents.length === 1 && !batch.images.length;
      const parts = batch.text && !singleDoc ? [batch.text] : [];
      for (const doc of batch.documents) {
        const path = saveUpload(this.runtimes.cwd(r.state.activeSessionCwd!), doc.name, doc.data, this.config.uploadDirName);
        const mime = cleanMime(doc.mimeType);
        parts.push(documentPrompt(locale, path, mime, doc.data.byteLength, singleDoc ? batch.text : undefined));
      }
      const finalText = parts.join("\n\n");
      const content: string | PromptContentBlock[] = batch.images.length ? [
        ...batch.images.map(image => ({ type: "image" as const, data: image.data.toString("base64"), mimeType: image.mimeType })),
        { type: "text", text: finalText || (batch.images.length === 1 ? t(locale, "imagePrompt") : t(locale, "imagesPrompt", { count: batch.images.length })) },
      ] : finalText;
      const single = batch.images.length + batch.documents.length === 1;
      await this.dispatchPrompt(chatKey, r, content, { interactiveAt: at, archiveText: [single ? undefined : batch.text,
        batch.images.length ? batch.images.length === 1 ? "[image]" : `[${batch.images.length} images]` : "",
        ...batch.documents.map(doc => `[file: ${basename(doc.name.replace(/\\/g, "/"))}]`), single ? batch.text : undefined,
      ].filter(Boolean).join("\n") });
    }, undefined);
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
