import { randomBytes } from "node:crypto";
import {
  type AgentBackend,
  type ElicitationRequest, type ElicitationResult, type PermissionRequest,
} from "../../backend/types.js";
import { classifyAcpPermissionToolCall, isApprovalMode, type BrainToolName } from "../../backend/permission-policy.js";
import type { CardStatus } from "../../i18n.js";
import { redact } from "../../logger.js";
import { containsHighRiskSecret } from "../knowledge/capture.js";
import { parseQuestionForm, questionTextTarget, type PendingQuestion } from "./questions.js";
import type { Runtime, BridgeEvent } from "./types.js";
import type { Watch } from "./watch.js";
import type { IsolatedRun } from "./isolated-runner.js";

const BRAIN_MCP_SERVER_NAME = "wanda-brain";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function brainToolAllowed(tool: BrainToolName, cfg: InteractionHost["config"]) {
  return cfg.mcpEnabled !== false && (tool !== "session_search" || cfg.historyArchiveEnabled !== false) &&
    (!tool.startsWith("knowledge_") || !!cfg.knowledgeRoot);
}

/** Preserve wire indices; even a hidden option can make an id ambiguous. */
export function singleCardOptions(req: PermissionRequest) {
  const counts = new Map<string, number>();
  for (const o of req.options) counts.set(o.optionId, (counts.get(o.optionId) ?? 0) + 1);
  const choices = req.options.flatMap((option, index) =>
    (option.kind === "allow_once" || option.kind === "reject_once") && option.optionId.trim() && counts.get(option.optionId) === 1
      ? [{ option, index }] : []);
  return choices.some(({ option }) => option.kind === "allow_once") ? choices : [];
}

export interface PendingApproval {
  token: string; request: PermissionRequest; sessionId: string; chatId: string; messageId?: number;
  text: string; status?: CardStatus; bgTaskId?: string;
  sessionEpoch?: number; modeRevision?: number; turnId?: string;
}

export interface InteractionHost {
  client(): AgentBackend;
  readonly config: { mcpEnabled?: boolean; historyArchiveEnabled?: boolean; knowledgeRoot?: string };
  runtime(chatKey: string): Runtime;
  findSession(sessionId: string): [string, Runtime] | undefined;
  isFrontendClient(client: AgentBackend): boolean;
  isolatedRun(client: AgentBackend, sessionId: string): IsolatedRun | undefined;
  busy(r: Runtime): boolean;
  resetIdle(chatKey: string): void;
  readonly watch: Watch;
  emit(event: BridgeEvent): void;
}

export class InteractionCoordinator {
  // Never put a client (and its credentials) onto a Telegram event/card.
  private approvalOwners = new WeakMap<PendingApproval, AgentBackend>();
  readonly approvals = new Map<string, PendingApproval>();
  readonly questions = new Map<string, PendingQuestion>();

  constructor(private host: InteractionHost) {}

  hasForegroundPending(chatKey: string): boolean {
    return [...this.approvals.values()].some(a => a.chatId === chatKey && !a.bgTaskId) ||
      [...this.questions.values()].some(q => q.chatId === chatKey);
  }

  /** A native cancellation retires just this card, without replying to the withdrawn request. */
  withdraw(id: string, rpcId: PermissionRequest["rpcId"], client: AgentBackend): void {
    for (const [token, approval] of this.approvals) if (this.approvalOwners.get(approval) === client && approval.sessionId === id && approval.request.rpcId === rpcId) {
      this.approvals.delete(token); approval.status = { code: "cancelled" };
      if (!approval.bgTaskId) this.host.runtime(approval.chatId).tracker.activeTurn?.pendingApprovals.delete(token);
      this.host.emit({ kind: "approval-end", chatKey: approval.chatId, approval });
    }
    if (!this.host.isFrontendClient(client)) return;
    for (const [token, question] of this.questions) if (question.sessionId === id && question.request.rpcId === rpcId) {
      this.questions.delete(token); question.status = { code: "cancelled" };
      this.host.runtime(question.chatId).tracker.activeTurn?.pendingQuestions.delete(token);
      this.host.emit({ kind: "question-end", chatKey: question.chatId, question });
    }
    const match = this.host.findSession(id);
    if (match) this.host.watch.activity(id, this.host.busy(match[1]));
  }

