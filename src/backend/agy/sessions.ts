import { BackendRpcError, type AgentBackend, type BackendNotice, type PermissionRequest,
  type PermissionOutcome, type RpcId, type SessionUpdate } from "../types.js";
import { classifyAcpPermissionToolCall, CONSECUTIVE_DENY_LIMIT } from "../permission-policy.js";
import { DenyCircuitBreaker } from "../rpc-channel.js";
import { BackgroundTasks } from "./background-tasks.js";
import { executorFailure, isRelayedToolUpdate } from "./quirks.js";
import { Recovery, type RecoveryOptions } from "./recovery.js";

interface Turn {
  id: string; text: string; count: number; failed?: boolean; cancelled?: "user" | "internal";
  active: Set<string>; overflow?: boolean; recovery?: Recovery;
  denies: DenyCircuitBreaker; abort?: () => void;
}
type Prompt = AgentBackend["prompt"];
type Review = NonNullable<AgentBackend["reviewPermission"]>;

/** State is transport-local: provider changes and isolated clients may reuse session and RPC ids. */
export class AgySessions {
  readonly tasks = new Map<string, BackgroundTasks>();
  readonly turns = new Map<string, Turn>();
  private grants = new Map<string, Set<string>>();
  private pending = new Map<RpcId, { id: string; request?: PermissionRequest; key?: string; turn?: Turn }>();
  constructor(private backend: AgentBackend, private notice: BackendNotice, private config: RecoveryOptions = {}, private cancelWire = (id: string) => backend.cancel(id)) {}
  hasBackgroundWork = (id: string, persistent = false) => {
    const t = this.tasks.get(id);
    return !!(persistent ? t?.counts().transport : t?.size);
  };
  clear(id?: string) {
    if (id === undefined) {
      for (const turn of this.turns.values()) turn.recovery?.stop();
      this.turns.clear(); this.tasks.clear(); this.pending.clear(); this.grants.clear();
    } else {
      this.turns.get(id)?.recovery?.stop();
      this.turns.delete(id); this.tasks.delete(id); this.grants.delete(id);
      for (const [rpc, item] of this.pending) if (item.id === id) this.pending.delete(rpc);
    }
  }
  modeChanged(id: string) { this.grants.delete(id); this.turns.get(id)?.denies.reset(); }
  update(id: string, update: SessionUpdate) {
    if (isRelayedToolUpdate(update)) return false;
    const turn = this.turns.get(id);
    turn?.recovery?.touch();
    if (update.sessionUpdate === "agent_message_chunk" && turn) {
      const content = update.content as { text?: unknown; type?: unknown } | undefined;
      if (content?.type === "text" && typeof content.text === "string")
        turn.text += content.text.slice(0, 512 * 1024 - turn.text.length);
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.tasks.get(id)?.update(update, turn?.id);
      if (turn && update.toolCallId) {
        if (["completed", "failed", "cancelled", "canceled"].includes(String(update.status))) turn.active.delete(update.toolCallId);
        else if (turn.active.size < 2048) turn.active.add(update.toolCallId);
        else turn.overflow = true;
      }
    }
    return true;
  }
  question(id: string, rpc: RpcId) { this.pending.set(rpc, { id }); this.turns.get(id)?.recovery?.touch(); }
  answered(rpc: RpcId) {
    const p = this.pending.get(rpc); this.pending.delete(rpc);
    if (p) this.turns.get(p.id)?.recovery?.touch();
    return p;
  }
  reviewPermission: Review = (req, context) => {
    const id = req.sessionId, turn = this.turns.get(id);
    const rule = classifyAcpPermissionToolCall(req.toolCall);
    const raw = req.toolCall.rawInput as Record<string, unknown> | undefined;
    const capture = rule.reason === "brain_knowledge_capture";
    if (context.plan && (capture || raw?.ServerName === "wanda-brain" && raw.ToolName === "knowledge_capture")) return { deny: true };
    const write = rule.reason === "brain_memory_write", onceOnly = rule.sensitive || write || capture;
    const key = !context.background && !context.plan && !onceOnly ? rule.sessionKey : undefined;
    const allow = !rule.sensitive && (key && this.grants.get(id)?.has(key) ||
      context.relaxed && rule.relaxedAutoApprove && (!write || context.memory) && (!capture || context.knowledge) &&
      (!context.plan || rule.readOnlySafe));
    this.pending.set(req.rpcId, { id, turn, request: req, key });
    turn?.recovery?.touch();
    return { allow: !!allow, onceOnly, sessionGrantKey: key };
  };
  decision(rpc: RpcId, outcome: PermissionOutcome, sessionGrant?: boolean) {
    const p = this.answered(rpc);
    if (!p?.request || outcome.outcome !== "selected" || !p.turn || p.turn !== this.turns.get(p.id)) return;
    const { id, turn, request, key } = p;
    const option = request.options.find(o => o.optionId === outcome.optionId);
    if (option?.kind === "allow_once" || option?.kind === "allow_always") {
      turn.denies.reset();
      this.tasks.get(id)?.update(request.toolCall, turn.id);
      if (sessionGrant && key && option.kind === "allow_once") {
        const grants = this.grants.get(id) ?? new Set();
        grants.add(key); this.grants.set(id, grants);
      }
    } else if ((option?.kind === "reject_once" || option?.kind === "reject_always") && turn.denies.deny()) {
      turn.denies.reset(); turn.abort?.();
      this.notice(id, "permissionCircuitBreak", { count: CONSECUTIVE_DENY_LIMIT });
      return () => {
        if (this.turns.get(id) === turn && !turn.cancelled)
          void this.backend.cancel(id).catch(() => this.backend.forceReset("cancel_failed")).catch(() => {});
      };
    }
  }
  cancel(id: string, user = false) {
    const turn = this.turns.get(id);
    if (turn) { turn.cancelled ??= user ? "user" : "internal"; turn.recovery?.stop(); }
  }
  prompt(send: Prompt, ...args: Parameters<Prompt>): ReturnType<Prompt> {
    const [id, , options] = args, first = send(...args);
    const turn: Turn = this.turns.get(id) ?? { id: String(first.rpcId), text: "", count: 0,
      active: new Set(), denies: new DenyCircuitBreaker() };
    turn.abort = options?.onPermissionAbort;
    turn.denies.reset();
    const tasks = this.tasks.get(id) ?? new BackgroundTasks();
    if (!turn.count++) { this.turns.set(id, turn); this.tasks.set(id, tasks); tasks.startTurn(turn.id); }
    else turn.recovery?.stop();
    let pending = first.promise;
    const input = options?.superseded;
    if (this.config.stallRecoveryEnabled && turn.count === 1 && !options?.signal && !input?.aborted) {
      const recovery = turn.recovery = new Recovery({
        sessionId: id, notice: this.notice,
        busy: () => !!(turn.active.size || turn.overflow || tasks.size || [...this.pending.values()].some(p => p.id === id)),
        cancel: () => this.cancelWire(id),
        reset: reason => { void this.backend.forceReset(reason).catch(() => {}); },
      }, this.config);
      input?.addEventListener("abort", recovery.stop, { once: true });
      pending = recovery.run(pending, content => send(id, content).promise)
        .finally(() => input?.removeEventListener("abort", recovery.stop));
    }
    const promise = pending.then(result => {
      const failure = result.stopReason === "end_turn" && executorFailure(turn.text);
      if (failure) throw new BackendRpcError(-32000, failure === "authentication_required" ? "unknown" : failure, failure === "authentication_required");
      if (result.interrupted || (turn.cancelled ? turn.cancelled !== "user" || result.stopReason !== "cancelled" : result.stopReason !== "end_turn"))
        turn.failed = true;
      return result;
    }).catch(error => { turn.failed = true; throw error; }).finally(() => {
      if (--turn.count || this.turns.get(id) !== turn) return;
      if (!turn.failed) tasks.endTurn(turn.id);
      this.turns.delete(id);
    });
    return { rpcId: first.rpcId, promise };
  }
}
