export interface WatchOptions {
  cancelTimeoutMs?: number; quietNoticeMs?: number; now?: () => number;
  onTimeout: (sessionId: string) => void; onQuiet?: (sessionId: string) => void;
}
interface Entry { activity: number; cancelAt?: number; busy: boolean; quietSent: boolean }
export class Watch {
  private entries = new Map<string, Entry>();
  private lastTick: number;
  private timer?: ReturnType<typeof setInterval>;
  private now: () => number;
  constructor(private options: WatchOptions) {
    this.now = options.now ?? Date.now;
    this.lastTick = this.now();
  }
  start(): void {
    if (!this.timer) {
      this.lastTick = this.now();
      this.timer = setInterval(() => this.tick(), 250).unref();
    }
  }
  track(id: string): void {
    if (!this.entries.size) this.start();
    this.entries.set(id, { activity: this.now(), busy: false, quietSent: false });
  }
  activity(id: string, busy = false): void {
    const entry = this.entries.get(id);
    if (entry) { entry.activity = this.now(); entry.busy = busy; entry.quietSent = false; }
  }
  setBusy(id: string, busy: boolean): void { const e = this.entries.get(id); if (e) e.busy = busy; }
  cancel(id: string): void {
    const entry = this.entries.get(id);
    if (entry && entry.cancelAt === undefined) entry.cancelAt = this.now();
  }
  finish(id: string): void { this.entries.delete(id); if (!this.entries.size) this.dispose(); }
  tick(): void {
    const now = this.now(), jump = now - this.lastTick;
    this.lastTick = now;
    if (jump > 5000 || jump < 0) {
      for (const e of this.entries.values()) {
        e.activity = now;
        if (e.cancelAt !== undefined) e.cancelAt = now;
      }
      return;
    }
    for (const [id, e] of this.entries) {
      if (e.cancelAt !== undefined && now - e.cancelAt >= (this.options.cancelTimeoutMs ?? 5000)) {
        this.finish(id); this.options.onTimeout(id); continue;
      }
      if (e.cancelAt === undefined && !e.busy && !e.quietSent &&
        (this.options.quietNoticeMs ?? 0) > 0 && now - e.activity >= this.options.quietNoticeMs!) {
        e.quietSent = true; this.options.onQuiet?.(id);
      }
    }
  }
  dispose(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.entries.clear(); }
}