  handleQuestion(req: ElicitationRequest): void {
    const match = this.host.findSession(req.sessionId);
    const form = req.mode === "form" ? parseQuestionForm(req.requestedSchema) : undefined;
    if (!match || !match[1].tracker.activeTurn || match[1].tracker.activeTurn.canceling || !form) {
      void this.host.client().respondElicitation(req.rpcId, { action: "decline" }).catch(() => {}); return;
    }
    if ([...this.questions.values()].some(q => q.request.rpcId === req.rpcId)) return;
    const [chatKey, r] = match;
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (this.questions.has(token));
    const question: PendingQuestion = { token, chatId: chatKey, sessionId: req.sessionId, request: req, form,
      text: redact(req.message).slice(0, 2400), selected: new Set(), seenCallbacks: new Set() };
    this.questions.set(token, question); r.tracker.activeTurn!.pendingQuestions.add(token);
    this.host.watch.setBusy(req.sessionId, true);
    this.host.emit({ kind: "question", chatKey, question });
  }

  async answerQuestion(chatKey: string, token: string, action: string, callbackId?: string): Promise<"submitted" | "updated" | "expired" | "invalid"> {
    const q = this.questions.get(token);
    if (!q || q.chatId !== chatKey) return "expired";
    this.host.resetIdle(chatKey);
    if (callbackId && q.seenCallbacks.has(callbackId)) return "updated";
    if (action === "cancel") {
      await this.completeQuestion(q, { action: "cancel" }, { code: "questionCancelled" }); return "submitted";
    }
    const form = q.form;
    if (form.kind === "multiple") {
      const toggle = /^t:(\d{1,2})$/.exec(action);
      if (toggle) {
        const index = Number(toggle[1]);
        if (!form.options[index]) return "invalid";
        if (callbackId) {
          if (q.seenCallbacks.size >= 1000) return "invalid";
          q.seenCallbacks.add(callbackId);
        }
        if (q.selected.has(index)) q.selected.delete(index); else q.selected.add(index);
        this.host.emit({ kind: "question-update", chatKey, question: q }); return "updated";
      }
      if (action === "submit" && q.selected.size >= form.minItems && q.selected.size <= form.maxItems) {
        const values = [...q.selected].sort((a, b) => a - b).map(index => form.options[index]!.value);
        await this.completeQuestion(q, { action: "accept", content: { [form.field]: values } }, { code: "submitted" });
        return "submitted";
      }
    }
    if (form.kind === "single" && /^\d{1,2}$/.test(action)) {
      const option = form.options[Number(action)];
      if (option) {
        await this.completeQuestion(q, { action: "accept", content: { [form.field]: option.value } }, { code: "selected", value: redact(option.label).slice(0, 100) });
        return "submitted";
      }
    }
    return "invalid";
  }

  hasPendingTextQuestion(chatKey: string): boolean {
    return [...this.questions.values()].some(q => q.chatId === chatKey && !!questionTextTarget(q.form));
  }

  async answerQuestionText(chatKey: string, text: string): Promise<boolean> {
    const q = [...this.questions.values()].find(q => q.chatId === chatKey && questionTextTarget(q.form));
    if (!q) return false;
    this.host.resetIdle(chatKey);
    const target = questionTextTarget(q.form)!;
    const length = [...text].length;
    if (length < target.minLength || length > target.maxLength) {
      this.host.emit({ kind: "notice", chatKey, code: "answerLength" }); return true;
    }
    await this.completeQuestion(q, { action: "accept", content: { [target.field]: text } }, { code: "textSubmitted" });
    return true;
  }

  private async completeQuestion(q: PendingQuestion, result: ElicitationResult, status: CardStatus): Promise<void> {
    this.questions.delete(q.token); // Consume before any await: single choice/submit/cancel are idempotent.
    const r = this.host.runtime(q.chatId);
    r.tracker.activeTurn?.pendingQuestions.delete(q.token);
    q.status = status;
    this.host.watch.activity(q.sessionId, this.host.busy(r));
    this.host.emit({ kind: "question-end", chatKey: q.chatId, question: q });
    await this.host.client().respondElicitation(q.request.rpcId, result);
  }

