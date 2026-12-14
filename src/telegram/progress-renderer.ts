import { displayWidth } from "./markdown.js";
import { getSecretRegistryRevision } from "../core/secrets.js";
import { fenceScanner } from "../core/fences.js";
import { extractSkillProposalDirectives, parseAgentOutput, type OutboundFileRequest } from "../bridge/agent-output.js";
import { log, redact } from "../logger.js";
import type { ActiveTurnView as ActiveTurn } from "../bridge/session/types.js";
import { viewTurnText as turnText, type TurnOutcome } from "../bridge/session/turn-tracker.js";
import { abortable, sendFormatted, replyChunks, telegramError, type FormattedChunk } from "./formatter.js";
import { t, type Locale } from "../i18n.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError } from "./ui-host.js";
export type AckResult =
  | { status: "ok"; messageId: number; anchorSeq: number }
  | { status: "failed" }
  | { status: "terminal"; error: unknown };
export interface InitialAckHandle {
  readonly startedAt: number;
  readonly initialText: string;
  typingAt?: number;
  readonly ready: Promise<AckResult>;
  abort(): void;
}
export interface ProgressRendererOptions {
  initialAck?: InitialAckHandle;
  minTransitionMs?: number;
  thinkingDelayMs?: number;
  autoSchedule?: boolean;
}
export interface ProgressPort {
  adoptAnchor?(anchorSeq: number): void;
  send(text: string, parseMode?: "HTML", signal?: AbortSignal): Promise<number>;
  edit(messageId: number, text: string, parseMode?: "HTML", signal?: AbortSignal, bestEffort?: boolean): Promise<void>;
  delete?: (messageId: number, signal?: AbortSignal) => Promise<boolean>;
  isDisplaced?: () => boolean;
  withOutputLock?: <T>(action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  typing?(signal?: AbortSignal): Promise<void>;
  sendSkillProposals?: (proposalIds: string[], signal?: AbortSignal, truncated?: number) => Promise<void>;
  sendFiles?: (requests: OutboundFileRequest[], truncated: number, signal?: AbortSignal) => Promise<void>;
}
// Hide an unfinished trailing control line while streaming, but never execute it.
// Keep fenced examples untouched, including longer backtick and tilde fences.
function hidePartialControlDirectives(text: string): string {
  const lines = text.split("\n");
  const fenced = fenceScanner();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenced(line) || i !== lines.length - 1) continue;
    const value = line.trim().toLowerCase(), prefix = "[[skill-proposal:";
    if (value.length >= 2 && (prefix.startsWith(value) || "[[send-file:".startsWith(value) ||
      (value.startsWith("[[send-file:") && !value.endsWith("]]")) || /^\[\[skill-proposal:\s*[a-f0-9]{0,8}\s*\]?$/.test(value)))
      lines[i] = "";
  }
  return lines.join("\n");
}
const PROGRESS_TITLE_MAX_COLS = 30;
export function truncateProgressTitle(raw: string, maxCols = PROGRESS_TITLE_MAX_COLS): string {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (displayWidth(text) <= maxCols) return text;
  const budget = Math.max(1, maxCols - 1);
  let out = "", cols = 0, lastSpaceOut = "", nextCh = "";
  for (const ch of text) {
    const w = displayWidth(ch);
    if (cols + w > budget) { nextCh = ch; break; }
    if (ch === " " && cols >= Math.floor(budget * 0.6)) lastSpaceOut = out;
    out += ch;
    cols += w;
  }
  return (nextCh === " " ? out : lastSpaceOut || out).trimEnd() + "…";
}
function transitionKey(turn: ActiveTurn): string {
  return [turn.canceling, !!turn.pendingQuestions.size, !!turn.pendingApprovals.size, turn.activeTools.size,
    turn.completedTools + turn.failedTools + turn.cancelledTools + turn.launchedAgents, turn.steerCount,
    !!turn.thoughtChars, !!(turn.completedSegments.length || turn.currentSegmentText.length)].join(":");
}
interface StreamingPreviewCache {
  secretRevision: number;
  completedCount: number;
  lastCompletedSegment?: string;
  currentSegmentText: string;
  textTruncated: boolean;
  previewBody: string;
}
export class ProgressRenderer {
  private abort = new AbortController();
  private signal: AbortSignal;
  private messageId?: number;
  private previous = "";
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt = Infinity;
  private readonly startedAt: number;
  private lastRenderAt: number;
  private heartbeatAt: number;
  private rateLimitUntil = 0;
  private initialized = false;
  private transition: string;
  private dirtyTransition = false;
  private dirtyText = false;
  private preview?: StreamingPreviewCache;
  private typingTimer?: ReturnType<typeof setInterval>;
  private work: Promise<void> = Promise.resolve();
  private flushing = false;
  private typingInFlight = false;
  private ended = false;
  private terminated = false;
  private isTerminalError(error: unknown): boolean {
    return this.terminated || this.signal.aborted || isThreadNotFoundError(error) || error instanceof DeletedTopicError ||
      (error instanceof Error && error.name === "AbortError");
  }
  private handleError(error: unknown): void {
    if (this.terminated) return;
    if (this.isTerminalError(error)) {
      if (isThreadNotFoundError(error)) log("topic_not_found");
      this.terminated = true; this.ended = true;
      this.stopTimers();
    } else log("telegram_error");
  }
  constructor(private port: ProgressPort, private turn: ActiveTurn, private intervalMs = 1500,
    private language: Locale | (() => Locale) = "en", private typingIntervalMs = 4000,
    private now: () => number = Date.now, shutdownSignal?: AbortSignal, private options: ProgressRendererOptions = {}) {
    this.signal = shutdownSignal ? AbortSignal.any([shutdownSignal, this.abort.signal]) : this.abort.signal;
    this.startedAt = Math.min(options.initialAck?.startedAt ?? turn.startedAt, turn.startedAt);
    this.lastRenderAt = this.startedAt;
    this.heartbeatAt = this.startedAt + Math.min(options.thinkingDelayMs ?? 2000, 5000);
    this.transition = transitionKey(turn);
    this.work = this.initialize(options.initialAck).catch(error => this.handleError(error)).finally(() => {
      this.initialized = true;
      this.syncTyping();
      this.scheduleNext();
    });
  }
  private async initialize(ack?: InitialAckHandle): Promise<void> {
    if (ack) {
      // Never wait on a queued send from inside the output lock.
      const result = await abortable(ack.ready, this.signal);
      if (this.terminated || this.signal.aborted) return;
      if (result.status === "terminal") {
        this.handleError(result.error);
        this.terminated = this.ended = true;
        return;
      }
      if (result.status === "ok") {
        this.port.adoptAnchor?.(result.anchorSeq);
        this.messageId = result.messageId;
        this.previous = ack.initialText;
      } else if (this.ended || this.waitingForUser()) return;
    }
    if (this.messageId === undefined) await this.render(t(this.locale(), "processing"));
    this.lastRenderAt = this.now();
    if (this.messageId !== undefined && (ack?.typingAt === undefined || this.lastRenderAt - ack.typingAt >= this.typingIntervalMs))
      this.sendTyping();
  }
  private stopTimers(): void {
    clearTimeout(this.timer);
    clearInterval(this.typingTimer);
    this.timer = this.typingTimer = undefined;
  }
  private syncTyping(): void {
    if (!this.initialized || !this.port.typing || this.typingIntervalMs <= 0) return;
    if (this.ended || this.signal.aborted || this.turn.canceling || this.waitingForUser()) {
      clearInterval(this.typingTimer);
      this.typingTimer = undefined;
    } else if (!this.typingTimer) {
      this.typingTimer = setInterval(() => this.sendTyping(), this.typingIntervalMs);
      this.typingTimer.unref();
    }
  }
  private locale(): Locale { return typeof this.language === "function" ? this.language() : this.language; }
  private sendTyping(): void {
    if (!this.port.typing || this.ended || this.signal.aborted || this.turn.canceling || this.typingInFlight || this.waitingForUser()) return;
    this.typingInFlight = true;
    void abortable(this.port.typing(this.signal), this.signal).catch(error => {
      if (isThreadNotFoundError(error) || error instanceof DeletedTopicError) this.handleError(error);
    }).finally(() => { this.typingInFlight = false; });
  }
  private waitingForUser(): boolean {
    return this.turn.pendingApprovals.size > 0 || this.turn.pendingQuestions.size > 0;
  }
  private runLocked<T>(action: () => Promise<T>): Promise<T> {
    return this.port.withOutputLock ? abortable(this.port.withOutputLock(action, this.signal), this.signal) : action();
  }
  private async tryDelete(messageId: number): Promise<boolean> {
    if (!this.port.delete) return false;
    try {
      return await abortable(this.port.delete(messageId, this.signal), this.signal);
    } catch (error) {
      if (this.isTerminalError(error)) throw error;
      return false;
    }
  }
  private async retirePlaceholder(summary: string): Promise<void> {
    if (this.messageId === undefined) return;
    const deleted = await this.tryDelete(this.messageId);
    if (this.terminated) return;
    if (!deleted) {
      try { await abortable(this.port.edit(this.messageId, summary, undefined, this.signal, false), this.signal); }
      catch (error) { if (this.isTerminalError(error)) throw error; }
    }
    this.messageId = undefined;
    this.previous = "";
  }
  private previewBody(turn: ActiveTurn): string {
    const secretRevision = getSecretRegistryRevision(), completedCount = turn.completedSegments.length;
    const lastCompletedSegment = turn.completedSegments.at(-1), currentSegmentText = turn.currentSegmentText;
    const textTruncated = !!turn.textTruncated, cached = this.preview;
    if (cached && cached.secretRevision === secretRevision && cached.completedCount === completedCount &&
      cached.lastCompletedSegment === lastCompletedSegment && cached.currentSegmentText === currentSegmentText &&
      cached.textTruncated === textTruncated) return cached.previewBody;
    // turnText redacts rawTurnText once, before directive extraction or tail slicing.
    const clean = hidePartialControlDirectives(turnText(turn, true));
    const previewBody = parseAgentOutput(clean).outbound.text.slice(-3200);
    this.preview = { secretRevision, completedCount, lastCompletedSegment, currentSegmentText, textTruncated, previewBody };
    return previewBody;
  }
  private formatFlushText(turn: ActiveTurn): string {
    const locale = this.locale();
    const active = [...turn.activeTools.values()];
    const latestTool = active.at(-1);
    const extraCount = Math.max(0, active.length - 1);
    const extraSuffix = extraCount > 0 ? " " + t(locale, "moreToolsProgress", { count: extraCount }) : "";
    const activeLine = latestTool ? t(locale, latestTool.category === "agent" ? "agentProgress" : "toolProgress", {
      title: truncateProgressTitle(redact(latestTool.title, locale), Math.max(12, PROGRESS_TITLE_MAX_COLS - displayWidth(extraSuffix))) || t(locale, "tool"),
    }) + extraSuffix : undefined;
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    const step = elapsedMs < 30000 ? 5 : 10;
    const elapsed = Math.floor(elapsedMs / (step * 1000)) * step;
    this.heartbeatAt = this.startedAt + (elapsed + step) * 1000;
    const delay = this.options.thinkingDelayMs ?? 2000;
    const hasCurrent = !!turn.currentSegmentText.trim();
    const silent = !latestTool && !hasCurrent && !turn.completedSegments.length;
    const thinking = silent && (turn.thoughtChars > 0 || elapsedMs >= delay);
    if (silent && !thinking) this.heartbeatAt = Math.min(this.heartbeatAt, this.startedAt + delay);
    let status = turn.canceling ? t(locale, "cancellingProgress") : turn.pendingQuestions.size ? t(locale, "waitingQuestion") :
      turn.pendingApprovals.size ? t(locale, "waitingApproval") : activeLine ?? t(locale, thinking ? "thinking" : "processing");
    if (!turn.canceling && !turn.pendingApprovals.size && !turn.pendingQuestions.size &&
      (turn.launchedAgents > 0 || turn.completedTools + turn.failedTools + turn.cancelledTools > 0 || turn.activeTools.size > 1 || elapsed >= 5)) {
      if (!hasCurrent) {
        const recent = turn.recentTools ?? [];
        const lastStep = recent.at(-1) ?? (turn.lastFinishedTool ? { title: turn.lastFinishedTool, status: "completed" as const } : undefined);
        if (lastStep) {
          const title = truncateProgressTitle(redact(lastStep.title, locale));
          if (title) {
            status += "\n" + (lastStep.status === "completed"
              ? t(locale, "lastFinishedProgress", { title })
              : `${lastStep.status === "failed" ? "✗" : "⊘"} ${title}`);
          }
        }
      }
      const summary: string[] = [];
      if (turn.launchedAgents) summary.push(t(locale, "agentsSummary", { count: turn.launchedAgents }));
      if (turn.completedTools) summary.push(t(locale, "completedToolsSummary", { done: turn.completedTools }));
      if (turn.failedTools) summary.push(t(locale, "failedToolsSummary", { failed: turn.failedTools }));
      if (turn.cancelledTools) summary.push(t(locale, "cancelledToolsSummary", { count: turn.cancelledTools }));
      if (elapsed >= 5) summary.push(t(locale, "elapsedProgress", { seconds: elapsed }));
      if (summary.length) status += "\n" + summary.join(" · ");
    }
    const steer = turn.steerCount ? t(locale, "steerProgress", { count: turn.steerCount }) : "";
    return status + steer + "\n\n" + this.previewBody(turn);
  }
  update(turn: ActiveTurn): void {
    if (this.ended) return;
    this.turn = turn;
    const key = transitionKey(turn);
    if (key !== this.transition) this.syncInteractionState();
    else { this.dirtyText = true; this.scheduleNext(); }
  }
  syncInteractionState(): void {
    if (this.ended) return;
    this.transition = transitionKey(this.turn);
    this.dirtyTransition = true;
    this.syncTyping();
    this.scheduleNext();
  }
  private scheduleNext(): void {
    if (this.options.autoSchedule === false || !this.initialized || this.ended || this.signal.aborted || this.flushing) return;
    const paused = this.waitingForUser() || this.turn.canceling;
    const desired = this.dirtyTransition ? this.lastRenderAt + (this.options.minTransitionMs ?? 900)
      : this.dirtyText ? this.lastRenderAt + this.intervalMs : Infinity;
    const target = Math.max(this.rateLimitUntil, Math.min(desired, paused ? Infinity : this.heartbeatAt));
    if (target >= this.scheduledAt) return;
    clearTimeout(this.timer);
    this.scheduledAt = target;
    this.timer = setTimeout(() => this.flush(), Math.max(0, target - this.now()));
    this.timer.unref();
  }
  flush(): void {
    if (this.ended || this.flushing || this.signal.aborted) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.scheduledAt = Infinity;
    if (this.now() < this.rateLimitUntil) { this.scheduleNext(); return; }
    this.flushing = true;
    this.dirtyText = this.dirtyTransition = false;
    this.work = this.work.then(async () => {
      if (this.terminated || this.ended) return;
      this.lastRenderAt = this.now();
      if (this.messageId === undefined && this.waitingForUser()) return;
      if (this.messageId !== undefined && this.port.isDisplaced?.() && !this.waitingForUser()) {
        const deleted = await this.tryDelete(this.messageId);
        if (this.terminated) return;
        if (this.ended) {
          if (deleted) { this.messageId = undefined; this.previous = ""; }
          return;
        }
        if (this.waitingForUser()) {
          if (deleted) { this.messageId = undefined; this.previous = ""; }
          else await this.render(this.formatFlushText(this.turn));
          return;
        }
        this.messageId = undefined;
        this.previous = "";
      }
      if (this.terminated || this.ended) return;
      await this.render(this.formatFlushText(this.turn));
    }).catch(error => {
      this.handleError(error);
      // Waiting and cancelling have no heartbeat to repair a missed transition.
      if (!this.ended) this.deferPreview(1000);
    }).finally(() => { this.flushing = false; this.scheduleNext(); });
  }
  private deferPreview(delayMs: number): void {
    this.rateLimitUntil = Math.max(this.rateLimitUntil, this.now() + delayMs);
    this.dirtyTransition = true;
  }
  // Only final chunks are formatted and retried; previews must never sleep on a 429.
  private async render(text: string | FormattedChunk): Promise<void> {
    const streaming = typeof text === "string";
    const plain = streaming ? text : text.plain;
    if (this.terminated || (plain === this.previous && this.messageId !== undefined)) return;
    let skipped = false;
    const send = async (body: string, mode?: "HTML") => {
      if (this.terminated || (streaming && this.ended)) { skipped = true; return; }
      if (this.messageId === undefined) {
        if (streaming && this.waitingForUser()) { skipped = true; return; }
        this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal);
      } else {
        try { await abortable(this.port.edit(this.messageId, body, mode, this.signal, streaming && !this.ended), this.signal); }
        catch (error) {
          const e = telegramError(error);
          if (e.error_code === 400 && /message is not modified/i.test(e.description ?? "")) return;
          if (e.error_code === 400 && /message to edit not found|message can't be edited/i.test(e.description ?? "")) {
            if (streaming && (this.ended || this.waitingForUser())) {
              this.messageId = undefined;
              this.previous = "";
              skipped = true;
              return;
            }
            this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal); return;
          }
          throw error;
        }
      }
    };
    if (!streaming) await sendFormatted(text, send, undefined, this.signal);
    else {
      try { await send(text); }
      catch (error) {
        const e = telegramError(error);
        if (e.error_code !== 429) throw error;
        const seconds = e.parameters?.retry_after;
        const delay = typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0.5, Math.min(60, seconds)) : 1;
        this.deferPreview(delay * 1000);
        return;
      }
    }
    if (!skipped) this.previous = plain;
  }
  finish(turn: ActiveTurn, outcome: TurnOutcome, footer?: string): Promise<void> {
    if (this.ended) return this.work;
    this.ended = true; this.turn = turn;
    this.stopTimers();
    this.work = this.work.then(async () => {
      if (this.terminated) return;
      const body = turnText(turn, outcome !== "completed");
      // Failed replies keep file directives as inert text. Never offer files or proposal cards.
      const { proposals, outbound } = outcome === "completed" ? parseAgentOutput(body)
        : { proposals: extractSkillProposalDirectives(body), outbound: undefined };
      const text = proposals.text;
      const locale = this.locale(), status = t(locale, turn.terminationReason === "upstream_aborted" ? "upstreamAborted" :
        outcome === "failed" && turn.failureKind === "overloaded" ? "failedOverloaded" :
        outcome === "failed" && turn.failureKind === "rate_limited" ? "failedRateLimited" : outcome);
      const result = outbound ? (outbound.text.trim() ? outbound.text : outbound.requests.length
        ? t(locale, "outboundCompleted", { count: outbound.requests.length }) : status) : status + (text ? "\n\n" + text : "");
      const chunks = replyChunks(result, outcome === "completed" ? footer : undefined);
      const summary = () => t(locale, "progressSummary", {
        status, seconds: Math.max(0, Math.round((this.now() - this.startedAt) / 1000)), chunks: chunks.length,
      });
      const single = chunks.length === 1 ? chunks[0] : undefined;
      if (single && single.plain.length <= 3800 && (!footer || (single.html?.length ?? 0) <= 3800)) {
        const deliverAtBottom = async () => {
          await this.retirePlaceholder(summary());
          if (this.terminated) return;
          await sendFormatted(single, (body, mode) => this.port.send(body, mode, this.signal), undefined, this.signal);
        };
        await this.runLocked(async () => {
          if (this.terminated) return;
          if (this.messageId !== undefined && this.port.isDisplaced?.()) {
            await deliverAtBottom();
          } else {
            await this.render(single);
            if (!this.terminated && this.messageId !== undefined && this.port.isDisplaced?.()) {
              await deliverAtBottom();
            }
          }
        });
      } else {
        // Keep the preview until part one lands. Each attempt acquires its own
        // output slot, so retries cannot lock out cards or other chat traffic.
        for (const [index, chunk] of chunks.entries()) {
          if (this.terminated) return;
          await sendFormatted(chunk, (body, mode) => this.port.send(body, mode, this.signal), undefined, this.signal);
          if (!index && !this.terminated) await this.retirePlaceholder(summary());
        }
      }
      if (!this.terminated && outcome === "completed" && (proposals.proposalIds.length || proposals.truncated))
        await abortable(this.port.sendSkillProposals?.(proposals.proposalIds, this.signal, proposals.truncated) ?? Promise.resolve(), this.signal);
      if (!this.terminated && outbound && (outbound.requests.length || outbound.truncated)) await abortable(this.port.sendFiles?.(outbound.requests, outbound.truncated, this.signal) ?? Promise.resolve(), this.signal);
    }).catch(error => this.handleError(error));
    return this.work;
  }
  async dispose(_discard = false): Promise<void> {
    // Disposal cancels in-flight ports and discards queued renders/final output.
    this.terminated = true;
    this.options.initialAck?.abort();
    this.abort.abort();
    this.ended = true;
    this.stopTimers();
    await abortable(this.work, this.signal).catch(() => {});
  }
}
