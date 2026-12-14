import { ToolLoopGuard, toolLoopHint } from "./tool-loop-guard.js";
export const MEMORY_FLUSH_PROMPT = "[Memory Flush] Before compaction, review this session for important settled facts, decisions or user preferences not yet saved to MEMORY.md. Save only these via memory_write (or give a brief proposal if approval is needed). If nothing needs saving, briefly say so. Do not start new tasks or repeat completed work.";
import { basename } from "node:path";
import { SLASH_COMMAND } from "../slash-command.js";
import { parentChatKey, parseChatKey } from "../chat-key.js";
import {
  capabilitiesFor, BackendRpcError,
  type AgentBackendKind, type CompactResult, type AgentBackend, type AcpConfigOption, type ModelSelection,
  type PromptContentBlock, type PromptResult,
  type RpcId, type SessionInfo, type SessionUpdate, type SessionUsageStats,
} from "../../backend/types.js";
import { CONSECUTIVE_DENY_LIMIT, isApprovalMode, migrateApprovalMode } from "../../policy/permission-policy.js";
import { Watch } from "./watch.js";
import { validateBookmarkCwd, validateCwd } from "../../workspace-paths.js";
import { brainMcpOptions } from "../../backend/brain-mcp.js";
import type { CoreRuntimeConfig, ProviderSettings } from "../../config.js";
import { redact, log } from "../../logger.js";
import { inheritPreferences, providerPreferences, sessionBackend, StateStore, type ChatState, type FrontendProvider } from "../state-store.js";
import { buildHandoff } from "./handoff.js";
import { FailedInputs, RETRY_TTL, type FailedInput } from "./failed-inputs.js";
import { TurnTracker, turnText, type ActiveTurn, type CancelSource } from "./turn-tracker.js";
import { reservedCommands, t, UiError, UiErrorCode, documentPrompt, resolveLocale, type Locale, type CardStatus } from "../../i18n.js";
import { saveUpload, UPLOAD_FAILED, type UploadDirName } from "../uploads.js";
import { extractSkillNamesFromToolUpdate, recordSkillUsage } from "../skills/usage.js";
import { extractSkillProposalDirectives } from "../skills/store.js";
import { prepareOutboundFile, extractOutboundFiles, type OutboundFile } from "../outbound-files.js";
import { applySessionInstructions, buildSessionInstructions, type ChannelInstructions } from "./instructions.js";
import { appendHistory, type HistoryOrigin } from "../memory/history.js";
import type { MemoryOptions } from "../memory/memory.js";
import { snapshotBotSkills, formatSkillDeltaNotice } from "../skills/skills.js";
import { AsyncOutputBuffer, type AsyncOutputOptions } from "./async-output.js";
import { InteractionCoordinator } from "./interactions.js";
import { IsolatedRunner, type IsolatedRun, type IsolatedTaskOptions } from "./isolated-runner.js";
import { ChatControl } from "./chat-control.js";
import { SessionLifecycle } from "./lifecycle.js";
import { SessionTaskQueue } from "./task-queue.js";
import {
  detachSession, MAX_TASK_TEXT_CHARS, StaleChatOperation, type LiveSession, type BackgroundTaskInfo, type IsolatedTaskResult,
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

export type SessionManagerOptions = ProviderSettings & Pick<CoreRuntimeConfig,
  "knowledgeRoot" | "knowledgeSkills" | "knowledgeInbox" | "defaultCwd" | "allowedCwdRoots" | "stateFile" | "cancelTimeoutMs" | "quietNoticeMs">
  & Partial<Pick<CoreRuntimeConfig,
    "wandaHome" | "sharedContextEnabled" | "rosterEnabled" | "locale" | "replyFooterEnabled" | "historyArchiveEnabled" |
    "contextWarnPercent" | "mcpEnabled" |
    "toolLoopGuardEnabled" | "bgTimeoutSeconds" | "claudeApprovalMode" | "codexApprovalMode" | "piApprovalMode" |
    "sessionIdleTimeoutMs" | "sessionAutoResetIdleMs" | "sessionRolloverHandoff">>
  & { asyncOutput?: AsyncOutputOptions; sessionInstructions?: boolean; idleTickMs?: number; now?: () => number;
    channel?: string; channelInstructions?: ChannelInstructions; uploadDirName?: UploadDirName };

export function sessionManagerOptions(config: SessionManagerOptions): SessionManagerOptions {
  const { cancelTimeoutMs, quietNoticeMs, locale, replyFooterEnabled, contextWarnPercent, toolLoopGuardEnabled,
    bgTimeoutSeconds, claudeApprovalMode, codexApprovalMode, piApprovalMode, sessionIdleTimeoutMs, sessionAutoResetIdleMs,
    sessionRolloverHandoff, asyncOutput, sessionInstructions, idleTickMs, now, channel, channelInstructions, uploadDirName } = config;
  return { ...brainMcpOptions(config), cancelTimeoutMs, quietNoticeMs, locale, replyFooterEnabled, contextWarnPercent,
    toolLoopGuardEnabled, bgTimeoutSeconds, claudeApprovalMode, codexApprovalMode, piApprovalMode, sessionIdleTimeoutMs,
    sessionAutoResetIdleMs, sessionRolloverHandoff, asyncOutput, sessionInstructions, idleTickMs, now, channel, channelInstructions, uploadDirName };
}

export class SessionManager {
  private controls = new ChatControl({
    hasRuntime: key => this.runtimes.has(key),
    isSwitching: () => !!this.switching,
    isStopping: () => this.stopping,
  });
  private readonly queues = this.controls.queues;
  private readonly chatGenerations = this.controls.generations;
  private readonly generation = this.controls.generation.bind(this.controls);
  private readonly checkGeneration = this.controls.checkGeneration.bind(this.controls);
  private readonly guarded = this.controls.guarded.bind(this.controls);
  private readonly control = this.controls.control.bind(this.controls);
  private isFrontendClient(client: AgentBackend): boolean { return client === this.client; }
  private isolatedRun(client: AgentBackend, id: string): IsolatedRun | undefined { return this.isolatedRunner.getRun(client, id); }
  private runtimes = new Map<string, Runtime>();
  private readOnlyInFlight = 0;
  private interactions: InteractionCoordinator;
  private isolatedRunner: IsolatedRunner;
  private taskQueue: SessionTaskQueue;
  private lifecycle: SessionLifecycle;
  private openingSessions = 0;
  private earlyMetadata = new Map<string, Map<string, SessionUpdate>>();
  private listeners = new Map<(event: BridgeEvent) => void, () => void>();
  private clients = new WeakMap<AgentBackend, { retain(): void; release(): Promise<void> }>();
  private watch: Watch;
  private asyncOutput: AsyncOutputBuffer;
  private stopping = false;
  private sessionInstructionsEnabled: boolean;
  private get provider() { return this.subscriptionClient.providerControl?.active ?? "subscription"; }
  supportsProviders() { return !!this.subscriptionClient.providerControl; }
  private switching?: Promise<boolean>;
  private failedInputs = new FailedInputs();
  private failedInputTimer?: ReturnType<typeof setInterval>;
  private idleTimer?: ReturnType<typeof setInterval>;
  private lastIdleTick: number;
  private now: () => number;
  private nextInputRevision = 0;
  get client(): AgentBackend { return this.subscriptionClient.providerControl?.current ?? this.subscriptionClient; }
  activeProvider(): FrontendProvider { return this.provider; }
  providerPreferences(state: ChatState | undefined, provider = this.activeProvider()) {
    return providerPreferences(state, provider, this.subscriptionClient.providerControl?.defaults?.(provider));
  }
  recoveryTarget() { return this.subscriptionClient.providerControl?.recoveryTarget?.(); }
  backendKind(): AgentBackendKind { return this.backendCapabilities().kind; }
  backendCapabilities() { return capabilitiesFor(this.subscriptionClient.capabilities); }
  private readonly config: SessionManagerOptions;
  constructor(readonly subscriptionClient: AgentBackend, private store: StateStore, options: SessionManagerOptions) {
    // Headless callers may pass a structurally wider object than the production launcher.
    const config = this.config = sessionManagerOptions(options);
    this.now = config.now ?? Date.now;
    this.lastIdleTick = this.now();
    subscriptionClient.providerControl?.bind(store.activeProvider(), client => this.attachClient(client));
    if (store.activeProvider() !== this.provider) {
      store.setActiveProvider(this.provider); log("provider_fallback_key_missing");
    }
    this.sessionInstructionsEnabled = config.sessionInstructions ?? true;
    this.asyncOutput = new AsyncOutputBuffer({
      onOutput: (chatKey, sessionId, text) => {
        this.resetIdle(chatKey);
        this.archive(chatKey, "assistant", "async", extractOutboundFiles(extractSkillProposalDirectives(text).text).text, sessionId);
        this.emit({ kind: "async-output", chatKey, text });
      },
      onTyping: chatKey => this.emit({ kind: "async-typing", chatKey }),
    }, config.asyncOutput);
    this.watch = new Watch({ cancelTimeoutMs: config.cancelTimeoutMs, quietNoticeMs: config.quietNoticeMs,
      onTimeout: id => this.resetAfterCancel(id, "cancel_timeout"),
      onQuiet: id => { const match = this.findSession(id); if (match) this.emit({ kind: "notice", chatKey: match[0],
        code: "quietNotice" }); },
    });
    const shared = {
      client: () => this.client, provider: () => this.provider, config: this.config,
      runtimes: this.runtimes, runtime: (key: string) => this.runtime(key),
      isStopping: () => this.stopping, isSwitching: () => !!this.switching,
      isFrontendClient: (client: AgentBackend) => this.isFrontendClient(client),
      resetIdle: (key: string) => this.resetIdle(key), userInput: (key: string) => this.userInput(key),
      controls: this.controls,
      cwd: (path: string) => this.cwd(path), memoryOptions: () => this.memoryOptions(),
      emit: (event: BridgeEvent) => this.emit(event),
    };
    this.interactions = new InteractionCoordinator({
      ...shared,
      findSession: sessionId => this.findSession(sessionId),
      isolatedRun: (client, sessionId) => this.isolatedRun(client, sessionId),
      busy: r => this.busy(r),
      watch: this.watch,
    });
    this.isolatedRunner = new IsolatedRunner({
      ...shared,
      subscriptionClient,
      preferences: key => { const r = this.runtimes.get(key); return { state: r?.state ?? this.store.get(key), options: r?.session?.options ?? [] }; },
      retain: client => {
        const owner = this.clients.get(client)!;
        owner.retain();
        return owner.release;
      },
      ownsSession: r => this.ownsSession(r),
      hasForegroundSession: sessionId => !!this.findSession(sessionId),
      outboundBaseCwd: chatKey => this.outboundBaseCwd(chatKey),
      clearEarlyMetadata: sessionId => { this.earlyMetadata.delete(sessionId); },
      invalidateApprovals: (chatKey, status, respond, bgTaskId) => this.interactions.invalidateApprovals(chatKey, status, respond, bgTaskId),
    }, MAX_TASK_TEXT_CHARS);
    this.taskQueue = new SessionTaskQueue({
      ...shared,
      now: this.now,
      ensure: (r, chatKey, gen, at) => this.ensureInteractive(r, chatKey, gen, at),
      startPrompt: (chatKey, r, text, options) => { this.startPrompt(chatKey, r, text, options); },
    });
    this.lifecycle = new SessionLifecycle({
      ...shared,
      earlyMetadata: this.earlyMetadata,
      sessionInstructionsEnabled: this.sessionInstructionsEnabled,
      store: this.store,
      backendCapabilities: () => this.backendCapabilities(),
      providerPreferences: state => this.providerPreferences(state),
      hasIsolatedRun: (client, sessionId) => !!this.isolatedRun(client, sessionId),
      save: (chatKey, r) => this.save(chatKey, r),
      metadata: (r, update) => this.metadata(r, update),
      clearQueue: (chatKey, notify) => this.clearQueue(chatKey, notify),
      asyncOutput: this.asyncOutput,
      invalidateApprovals: (chatKey, status) => this.invalidateApprovals(chatKey, status),
      invalidateQuestions: (chatKey, status) => this.invalidateQuestions(chatKey, status),
      cancelRuntime: (chatKey, r) => this.cancelRuntime(chatKey, r),
      adjustOpeningSessions: delta => (this.openingSessions += delta),
      adjustReadOnlyInFlight: delta => { this.readOnlyInFlight += delta; },
    });
    this.attachClient(subscriptionClient);
    if ((config.sessionIdleTimeoutMs ?? 0) > 0) {
      this.idleTimer = setInterval(() => this.idleTick(), config.idleTickMs ?? 30_000);
      this.idleTimer.unref();
    }
    this.failedInputTimer = setInterval(() => this.failedInputs.prune(), 60_000);
    this.failedInputTimer.unref();
  }
  private resetIdle(chatKey: string): void {
    const r = this.runtimes.get(chatKey);
    if (r) r.idleMs = 0;
  }
  private ownsSession(r: Pick<Runtime, "state">): boolean {
    return sessionBackend(r.state) === this.backendKind() &&
      (r.state.activeSessionProvider ?? "subscription") === this.provider;
  }
  private canHibernate(chatKey: string, r: Runtime): boolean {
    return !this.stopping && !this.switching && !!r.session && !!r.state.activeSessionId && this.ownsSession(r) &&
      !this.client.hasBackgroundWork?.(r.state.activeSessionId, true) &&
      !r.queueDrain && !(r.taskQueue.length && !r.queuePaused) && !r.tracker.activeTurn && !r.compactFlushPending && !r.session?.instructionsInFlight && !this.asyncOutput.hasPending(chatKey) &&
      !this.interactions.hasForegroundPending(chatKey);
  }
  private idleTick(): void {
    const now = this.now(), delta = now - this.lastIdleTick;
    this.lastIdleTick = now;
    const timeout = this.config.sessionIdleTimeoutMs ?? 0;
    if (timeout <= 0) return;
    for (const [key, r] of this.runtimes) {
      if (this.controls.queues.has(key) || !this.canHibernate(key, r)) { r.idleMs = 0; continue; }
      if (delta < 0 || delta > Math.max(5000, (this.config.idleTickMs ?? 30_000) * 3)) continue;
      r.idleMs += delta;
      if (r.idleMs < timeout) continue;
      const job = this.controls.guarded(key, async () => {
        if (this.controls.queues.get(key) !== job || this.runtimes.get(key) !== r || !this.canHibernate(key, r) || r.idleMs < timeout) return;
        const sessionId = r.state.activeSessionId!;
        detachSession(r); r.version++; this.asyncOutput.resetSession(key);
        await this.closeProviderSession(this.client, sessionId);
        log("session_hibernated");
      }, undefined);
      void job.catch(() => {});
    }
  }
  private observeToolLoop(chatKey: string, r: Runtime, update: SessionUpdate): void {
    const turn = r.tracker.activeTurn;
    if (!turn || turn.canceling || this.config.toolLoopGuardEnabled === false) return;
    const action = r.guard.observe(update);
    if (!action) return;
    if (action.action === "abort") {
      turn.loopAborted = true; turn.loopToolName = action.tool;
      void this.cancelRuntime(chatKey, r, "loop").catch(() => {});
      this.emit({ kind: "notice", chatKey, code: "toolLoopAborted", values: { tool: action.tool, count: action.count } });
      return;
    }
    if (!this.backendCapabilities().steer) return;
    const client = this.client, epoch = r.sessionEpoch;
    try {
      if (client.steer) {
        void client.steer(turn.sessionId, toolLoopHint(action)).then(result => {
          if (result.status !== "delivered") { log("tool_loop_hint_skipped"); return; }
          if (result.disposition === "started") {
            void result.promise?.catch(() => {});
            // Never resurrect an ended turn. Only cancel the orphan if no newer turn owns it.
            if (r.tracker.activeTurn === turn && r.sessionEpoch === epoch && result.rpcId !== undefined && result.promise &&
              r.tracker.registerInternal(turn.sessionId, result.rpcId))
              void result.promise.then(() => r.tracker.settle(result.rpcId!), () => r.tracker.settle(result.rpcId!));
            else if ((!r.tracker.activeTurn || r.tracker.activeTurn === turn) && r.session && r.sessionEpoch === epoch)
              void client.cancel(turn.sessionId).catch(() => {});
          }
        }).catch(() => log("tool_loop_hint_skipped"));
      } else {
        const request = client.prompt(turn.sessionId, toolLoopHint(action));
        if (r.tracker.activeTurn === turn) r.tracker.registerInternal(turn.sessionId, request.rpcId);
        else if (!r.tracker.activeTurn && r.session && r.sessionEpoch === epoch) void client.cancel(turn.sessionId).catch(() => {});
        void request.promise.then(() => r.tracker.settle(request.rpcId), () => {
          log("tool_loop_hint_skipped"); r.tracker.settle(request.rpcId);
        });
      }
    } catch { log("tool_loop_hint_skipped"); }
  }
  private attachClient(client: AgentBackend) {
    // A provider switch may retire the API client before its last /bg finishes.
    let references = 1;
    const subscriptions: Array<() => void> = [];
    const lease = { client, retain: () => { references++; }, release: async () => {
      if (--references) return;
      for (const unsubscribe of subscriptions) {
        try { unsubscribe(); } catch { /* continue cleanup */ }
      }
      await client.dispose();
    } };
    this.clients.set(client, lease);
    try {
      client.configureBrain?.(brainMcpOptions(this.config));
      if (client.onNotice) subscriptions.push(client.onNotice((id, code, values) => {
        if (this.stopping) return;
        const run = this.isolatedRun(client, id);
        if (run) return;
        const match = this.isFrontendClient(client) && this.findSession(id);
        if (match) this.emit({ kind: "notice", chatKey: match[0], code, values });
      }));
      subscriptions.push(client.onSessionUpdate((id, update) => {
        if (this.stopping) return;
        const isolated = this.isolatedRun(client, id);
        const match = this.isFrontendClient(client) && !isolated ? this.findSession(id) : undefined;
        if (!match) {
          const run = isolated;
          if (run) {
            if (!run.active) return;
            if (run.modeVerified && update.sessionUpdate === "config_option_update" && update.configOptions &&
                update.configOptions.find(o => o.id === "mode")?.currentValue !== run.approvalMode) {
              run.abort("error"); return;
            }
            const action = this.config.toolLoopGuardEnabled !== false ? run.guard.observe(update) : undefined;
            if (action?.action === "abort") run.abort("error", "tool_loop");
            else if (action) run.hint(action);
            const content = update.content as { type?: unknown; text?: unknown } | undefined;
            if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
              const remaining = Math.max(0, run.maxOutputChars - run.text.length);
              run.text += content.text.slice(0, remaining);
              if (content.text.length > remaining) run.textTruncated = true;
            }
            return;
          }
          if (!this.isFrontendClient(client)) return;
          // session/new may send metadata before its response (and before we know its id).
          if (this.openingSessions && ["usage_update", "available_commands_update"].includes(update.sessionUpdate) &&
            (this.earlyMetadata.has(id) || this.earlyMetadata.size < 32)) {
            const pending = this.earlyMetadata.get(id) ?? new Map<string, SessionUpdate>();
            pending.set(update.sessionUpdate, update); this.earlyMetadata.set(id, pending);
          }
          return;
        }
        const [chatKey, runtime] = match;
        this.metadata(runtime.session!, update);
        if (update.sessionUpdate === "config_option_update" && update.configOptions) {
          const before = runtime.session!.options.find(o => o.id === "mode")?.currentValue;
          const after = update.configOptions.find(o => o.id === "mode")?.currentValue;
          runtime.session!.options = update.configOptions; runtime.version++;
          if (before !== after) {
            runtime.modeRevision++;
            this.invalidateApprovals(chatKey, { code: "cancelled" });
          }
        }
        if (runtime.tracker.activeTurn) {
          this.asyncOutput.recordTurnUpdate(chatKey, id, update);
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
            runtime.tracker.recordSkills(extractSkillNamesFromToolUpdate(this.config.defaultCwd, update, this.config.allowedCwdRoots, this.config.knowledgeRoot));
          runtime.tracker.update(update);
          this.observeToolLoop(chatKey, runtime, update);
          this.watch.activity(id, this.busy(runtime));
        } else {
          // Session /usage can also emit usage metadata. Only treat it as background activity
          // when there is actual async output/tool work to settle.
          if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update.sessionUpdate) ||
            (update.sessionUpdate === "usage_update" && this.asyncOutput.hasPending(chatKey, id))) this.resetIdle(chatKey);
          this.asyncOutput.observe(chatKey, id, update);
        }
      }));
      subscriptions.push(client.onPermissionRequest(req => this.interactions.handlePermission(req, client)));
      subscriptions.push(client.onElicitationRequest(req => {
        if (!this.isFrontendClient(client) || this.isolatedRun(client, req.sessionId))
          void client.respondElicitation(req.rpcId, { action: "decline" }).catch(() => {});
        else this.interactions.handleQuestion(req);
      }));
      if (client.onRequestCancelled) subscriptions.push(client.onRequestCancelled((id, rpcId) => {
        this.interactions.withdraw(id, rpcId, client);
      }));
      subscriptions.push(client.onDisconnect((reason, sessionId) => this.backendDisconnected(client, reason, sessionId)));
      return lease;
    } catch (error) {
      void lease.release().catch(() => {});
      throw error;
    }
  }
  private backendDisconnected(client: AgentBackend, reason: string, sessionId?: string): void {
    log("backend_reset");
    this.isolatedRunner.abortForClient(client, sessionId, reason);
    if (!this.isFrontendClient(client)) return;
    if (sessionId) this.earlyMetadata.delete(sessionId); else this.earlyMetadata.clear();
    for (const [chatKey, r] of this.runtimes) {
      // An intentional per-session close can emit a disconnect after we fenced it.
      // Global backend failures retain their existing notifications, including unloaded chats.
      if (sessionId && (!r.session || r.state.activeSessionId !== sessionId)) continue;
      if (!this.stopping) this.asyncOutput.flush(chatKey);
      this.asyncOutput.resetSession(chatKey);
      if (reason === "authentication_required" && r.tracker.activeTurn) r.tracker.activeTurn.terminationReason = reason;
      detachSession(r); r.version++;
      this.invalidateQuestions(chatKey, { code: "reset" }, false);
      this.invalidateApprovals(chatKey, { code: "reset" }, false);
      r.tracker.abort(); this.pauseQueue(chatKey, r);
      if (!this.stopping) this.emit({ kind: "notice", chatKey, code: reason === "authentication_required"
        ? "authNotice" : reason === "cancel_timeout" ? "cancelTimeoutNotice" : "resetNotice" });
    }
  }
  switchProvider(provider: FrontendProvider): Promise<boolean> {
    const control = this.subscriptionClient.providerControl;
    if (!control) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    if (this.stopping) return Promise.reject(new UiError(UiErrorCode.Stopping));
    if (this.switching) return Promise.reject(new UiError(UiErrorCode.ProviderSwitching));
    if (provider === this.provider) return Promise.resolve(false);
    if (provider !== "subscription" && !control.available) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    // Acquisition/configuration controls are also protected: never change clients across an await.
    if (this.queues.size || this.readOnlyInFlight > 0 || [...this.runtimes.values()].some(r => r.tracker.activeTurn))
      return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    const previous = this.provider, oldClient = this.client;
    const job = control.switchTo(provider, () => {
      if (this.stopping) throw new UiError(UiErrorCode.Stopping);
      this.store.setActiveProvider(provider);
      const closing: Promise<void>[] = [];
      for (const [chatKey, r] of this.runtimes) {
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
      this.failedInputs.clear(); this.earlyMetadata.clear();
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
      this.runtimes.get(input.chatKey) === r && this.ownsSession(r) && this.backendKind() === input.backendKind &&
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
      const r = this.runtime(chatKey);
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
  private readonly transientLocales = new Map<string, Locale>();
  private runtime(chatKey: string): Runtime {
    let r = this.runtimes.get(chatKey);
    if (!r) {
      let state = this.store.get(chatKey);
      if (!state) {
        state = { defaultCwd: this.config.defaultCwd, updatedAt: new Date().toISOString() };
        const parentKey = parentChatKey(chatKey);
        const parent = parentKey ? this.runtimes.get(parentKey)?.state ?? this.store.get(parentKey) : undefined;
        if (parent) inheritPreferences(state, parent);
      }
      const locale = this.transientLocales.get(chatKey);
      if (locale) state.locale = locale;
      this.transientLocales.delete(chatKey);
      // A legacy auto preference is not permission to grant a different backend full access.
      const caps = this.backendCapabilities();
      if ((caps.approval === "guarded" || state.preferredModeBackend) && state.preferredModeBackend !== caps.kind) {
        delete state.preferredMode; delete state.preferredModeBackend;
      }
      if (state.preferredMode !== undefined) {
        const migrated = migrateApprovalMode(state.preferredMode);
        if (!migrated) { delete state.preferredMode; delete state.preferredModeBackend; }
        else if (migrated.deprecated) { state.preferredMode = migrated.mode; log("deprecated_approval_mode"); }
      }
      r = { state, modeRevision: 0, taskQueue: [], queuePaused: false, guard: new ToolLoopGuard(), archiveTurn: true, idleMs: 0, inputRevision: ++this.nextInputRevision, version: 0, sessionEpoch: 0, archiveOrigin: "interactive", tracker: new TurnTracker((turn, start) => {
        if (start) {
          r!.guard = new ToolLoopGuard();
          this.watch.track(turn.sessionId); this.watch.setBusy(turn.sessionId, this.busy(r!));
        }
        this.emit({ kind: start ? "turn-start" : "turn-update", chatKey, turn });
      }, (turn, outcome) => {
        r!.idleMs = 0;
        const origin = r!.archiveOrigin;
        const hadToolCalls = turn.hadToolCalls || !!turn.activeToolsOverflow || turn.launchedAgents > 0 ||
          turn.completedTools + turn.failedTools + turn.cancelledTools + turn.activeTools.size > 0;
        const revision = r!.inputRevision;
        const eligible = origin === "interactive" && r!.interactiveInputRevision === revision && outcome !== "completed" &&
          !turn.cancelSource && !turn.loopAborted && turn.terminationReason !== "authentication_required" && !this.stopping &&
          !this.controls.isDeleting(chatKey);
        const fallback = eligible && turn.failureKind === "rate_limited" && !!this.recoveryTarget();
        const expiresAt = Date.now() + RETRY_TTL;
        const retryOffer = eligible && turn.steerCount === 0 ? this.failedInputs.fail(chatKey, revision, {
          failureId: turn.turnId, expiresAt, replayRisk: turn.replayRisk || !!turn.activeToolsOverflow,
          reason: turn.terminationReason === "upstream_aborted" ? "upstream_aborted" : turn.failureKind ?? "unknown",
        }, r!.session?.options ?? [], fallback && !hadToolCalls) : undefined;
        if (!retryOffer) this.failedInputs.delete(chatKey);
        r!.retryOffered = !!retryOffer;
        if (fallback) r!.rateLimitRevision = revision;
        r!.interactiveInputRevision = undefined;
        this.watch.finish(turn.sessionId);
        // TurnTracker detaches the turn before this callback. Clear the event
        // snapshot before listeners see the corresponding card-end events.
        turn.pendingApprovals.clear(); turn.pendingQuestions.clear(); turn.activeTools.clear();
        this.invalidateApprovals(chatKey, { code: "ended" });
        this.invalidateQuestions(chatKey, { code: "ended" });

        if (r!.compactFlushPending?.turn === turn) r!.compactFlushPending.outcome = outcome;
        if (r!.archiveTurn) this.archive(chatKey, "assistant", outcome === "completed" ? "message" : "partial", extractOutboundFiles(extractSkillProposalDirectives(turnText(turn)).text).text, turn.sessionId, origin);
        this.emit({ kind: "turn-end", chatKey, turn, outcome, origin, retryOffer, rateLimitPending: fallback });
        if (fallback) this.emit({ kind: "rate-limit-detected", chatKey, hadToolCalls, revision, expiresAt, retryOffer });
        if (origin === "interactive") {
          try { recordSkillUsage(this.memoryOptions(), { skills: [...turn.usedSkills], explicitSkills: [...turn.explicitSkills],
            channel: this.config.channel ?? "telegram", hadFailure: outcome !== "completed" || turn.failedTools > 0 }); } catch { /* Best-effort observation. */ }
        }
        if (outcome === "completed") this.warnContext(chatKey, turn.sessionId);
        if (outcome !== "completed" || turn.loopAborted) this.pauseQueue(chatKey, r!);
        else this.scheduleQueue(chatKey, r!);
      }, { backendKind: caps.kind }) };
      this.runtimes.set(chatKey, r);
    }
    return r;
  }
  memoryOptions(): MemoryOptions {
    return {
      ...(this.config.knowledgeRoot ? { knowledgeRoot: this.config.knowledgeRoot } : {}),
      ...(this.config.knowledgeSkills !== undefined ? { knowledgeSkills: [...this.config.knowledgeSkills] } : {}),
      ...(this.config.knowledgeInbox ? { knowledgeInbox: this.config.knowledgeInbox } : {}),
      ...(this.config.wandaHome ? { wandaHome: this.config.wandaHome } : {}),
      ...(this.config.sharedContextEnabled !== undefined ? { sharedContextEnabled: this.config.sharedContextEnabled } : {}),
      ...(this.config.rosterEnabled !== undefined ? { rosterEnabled: this.config.rosterEnabled } : {}),
      defaultCwd: this.config.defaultCwd, allowedRoots: [...this.config.allowedCwdRoots], stateFile: this.config.stateFile,
    };
  }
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
  private findSession(id: string): [string, Runtime] | undefined {
    return [...this.runtimes].find(([, r]) => r.session && r.state.activeSessionId === id);
  }
  private busy(r: Runtime): boolean {
    return !!((r.state.activeSessionId && this.client.hasBackgroundWork?.(r.state.activeSessionId)) || r.tracker.activeTurn?.activeToolsOverflow || r.tracker.activeTurn?.activeTools.size || r.tracker.activeTurn?.pendingApprovals.size || r.tracker.activeTurn?.pendingQuestions.size);
  }
  // Invalidate synchronously, before queued controls, downloads or other awaits.
  userInput(chatKey: string): void { this.advanceInput(chatKey); }
  private advanceInput(chatKey: string, claiming = false): number {
    const revision = ++this.nextInputRevision;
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
  private metadata(r: LiveSession, update: SessionUpdate): void {
    if (update.sessionUpdate === "usage_update") {
      if (update.contextReset === true) {
        r.contextUsage = undefined;
        r.contextWarnTier = 0;
      }
      const { used, size } = update;
      if (typeof used === "number" && Number.isFinite(used) && used >= 0 &&
        typeof size === "number" && Number.isFinite(size) && size > 0) {
        r.contextUsage = { used, size, ...(update.estimated === true ? { estimated: true } : {}) };
        if (used / size * 100 <= Math.max(0, (this.config.contextWarnPercent ?? 75) - 10)) r.contextWarnTier = 0;
      }
    }
    if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
      const commands = new Map<string, AvailableCommand>();
      for (const command of update.availableCommands) {
        if (!command || typeof command !== "object") continue;
        const { name, description } = command as { name?: unknown; description?: unknown };
        if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) || reservedCommands.has(name.toLowerCase()) || commands.has(name.toLowerCase())) continue;
        // Redact before truncation too: cutting a quoted credential could otherwise expose its prefix.
        const clean = typeof description === "string"
          ? redact(description.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()).slice(0, 120) : "";
        commands.set(name.toLowerCase(), { name, ...(clean ? { description: clean } : {}) });
      }
      r.availableCommands = commands;
      r.commandsReady = true;
      for (const done of [...r.commandsWaiters]) done();
    }
  }
  private save(chatKey: string, r: Pick<Runtime, "state">): void {
    r.state.updatedAt = new Date().toISOString(); this.store.set(chatKey, r.state);
  }
  private cwd(path: string): string { return validateCwd(path, this.config.allowedCwdRoots, this.config.stateFile); }
  locale(chatKey: string): Locale {
    const saved = (key: string) => this.runtimes.get(key)?.state.locale ?? this.store.get(key)?.locale ?? this.transientLocales.get(key);
    const parent = parentChatKey(chatKey);
    return resolveLocale(undefined, this.config.locale ?? "auto", saved(chatKey) ?? (parent ? saved(parent) : undefined));
  }
  setLocale(chatKey: string, locale: Locale): void {
    const r = this.runtimes.get(chatKey), state = r?.state ?? this.store.get(chatKey);
    const resolved = resolveLocale(locale, this.config.locale ?? "auto");
    if (!state) {
      if (this.transientLocales.size >= 256) this.transientLocales.delete(this.transientLocales.keys().next().value!);
      this.transientLocales.set(chatKey, resolved);
      return;
    }
    if (state.locale === resolved) return;
    if (r && !this.store.get(chatKey)) { r.state.locale = resolved; return; }
    const next = { ...state, locale: resolved };
    this.save(chatKey, { state: next });
    if (r) r.state = next;
  }
  footerEnabled(chatKey: string): boolean {
    return this.runtime(chatKey).state.footerEnabled ?? this.config.replyFooterEnabled ?? true;
  }
  setFooterEnabled(chatKey: string, enabled: boolean): boolean {
    const r = this.runtime(chatKey), previous = r.state;
    if (previous.footerEnabled === enabled && this.store.get(chatKey)) return enabled;
    r.state = { ...previous, footerEnabled: enabled };
    try { this.save(chatKey, r); } catch (error) { r.state = previous; throw error; }
    return enabled;
  }
  // Admission hint only: never create a runtime or count background work as a turn.
  isChatIdleForTurn(chatKey: string): boolean {
    if (this.stopping || this.switching || this.controls.isDeleting(chatKey) || this.queues.has(chatKey)) return false;
    const r = this.runtimes.get(chatKey);
    return !r || (!r.tracker.activeTurn && !r.compactFlushPending && !r.queueDrain &&
      (r.queuePaused || !r.taskQueue.length) && !this.interactions.hasForegroundPending(chatKey));
  }
  snapshot(chatKey: string) {
    const r = this.runtime(chatKey);
    const sessionStatus: "running" | "hibernated" | "none" = r.session ? "running" :
      r.state.activeSessionId && this.ownsSession(r) ? "hibernated" : "none";
    return { state: { ...r.state }, options: r.session?.options ?? [], version: r.version, turn: r.tracker.activeTurn, loaded: !!r.session, sessionStatus,
      contextUsage: r.session?.contextUsage ? { ...r.session?.contextUsage } : undefined, lastTurnUsage: r.session?.lastTurnUsage,
      availableCommands: new Set([...r.session?.availableCommands.values() ?? []].map(command => command.name)),
      availableCommandList: [...r.session?.availableCommands.values() ?? []].map(command => ({ ...command })) };
  }
  async listSubscriptionModelOptions(chatKey: string, { model, signal }: { model?: string; signal?: AbortSignal } = {}) {
    if (this.stopping || signal?.aborted) return;
    const client = this.subscriptionClient;
    const local = this.runtimes.get(chatKey);
    const loaded = (r?: Runtime) => this.provider === "subscription" && r?.session?.options.length && this.ownsSession(r);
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
        for (const r of this.runtimes.values()) {
          if (r === main) continue;
          const other = reuse(r);
          if (other) return other;
        }
      }
      let inspected: ReturnType<typeof read>;
      const result = await this.isolatedRunner.probeModels({ chatKey, cwd: this.cwd(this.config.defaultCwd), signal,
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
  ensureSession(chatKey: string): Promise<void> { return this.guarded(chatKey, gen => this.ensure(this.runtime(chatKey), chatKey, gen), undefined); }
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
    try { this.save(chatKey, r); } catch { log("state_invalid"); }
  }
  async prompt(chatKey: string, content: string | PromptContentBlock[], archiveText?: string, explicitSkill?: string): Promise<void> {
    const { at, defer } = this.interactiveInput(chatKey);
    // Queue only session acquisition + synchronous registration, never the prompt response.
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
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
    const current = this.runtimes.get(chatKey) ?? (this.store.get(chatKey) ? this.runtime(chatKey) : undefined);
    if (!current || current.state.activeSessionId !== expectedSessionId || !this.ownsSession(current)) return Promise.resolve("expired");
    this.resetIdle(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtimes.get(chatKey);
      if (!r || r.state.activeSessionId !== expectedSessionId || !this.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      this.userInput(chatKey);
      if (!r.session) await this.ensure(r, chatKey, gen);
      this.checkGeneration(chatKey, gen);
      if (!r.session || r.state.activeSessionId !== expectedSessionId || !this.ownsSession(r)) return "expired";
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
    this.watch.activity(r.state.activeSessionId!, this.busy(r));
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
      this.watch.activity(previous.sessionId, this.busy(r));
      this.emit({ kind: "turn-update", chatKey, turn: previous });
    }
  }
  async compact(chatKey: string, instructions?: string, options?: { skipFlush?: boolean; commandSuffix?: string }): Promise<CompactResult | undefined> {
    const current = this.runtimes.get(chatKey);
    if (current?.tracker.activeTurn || current?.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
    this.userInput(chatKey);
    const admitted = await this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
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
    const r = this.runtime(chatKey);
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
      const r = this.runtime(chatKey); await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      const lowered = name.toLowerCase();
      if (lowered !== "compact" && !r.session?.commandsReady) await this.waitForCommands(r);
      this.checkGeneration(chatKey, gen);
      const canonical = r.session?.availableCommands.get(lowered)?.name ?? (lowered === "compact" ? "compact" : undefined);
      if (!canonical) return false;
      await this.dispatchPrompt(chatKey, r, "/" + canonical + text.slice(name.length + 1), { injectInstructions: false, archive: false }); return true;
    }, false);
  }
  outboundBaseCwd(chatKey: string): string {
    const r = this.runtime(chatKey);
    return this.ownsSession(r) && r.state.activeSessionCwd ? r.state.activeSessionCwd : r.state.defaultCwd;
  }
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
      const r = this.runtime(chatKey); await this.ensureInteractive(r, chatKey, gen, defer ? undefined : at); this.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
      const locale = this.locale(chatKey), singleDoc = batch.documents.length === 1 && !batch.images.length;
      const parts = batch.text && !singleDoc ? [batch.text] : [];
      for (const doc of batch.documents) {
        const path = saveUpload(this.cwd(r.state.activeSessionCwd!), doc.name, doc.data, this.config.uploadDirName);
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
    return this.control(chatKey, () => this.cancelRuntime(chatKey, this.runtime(chatKey), "user"));
  }
  private resetAfterCancel(sessionId: string, reason: "cancel_timeout" | "cancel_failed"): void {
    if (this.backendCapabilities().cancelResetScope === "session") {
      this.backendDisconnected(this.client, reason, sessionId);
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
        this.runtimes.delete(chatKey);
      } else this.asyncOutput.resetSession(chatKey);
      this.transientLocales.delete(chatKey);
      try { this.store.delete(chatKey); } catch { log("state_invalid"); }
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
  canSetCwdBookmark(chatKey: string): boolean {
    if (this.stopping || this.switching || this.controls.isDeleting(chatKey)) return false;
    // A late click cannot bootstrap a deleted topic, even after its deletion control has drained.
    return !this.chatGenerations.has(chatKey) || (this.runtimes.has(chatKey) && !!this.store.get(chatKey));
  }
  async setCwdBookmark(chatKey: string, rawPath: string, expectedCanonicalPath: string,
    live: () => boolean = () => true): Promise<"applied" | "unchanged" | "expired"> {
    if (!this.canSetCwdBookmark(chatKey)) return "expired";
    try {
      return await this.guarded<"applied" | "unchanged" | "expired">(chatKey, async () => {
        if (!live() || !this.canSetCwdBookmark(chatKey)) return "expired";
        let cwd: string;
        try { cwd = validateBookmarkCwd(rawPath, this.config.allowedCwdRoots, this.config.stateFile); }
        catch { return "expired"; }
        if (cwd !== expectedCanonicalPath) return "expired";
        const r = this.runtime(chatKey);
        if (cwd === r.state.defaultCwd) return "unchanged";
        this.lifecycle.saveDefaultCwd(chatKey, r, cwd);
        this.userInput(chatKey);
        return "applied";
      }, "expired");
    } catch (error) {
      if (error instanceof UiError && error.code === UiErrorCode.Stopping) return "expired";
      throw error;
    }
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
    for (const [chatKey, r] of this.runtimes) {
      if (r.tracker.activeTurn) r.tracker.activeTurn.cancelSource ??= "lifecycle";
      this.emit({ kind: "retry-invalidated", chatKey });
    }
    clearInterval(this.idleTimer); this.idleTimer = undefined;
    for (const r of this.runtimes.values()) r.session?.commandsWaiters.forEach(done => done());
    await this.isolatedRunner.dispose();
    await this.switching?.catch(() => {});
    await Promise.allSettled([this.clients.get(this.subscriptionClient)!.release(), this.subscriptionClient.providerControl?.dispose()]);
  }
}