  invalidateQuestions(chatKey: string, status: CardStatus, respond = true): void {
    for (const [token, q] of this.questions) {
      if (q.chatId !== chatKey) continue;
      this.questions.delete(token); this.host.runtime(chatKey).tracker.activeTurn?.pendingQuestions.delete(token);
      q.status = status;
      if (respond) void this.host.client().respondElicitation(q.request.rpcId, { action: "cancel" }).catch(() => {});
      this.host.emit({ kind: "question-end", chatKey, question: q });
    }
  }

  private singleAllowOnceOption(req: PermissionRequest): PermissionRequest["options"][number] | undefined {
    // Only ever select a single unambiguous allow_once option whose optionId is unique across all options.
    const allowOnce = req.options.filter(o => o.kind === "allow_once");
    if (allowOnce.length !== 1) return undefined;
    const candidate = allowOnce[0]!;
    return candidate.optionId.trim() && req.options.filter(o => o.optionId === candidate.optionId).length === 1 ? candidate : undefined;
  }

  handlePermission(req: PermissionRequest, client = this.host.client()): void {
    const isolated = this.host.isolatedRun(client, req.sessionId);
    const match = this.host.isFrontendClient(client) && !isolated ? this.host.findSession(req.sessionId) : undefined;
    const reply = (option?: PermissionRequest["options"][number]) => {
      void client.respondPermission(req.rpcId, option ? { outcome: "selected", optionId: option.optionId } :
        { outcome: "cancelled" }).catch(() => {});
    };
    const r = match?.[1], turn = r?.tracker.activeTurn;
    if (isolated ? !isolated.active || !isolated.modeVerified : !turn || turn.canceling) return reply();
    const option = this.singleAllowOnceOption(req);
    const allowed = (plan: boolean) => {
      const rule = classifyAcpPermissionToolCall(req.toolCall);
      return !rule.sensitive && (plan ? rule.allowInPlan : rule.allowInDefault) &&
        (!rule.brainTool || brainToolAllowed(rule.brainTool, this.host.config));
    };
    if (isolated && !isolated.bgTaskId) {
      if (isolated.autoApprovePermissions) return reply(option ?? req.options.find(o => o.kind === "allow_always" && o.optionId.trim() &&
        req.options.filter(other => other.optionId === o.optionId).length === 1));
      return reply(isolated.readOnly && allowed(true) ? option : undefined);
    }
    const chatKey = isolated?.chatKey ?? match![0];
    const mode = isolated?.approvalMode ?? r?.session?.options.find(o => o.id === "mode")?.currentValue ?? r?.state.preferredMode ?? "default";
    if (!isApprovalMode(mode)) return reply();
    if (client.trackAcpPermission && option && (mode === "auto" || allowed(mode === "plan"))) {
      client.trackAcpPermission(req, true);
      r?.tracker.approvedTool(req.toolCall);
      reply(option);
      if (r) this.host.watch.activity(req.sessionId, this.host.busy(r));
      return;
    }
    if (mode === "plan" || !singleCardOptions(req).length) return reply();
    if (isolated?.bgTaskId) {
      const pending = [...this.approvals.values()].filter(a => a.bgTaskId === isolated.bgTaskId);
      if (pending.some(a => a.request.rpcId === req.rpcId)) return;
      if (pending.length >= 64) { void client.respondPermission(req.rpcId, { outcome: "cancelled" }).catch(() => {}); return; }
    }
    client.trackAcpPermission?.(req, false);
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (this.approvals.has(token));
    const approval: PendingApproval = {
      token, request: req, sessionId: req.sessionId, chatId: chatKey, bgTaskId: isolated?.bgTaskId,
      ...(r ? { sessionEpoch: r.sessionEpoch, modeRevision: r.modeRevision, turnId: r.tracker.activeTurn?.turnId } : {}),
      text: formatApprovalText(req.toolCall),
    };
    this.approvalOwners.set(approval, client);
    this.approvals.set(token, approval);
    if (r) { r.tracker.activeTurn!.pendingApprovals.add(token); this.host.watch.setBusy(req.sessionId, true); }
    this.host.emit({ kind: "approval", chatKey, approval });
  }

