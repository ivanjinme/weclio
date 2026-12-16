import type { BackendCapabilities, BackendNotice, AcpCallOptions, SessionUpdate, PermissionRequest, ElicitationRequest, RpcId } from "./types.js";
import { CapabilityPolicyError, serializeCapabilityPolicy, validateCapabilityPolicy, type CapabilityBackendKind,
  type CapabilityPolicy, type NormalizedCapabilityPolicy } from "../policy/capability-policy.js";
import { CONSECUTIVE_DENY_LIMIT } from "../policy/permission-policy.js";
import { DeliveryError } from "./stdio-process.js";

export class DenyCircuitBreaker {
  private count = 0;
  reset() { this.count = 0; }
  deny() { return ++this.count >= CONSECUTIVE_DENY_LIMIT; }
}

function listen<T>(set: Set<T>, fn: T) { set.add(fn); return () => { set.delete(fn); }; }
export abstract class BackendEvents {
  abstract readonly capabilities: BackendCapabilities;
  private policy?: NormalizedCapabilityPolicy;
  private policyLocked = false;
  protected constructor(policyBackend: CapabilityBackendKind, policy?: CapabilityPolicy) {
    this.policy = validateCapabilityPolicy(policyBackend, policy);
  }
  get capabilityPolicy() { return this.policy; }
  // Manager-only configuration must precede the first connection. Never
  // replace a client's existing constraints, including across reconnects.
  configureCapabilityPolicy(policy: CapabilityPolicy): void {
    const next = validateCapabilityPolicy(this.capabilities, policy);
    if ((this.policy || this.policyLocked) && serializeCapabilityPolicy(next) !== serializeCapabilityPolicy(this.policy))
      throw new CapabilityPolicyError("invalid_policy");
    this.policy = next;
  }
  protected checkCapabilityPolicy(): void {
    validateCapabilityPolicy(this.capabilities, this.policy);
    this.policyLocked = true;
  }
  protected notices = new Set<BackendNotice>();
  onNotice(fn: BackendNotice) { return listen(this.notices, fn); }
  protected updates = new Set<(id: string, update: SessionUpdate) => void>();
  protected permissions = new Set<(req: PermissionRequest) => void>();
  protected questions = new Set<(req: ElicitationRequest) => void>();
  protected withdrawals = new Set<(id: string, rpcId: RpcId) => void>();
  protected disconnects = new Set<(reason: string, id?: string) => void>();
  onSessionUpdate(fn: (id: string, update: SessionUpdate) => void) { return listen(this.updates, fn); }
  onPermissionRequest(fn: (req: PermissionRequest) => void) { return listen(this.permissions, fn); }
  onElicitationRequest(fn: (req: ElicitationRequest) => void) { return listen(this.questions, fn); }
  onRequestCancelled(fn: (id: string, rpcId: RpcId) => void) { return listen(this.withdrawals, fn); }
  onDisconnect(fn: (reason: string, id?: string) => void) { return listen(this.disconnects, fn); }
}

export const MAX_LATE_HANDLERS = 256;
interface Pending {
  queuedFor?: string; sent: boolean; finish(value?: unknown, error?: Error, raw?: string): void;
}
type CallOptions = AcpCallOptions & {
  id?: number; accept?: (value: unknown) => void; mapError?: (error: string) => unknown;
  queuedFor?: string; resetOnAbort?: boolean; sleepAware?: boolean; unref?: boolean;
};

/** The wire adapter owns frame shapes. Accept synchronously so the next frame can observe the result. */
export class RpcChannel {
  private sequence = 0;
  readonly pending = new Map<RpcId, Pending>();
  readonly lateHandlers = new Map<RpcId, (value: unknown) => void>();
  private reservedLateSlots = 0;
  constructor(private reset: (reason: string) => void, private limit = 256) {}
  request(send: (id: number, markSent: () => boolean) => void | Promise<void>, options: CallOptions = {}) {
    const rpcId = options.id ?? ++this.sequence, { signal, onLateResult, timeoutMs = 30000 } = options;
    const promise = new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) return reject(new DeliveryError(false, "rpc_aborted"));
      if (onLateResult && this.lateHandlers.size + this.reservedLateSlots >= MAX_LATE_HANDLERS)
        return reject(new DeliveryError(false, "late_cleanup_capacity_exceeded"));
      if (this.pending.size >= this.limit || this.pending.has(rpcId)) return reject(new DeliveryError(false, "backend_unavailable"));
      let timer: NodeJS.Timeout | undefined;
      const entry: Pending = { queuedFor: options.queuedFor, sent: false, finish: (value, error, raw) => {
        if (!this.pending.delete(rpcId)) return;
        clearTimeout(timer); signal?.removeEventListener("abort", abort);
        if (onLateResult) this.reservedLateSlots--;
        try {
          if (error) {
            const mapped = raw === undefined ? undefined : options.mapError?.(raw);
            return mapped === undefined ? reject(error) : resolve(mapped);
          }
          options.accept?.(value); resolve(value);
        } catch { reject(new DeliveryError(true, "invalid_protocol")); this.reset("invalid_protocol"); }
      } };
      const abandon = (reason: string, reset: boolean) => {
        if (!this.pending.has(rpcId)) return;
        if (entry.sent && onLateResult) this.lateHandlers.set(rpcId, onLateResult);
        entry.finish(undefined, new DeliveryError(entry.sent, reason));
        if (entry.sent && reset) this.reset(reason);
      };
      const abort = () => abandon("rpc_aborted", !!options.resetOnAbort);
      this.pending.set(rpcId, entry);
      if (onLateResult) this.reservedLateSlots++;
      signal?.addEventListener("abort", abort, { once: true });
      if (timeoutMs > 0) {
        const timeout = () => abandon("rpc_timeout", options.resetOnTimeout !== false);
        if (options.sleepAware) {
          let last = Date.now(), deadline = last + timeoutMs;
          timer = setInterval(() => {
            const now = Date.now();
            if (now - last > 5000 || now < last) deadline = now + timeoutMs;
            last = now;
            if (now >= deadline) timeout();
          }, Math.min(timeoutMs, 250));
        } else timer = setTimeout(timeout, timeoutMs);
        if (options.unref) timer.unref();
      }
      const fail = (error: Error) => {
        if (this.pending.get(rpcId) !== entry) return;
        entry.finish(undefined, error);
        if (entry.sent) this.reset("backend_pipe_failed");
      };
      try { send(rpcId, () => this.pending.get(rpcId) === entry && (entry.sent = true))?.catch(fail); }
      catch (error) { fail(error as Error); }
    });
    return { rpcId, promise };
  }
  accept(id: RpcId, value?: unknown, error?: Error, raw?: string) {
    const entry = this.pending.get(id);
    if (entry) { entry.finish(value, error, raw); return true; }
    const late = this.lateHandlers.get(id);
    if (!late) return false;
    this.lateHandlers.delete(id);
    if (!error) try { late(value); } catch { /* already abandoned */ }
    return true;
  }
  withdrawQueued(session: string) {
    for (const p of this.pending.values()) if (!p.sent && p.queuedFor === session)
      p.finish(undefined, new DeliveryError(false, "rpc_aborted"));
  }
  rejectAll(reason: string) {
    this.lateHandlers.clear();
    for (const p of this.pending.values()) p.finish(undefined, new DeliveryError(p.sent, reason));
  }
}
