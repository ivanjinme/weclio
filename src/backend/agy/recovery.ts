import { DeliveryError } from "../stdio-process.js";
import { BackendRpcError, type BackendNotice, type PromptResult } from "../types.js";

export interface RecoveryOptions {
  cancelTimeoutMs?: number; stallRecoveryEnabled?: boolean; stallTimeoutMs?: number; stallMaxRetries?: number; stallBackoffBaseMs?: number;
}
export function continuationPrompt(seconds: number): string {
  return `[System Auto-Recovery] The previous upstream streaming response was silent for over ${seconds}s, so the stalled connection was automatically canceled. Strictly continue remaining steps based on existing tool outputs and current disk state—do not repeat completed writes, commands, or external actions. Verify any uncertain side effects first, ask the user if unsure, and do not retry blindly; if the task is already complete, report the result directly. Continue in the same language as the conversation. Before continuing or if context is getting long, first persist any important settled facts, user preferences, or durable decisions via memory_write (or note a brief proposal if approval is needed) so they are not lost if context compacts.`;
}

interface Ports {
  busy(): boolean;
  cancel(): Promise<void>;
  reset(reason: string): void;
  notice: BackendNotice;
  sessionId: string;
}

/** A single logical prompt may span several wire RPCs. Only clean wire cancellation can authorize another. */
export class Recovery {
  private timer?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private wake?: () => void;
  private stopped = false;
  private cancelling = false;
  private attempts = 0;
  private last = Date.now();
  private activity = this.last;
  private timeout: number;
  private max: number;
  constructor(private port: Ports, private options: RecoveryOptions) {
    this.timeout = options.stallTimeoutMs ?? 300_000;
    this.max = options.stallMaxRetries ?? 3;
  }
  touch() { this.activity = Date.now(); }
  private report(code: Parameters<BackendNotice>[1], attempt = this.attempts) {
    this.port.notice(this.port.sessionId, code, { attempt, max: this.max, seconds: this.timeout / 1000 });
  }
  stop = () => {
    this.stopped = true;
    clearInterval(this.timer);
    this.wake?.();
  };
  tick(now = Date.now()) {
    const jump = now - this.last;
    this.last = now;
    if (jump > 5000 || jump < 0) this.activity = now;
    if (this.stopped || this.cancelling || this.wake || now - this.activity < this.timeout || this.port.busy()) return;
    clearInterval(this.timer);
    const retry = this.attempts < this.max;
    this.report(!this.max ? "stallCancelOnly" : retry ? "stallRecovering" : "stallExhausted", this.attempts + Number(retry));
    if (this.stopped || this.port.busy()) return;
    this.cancelling = true;
    this.watchdog = setTimeout(() => this.port.reset("cancel_timeout"), this.options.cancelTimeoutMs ?? 5000);
    this.watchdog.unref();
    void this.port.cancel().catch(() => { if (this.cancelling) this.port.reset("cancel_failed"); });
  }
  async run(first: Promise<PromptResult>, resume: (content: string) => Promise<PromptResult>) {
    let pending = first;
    try {
      for (;;) {
        if (!this.stopped) {
          this.last = this.activity = Date.now();
          this.timer = setInterval(() => this.tick(), Math.min(250, this.timeout));
          this.timer.unref();
        }
        const result = await pending;
        clearInterval(this.timer); clearTimeout(this.watchdog);
        if (!this.cancelling) return result;
        this.cancelling = false;
        if (this.stopped || result.stopReason !== "cancelled" || this.port.busy()) {
          this.report("stallAborted"); return { ...result, interrupted: true };
        }
        if (this.attempts >= this.max) return { ...result, interrupted: true };
        const delay = Math.min(60000, (this.options.stallBackoffBaseMs ?? 2000) * 2 ** this.attempts++);
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, delay);
          timer.unref();
          this.wake = () => { clearTimeout(timer); resolve(); };
        });
        this.wake = undefined;
        if (!this.stopped && !this.port.busy()) this.report("stallContinuing");
        if (this.stopped || this.port.busy()) { this.report("stallAborted"); return { ...result, interrupted: true }; }
        pending = resume(continuationPrompt(this.timeout / 1000));
      }
    } catch (error) {
      if (this.cancelling || this.attempts) {
        this.report("stallAborted");
        // A locally withdrawn first prompt never reached the backend. Preserve
        // that delivery verdict; only a remote cancelled result can resume.
        if (!this.attempts && error instanceof DeliveryError && !error.sent) throw error;
        const failure = error instanceof BackendRpcError ? error : new BackendRpcError(-32000);
        failure.interrupted = true; throw failure;
      }
      throw error;
    } finally {
      this.cancelling = false;
      clearTimeout(this.watchdog); this.stop();
    }
  }
}
