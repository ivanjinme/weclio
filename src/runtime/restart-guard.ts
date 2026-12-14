import { localFileReason, reportLocalDiagnostic } from "../core/diagnostics.js";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { PrivateJsonStore, type FileIO } from "../core/safe-fs.js";
import { log } from "../logger.js";
import { getOwnProcessFingerprint } from "../core/process-fingerprint.js";

export const RESTART_WINDOW_MS = 300_000;
export const RESTART_THRESHOLD = 3;
export const RESTART_TRIPPED_MESSAGE = "Restart circuit breaker tripped (3 abnormal restarts within 5 minutes); inspect logs then run start/restart to resume";
const timestamp = z.iso.datetime({ precision: 3 });
const schema = z.strictObject({
  version: z.literal(1), failures: z.array(timestamp).max(100), trippedAt: timestamp.optional(),
  lastStart: z.strictObject({ pid: z.int().positive(), startTime: z.string().min(1).max(256).optional(), startedAt: timestamp }).optional(),
});
export type RestartGuardState = z.infer<typeof schema>;
export type RestartGuardIO = FileIO;
type GuardEvent = "restart_guard_state_invalid" | "restart_circuit_open";
export interface RestartGuardOptions {
  fs?: RestartGuardIO; now?: () => number; log?: (event: GuardEvent) => void;
  fingerprint?: () => { pid: number; startTime?: string };
}
export const restartGuardPath = (file: string) => resolve(dirname(file), "restart-guard.json");

export class RestartGuard {
  readonly path: string;
  invalid = false;
  constructor(file: string, private options: RestartGuardOptions = {}) { this.path = restartGuardPath(file); }
  private emit(event: GuardEvent) { (this.options.log ?? log)(event); }
  private access(update?: (s: RestartGuardState) => RestartGuardState, create = true): RestartGuardState | undefined {
    if (this.invalid) return;
    try {
      const store = new PrivateJsonStore(this.path, schema, 32 * 1024, { io: this.options.fs });
      const state = store.read();
      const current = state ?? { version: 1, failures: [] };
      if (!update || (!create && !state)) return current;
      const next = update(current);
      return next === current ? current : store.write(next).value;
    } catch (error) {
      this.invalid = true;
      this.emit("restart_guard_state_invalid");
      reportLocalDiagnostic("restart guard", error instanceof z.ZodError ? "invalid schema" : localFileReason(error));
    }
  }
  inspect() { return this.access(); }
  begin(): boolean {
    const state = this.access(s => {
      if (s.trippedAt) return s;
      const fingerprint = this.options.fingerprint?.() ?? getOwnProcessFingerprint() ?? { pid: process.pid };
      return { ...s, lastStart: { ...fingerprint, startedAt: new Date((this.options.now ?? Date.now)()).toISOString() } };
    });
    if (state?.trippedAt) { this.emit("restart_circuit_open"); return false; }
    return true;
  }
  failure(): 0 | 1 {
    const now = (this.options.now ?? Date.now)(), stamp = new Date(now).toISOString();
    const state = this.access(s => {
      const failures = s.failures.filter(t => Date.parse(t) <= now && Date.parse(t) >= now - RESTART_WINDOW_MS);
      failures.push(stamp);
      return { ...s, failures, trippedAt: failures.length >= RESTART_THRESHOLD ? stamp : s.trippedAt };
    });
    if (state?.trippedAt) { this.emit("restart_circuit_open"); return 0; }
    return 1;
  }
  reset() { return !!this.access(s => ({ version: 1, failures: [], lastStart: s.lastStart }), false); }
}
