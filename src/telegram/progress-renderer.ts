import { displayWidth } from "./markdown.js";
import { fenceScanner } from "../core/fences.js";
import { extractSkillProposalDirectives } from "../bridge/skills/store.js";
import { log, redact } from "../logger.js";
import { extractOutboundFiles, type OutboundFileRequest } from "../bridge/outbound-files.js";
import { turnText, type ActiveTurn, type TurnOutcome } from "../bridge/session/turn-tracker.js";
import { abortable, sendFormatted, replyChunks, telegramError, telegramRetry, type FormattedChunk } from "./formatter.js";
import { t, type Locale } from "../i18n.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError } from "./ui-host.js";
export interface ProgressPort {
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
function hidePartialSkillDirective(text: string): string {
  const lines = text.split("\n");
  const fenced = fenceScanner();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenced(line) || i !== lines.length - 1) continue;
    const value = line.trim().toLowerCase(), prefix = "[[skill-proposal:";
    if (value.length >= 2 && (prefix.startsWith(value) || /^\[\[skill-proposal:\s*[a-f0-9]{0,8}\s*\]?$/.test(value)))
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
export class ProgressRenderer {
  private abort = new AbortController();
  private signal: AbortSignal;
  private messageId?: number;
  private previous = "";
  private timer?: ReturnType<typeof setInterval>;
  private typingTimer?: ReturnType<typeof setInterval>;
  private work: Promise<void> = Promise.resolve();
  private flushing = false;
  private typingInFlight = false;
  private ended = false;
  private terminated = false;
  private isTerminalError(error: unknown): boolean {
    return this.terminated || this.signal.aborted || isThreadNotFoundError(error) || error instanceof DeletedTopicError;
  }
  private handleError(error: unknown): void {
    if (this.terminated || this.signal.aborted) return;
    if (isThreadNotFoundError(error) || error instanceof DeletedTopicError) {
      if (isThreadNotFoundError(error)) log("topic_not_found");
      this.terminated = true; this.ended = true;
      if (this.timer) clearInterval(this.timer);
      if (this.typingTimer) clearInterval(this.typingTimer);
    } else log("telegram_error");
  }
  constructor(private port: ProgressPort, private turn: ActiveTurn, intervalMs = 1500,
    private language: Locale | (() => Locale) = "en", typingIntervalMs = 4000, private now: () => number = Date.now, shutdownSignal?: AbortSignal) {
    this.signal = shutdownSignal ? AbortSignal.any([shutdownSignal, this.abort.signal]) : this.abort.signal;
    this.work = this.render(t(this.locale(), "processing"))
      .then(() => { this.sendTyping(); })
      .catch(error => this.handleError(error));
    this.timer = setInterval(() => this.flush(), intervalMs);
    this.timer.unref();
    if (this.port.typing && typingIntervalMs > 0) {
      this.typingTimer = setInterval(() => this.sendTyping(), typingIntervalMs);
      this.typingTimer.unref();
    }
  }
  private locale(): Locale { return typeof this.language === "function" ? this.language() : this.language; }
  private sendTyping(): void {
    if (!this.port.typing || this.ended || this.typingInFlight || this.waitingForUser()) return;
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
  private formatFlushText(turn: ActiveTurn): string {
    const locale = this.locale();
    const active = [...turn.activeTools.values()];
    const latestTool = active.at(-1);
    const extraCount = Math.max(0, active.length - 1);
    const extraSuffix = extraCount > 0 ? " " + t(locale, "moreToolsProgress", { count: extraCount }) : "";
    const activeLine = latestTool ? t(locale, latestTool.category === "agent" ? "agentProgress" : "toolProgress", {
      title: truncateProgressTitle(redact(latestTool.title, locale), Math.max(12, PROGRESS_TITLE_MAX_COLS - displayWidth(extraSuffix))) || t(locale, "tool"),
    }) + extraSuffix : undefined;
    let status = turn.canceling ? t(locale, "cancellingProgress") : turn.pendingQuestions.size ? t(locale, "waitingQuestion") :
      turn.pendingApprovals.size ? t(locale, "waitingApproval") : activeLine ?? t(locale, turn.thoughtChars ? "thinking" : "processing");
    const elapsed = Math.max(0, Math.floor((this.now() - turn.startedAt) / 15_000) * 15);
    if (!turn.canceling && !turn.pendingApprovals.size && !turn.pendingQuestions.size &&
      (turn.launchedAgents > 0 || turn.completedTools + turn.failedTools + turn.cancelledTools > 0 || turn.activeTools.size > 1 || elapsed >= 15)) {
      if (!turn.currentSegmentText.trim()) {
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
      if (elapsed >= 15) summary.push(t(locale, "elapsedProgress", { seconds: elapsed }));
      if (summary.length) status += "\n" + summary.join(" · ");
    }
    const steer = turn.steerCount ? t(locale, "steerProgress", { count: turn.steerCount }) : "";
    return status + steer + "\n\n" + extractOutboundFiles(extractSkillProposalDirectives(hidePartialSkillDirective(turnText(turn, true))).text).text.slice(-3200);
  }
  update(turn: ActiveTurn): void { this.turn = turn; }
  flush(): void {
    if (this.ended || this.flushing) return;
    this.flushing = true;
    this.work = this.work.then(async () => {
      if (this.terminated || this.ended) return;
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
          else await this.render(this.formatFlushText(this.turn), true);
          return;
        }
        this.messageId = undefined;
        this.previous = "";
      }
      if (this.terminated || this.ended) return;
      // Partial Markdown is deliberately rendered as plain text.
      await this.render(this.formatFlushText(this.turn), true);
    }).catch(error => this.handleError(error)).finally(() => { this.flushing = false; });
  }
  private async render(text: string | FormattedChunk, streaming = false): Promise<void> {
    const formatted = typeof text !== "string";
    const plain = formatted ? text.plain : text;
    if (this.terminated || (plain === this.previous && this.messageId !== undefined)) return;
    let skipped = false;
    const send = async (body: string, mode?: "HTML") => {
      if (this.terminated || (streaming && this.ended)) { skipped = true; return; }
      if (this.messageId === undefined) {
        if (streaming && this.waitingForUser()) { skipped = true; return; }
        this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal);
      } else {
        try { await abortable(this.port.edit(this.messageId, body, mode, this.signal, !formatted && !this.ended), this.signal); }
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
    if (formatted) await sendFormatted(text, send, undefined, this.signal);
    else await telegramRetry(() => send(text), undefined, this.signal);
    if (!skipped) this.previous = plain;
  }
  finish(turn: ActiveTurn, outcome: TurnOutcome, footer?: string): Promise<void> {
    if (this.ended) return this.work;
    this.ended = true; this.turn = turn;
    if (this.timer) clearInterval(this.timer);
    if (this.typingTimer) clearInterval(this.typingTimer);
    this.work = this.work.then(async () => {
      if (this.terminated) return;
      const proposals = extractSkillProposalDirectives(turnText(turn, outcome !== "completed"));
      const text = proposals.text;
      const outbound = outcome === "completed" ? extractOutboundFiles(text) : undefined;
      const locale = this.locale(), status = t(locale, turn.terminationReason === "upstream_aborted" ? "upstreamAborted" :
        outcome === "failed" && turn.failureKind === "overloaded" ? "failedOverloaded" :
        outcome === "failed" && turn.failureKind === "rate_limited" ? "failedRateLimited" : outcome);
      const result = outbound ? (outbound.text.trim() ? outbound.text : outbound.requests.length
        ? t(locale, "outboundCompleted", { count: outbound.requests.length }) : status) : status + (text ? "\n\n" + text : "");
      const chunks = replyChunks(result, outcome === "completed" ? footer : undefined);
      const summary = () => t(locale, "progressSummary", {
        status, seconds: Math.max(0, Math.round((this.now() - turn.startedAt) / 1000)), chunks: chunks.length,
      });
      const single = chunks.length === 1 ? chunks[0] : undefined;
      if (single && single.plain.length <= 3800 && (!footer || (single.html?.length ?? 0) <= 3800)) {
        const deliverAtBottom = async () => {
          const deleted = await this.tryDelete(this.messageId!);
          if (this.terminated) return;
          if (!deleted) {
            try {
              await abortable(this.port.edit(this.messageId!, summary(), undefined, this.signal, false), this.signal);
            } catch (error) {
              if (this.isTerminalError(error)) throw error;
            }
          }
          if (this.terminated) return;
          this.messageId = undefined;
          this.previous = "";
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
        await this.render(summary());
        for (const chunk of chunks) {
          if (this.terminated) return;
          await sendFormatted(chunk, (body, mode) => this.port.send(body, mode, this.signal), undefined, this.signal);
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
    this.abort.abort();
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    if (this.typingTimer) clearInterval(this.typingTimer);
    await abortable(this.work, this.signal).catch(() => {});
  }
}