  async approve(chatKey: string, token: string, index: number): Promise<boolean> {
    const approval = this.approvals.get(token);
    const option = approval?.request.options[index];
    if (!approval || approval.chatId !== chatKey || !Number.isInteger(index) || !option) return false;
    if (!singleCardOptions(approval.request).some(o => o.index === index)) return false;
    const r = !approval.bgTaskId ? this.host.runtime(chatKey) : undefined;
    if (r && (approval.sessionEpoch !== r.sessionEpoch || approval.modeRevision !== r.modeRevision ||
        approval.turnId !== r.tracker.activeTurn?.turnId)) return false;
    // A valid foreground click is activity even if its client has retired.
    if (r) this.host.resetIdle(chatKey);
    const client = this.approvalOwners.get(approval);
    if (!client || (!approval.bgTaskId && !this.host.isFrontendClient(client))) return false;
    const isolated = approval.bgTaskId ? this.host.isolatedRun(client, approval.sessionId) : undefined;
    if (approval.bgTaskId && (!isolated?.active || isolated.bgTaskId !== approval.bgTaskId)) return false;
    this.approvals.delete(token); // Delete before first await: duplicate callbacks cannot reenter.
    if (r) r.tracker.activeTurn?.pendingApprovals.delete(token);
    approval.status = { code: "selected", value: redact(option.name).slice(0, 100) };
    if (r && option.kind === "allow_once") r.tracker.approvedTool(approval.request.toolCall);
    this.host.emit({ kind: "approval-end", chatKey, approval });
    const sent = client.respondPermission(approval.request.rpcId, { outcome: "selected", optionId: option.optionId });
    if (r) this.host.watch.activity(approval.sessionId, this.host.busy(r));
    await sent;
    return true;
  }

  invalidateApprovals(chatKey: string, status: CardStatus, respond = true, bgTaskId?: string): void {
    for (const [token, approval] of this.approvals) {
      if (approval.chatId !== chatKey || approval.bgTaskId !== bgTaskId) continue;
      this.approvals.delete(token);
      if (!bgTaskId) this.host.runtime(chatKey).tracker.activeTurn?.pendingApprovals.delete(token);
      approval.status = status;
      if (respond) void this.approvalOwners.get(approval)?.respondPermission(approval.request.rpcId, { outcome: "cancelled" }).catch(() => {});
      this.host.emit({ kind: "approval-end", chatKey, approval });
    }
  }
}

function formatApprovalText(toolCall: PermissionRequest["toolCall"]): string {
  // Only show selected, useful fields. Unknown/nested values may contain credentials.
  const input = toolCall.rawInput;
  const isPiCapture = toolCall.title === "mcp__wanda_brain__knowledge_capture";
  const allowedSummaryKeys = isPiCapture
    ? ["command", "commandline", "cmd", "path", "file_path", "filepath", "cwd", "url", "mode", "title", "contentlength"]
    : ["command", "commandline", "cmd", "path", "file_path", "filepath", "cwd", "url"];
  let summary = input && typeof input === "object" ? Object.entries(input)
    .filter(([key, value]) => allowedSummaryKeys.includes(key.toLowerCase()) && typeof value === "string")
    .map(([key, value]) => key + ": " + (key.toLowerCase() === "title" && containsHighRiskSecret(String(value)) ? "[REDACTED]" : redact(String(value)))).join("\n") : "";
  if (!summary && isRecord(input) && input.ServerName === BRAIN_MCP_SERVER_NAME && input.ToolName === "knowledge_capture" && isRecord(input.Arguments)) {
    const capArgs = input.Arguments;
    const lines: string[] = [];
    lines.push("mode: " + (capArgs.mode === "append" ? "append" : "note"));
    if (typeof capArgs.title === "string" && capArgs.title.trim()) {
      const cleanTitle = capArgs.title.replace(/[\r\n]+/g, " ").trim();
      lines.push("title: " + (containsHighRiskSecret(cleanTitle) ? "[REDACTED]" : redact(cleanTitle).slice(0, 80)));
    }
    if (typeof capArgs.content === "string") {
      lines.push(`contentLength: ${Buffer.byteLength(capArgs.content)} bytes`);
    }
    if (Array.isArray(capArgs.tags) && capArgs.tags.length) {
      lines.push(`tags: ${capArgs.tags.length}`);
    }
    summary = lines.join("\n");
  }
  return (redact(toolCall.title ?? toolCall.kind ?? "") + "\n" + summary).slice(0, 500);
}
