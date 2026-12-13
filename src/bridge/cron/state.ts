import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath } from "../../path-utils.js";
import { log } from "../../logger.js";
import { fail, readSafe, writePrivateJson } from "../secure-json-file.js";
import { CommitUncertainError, optionalStat } from "../safe-io.js";
import type { CronKvCommitError } from "./kv.js";
import { idSchema, timestamp, type CronJob, type CronExecStatus, type CronDeliveryStatus, type CronRunStatus } from "./definition.js";

export const MAX_CRON_STATE_BYTES = 512 * 1024;
export const MAX_RECENT_SLOTS = 240;
const SLOT_PROTECTION_MS = 180 * 60000;
export const CRON_STATE_FILENAME = "cron-state.json";
export interface CronJobState {
  lastRunId?: string; lastExecStatus?: CronExecStatus; lastDeliveryStatus?: CronDeliveryStatus; lastDeliveryAt?: string;
  lastRunAt?: string; lastFinishedAt?: string; lastDurationMs?: number; lastStatus?: CronRunStatus;
  lastTriggeredSlot?: string; atCompletedAt?: string; atCompletedValue?: string;
  approvedDigest?: string; approvedTarget?: string; lastTarget?: string; lastExecutionDigest?: string; recentSlots?: string[]; incident?: CronIncident;
  lastKvError?: CronKvCommitError; lastKvErrorAt?: string;
}
function cronHash(cron: string): string { return createHash("sha256").update(cron).digest("hex").slice(0, 8); }
export function cronSlot(job: CronJob, slot: string): string { return `${job.timezone ?? "local"}|${cronHash(job.cron!)}|${slot}`; }
export function slotIdentity(value: string): string { return value.replace(/^\d+:/, ""); }
export function protectedSlots(state: CronJobState, nowMs: number): string[] {
  return (state.recentSlots ?? []).map(value => {
    if (/^\d+:/.test(value)) return value;
    // Migrate legacy slots conservatively; never discard a live rollback guard on upgrade.
    const [tz, cron, slot] = value.split("|");
    const accepted = state.lastRunAt ? Date.parse(state.lastRunAt) : nowMs;
    return `${Math.floor(accepted / 60000)}:${tz}|${cronHash(cron!)}|${slot}`;
  }).filter(value => Number(value.slice(0, value.indexOf(":"))) * 60000 >= Math.floor(nowMs / 60000) * 60000 - SLOT_PROTECTION_MS);
}
const incidentSchema = z.object({
  incidentId: z.string().regex(/^[a-f0-9]{16}$/).optional(), // Absent on legacy v1 incidents.
  executionDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  signature: z.string().regex(/^[a-z0-9:_-]{1,64}$/).refine(value => !/\s/.test(value)), firstSeenAt: timestamp, lastSeenAt: timestamp,
  count: z.number().int().positive().safe(), acked: z.boolean(), lastNotifiedAt: timestamp.optional(),
}).strict();
const quotaBackoffSchema = z.object({
  until: timestamp, reason: z.enum(["rate_limited", "overloaded"]),
  consecutive: z.number().int().positive().safe(), updatedAt: timestamp,
}).strict();
export type CronIncident = z.infer<typeof incidentSchema>;
export type CronQuotaBackoff = z.infer<typeof quotaBackoffSchema>;
const targetKey = z.string().regex(/^(?:agy:(?:subscription|gemini_api)|(?:claude|codex):subscription|pi:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})$/);
const jobStateSchema = z.object({
  approvedTarget: targetKey.optional(), lastTarget: targetKey.optional(), lastExecutionDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  incident: incidentSchema.optional(),
  lastKvError: z.enum(["budget", "invalid", "state_invalid"]).optional(), lastKvErrorAt: timestamp.optional(),
  lastRunId: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  lastExecStatus: z.enum(["ok", "silent", "error", "timeout", "cancelled"]).optional(),
  lastDeliveryStatus: z.enum(["pending", "delivering", "delivered", "silent", "failed", "uncertain", "topic_not_found", "cancelled"]).optional(),
  lastDeliveryAt: timestamp.optional(),
  lastRunAt: timestamp.optional(), lastFinishedAt: timestamp.optional(), lastDurationMs: z.number().nonnegative().finite().optional(),
  lastStatus: z.enum(["ok", "silent", "error", "timeout", "cancelled", "topic_not_found"]).optional(),
  lastTriggeredSlot: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/).optional(), atCompletedAt: timestamp.optional(),
  atCompletedValue: timestamp.optional(), approvedDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  recentSlots: z.array(z.string().max(512).regex(/^[^|\r\n]+\|[^|\r\n]+\|\d{4}-\d\d-\d\dT\d\d:\d\d$/)).max(MAX_RECENT_SLOTS).optional(),
}).strict();
const stateSchema = z.object({ version: z.literal(1), jobs: z.record(idSchema, jobStateSchema), quotaBackoff: quotaBackoffSchema.optional(),
  quotaBackoffs: z.record(targetKey, quotaBackoffSchema).optional(),
}).strict();
/** Missing state is empty. Invalid state is never mistaken for no approvals. */
export function readCronStateSnapshot(stateFile: string): z.infer<typeof stateSchema> {
  const file = resolve(dirname(stateFile), CRON_STATE_FILENAME);
  if (canonicalPath(file) === canonicalPath(stateFile)) fail();
  if (!optionalStat(file)) return { version: 1, jobs: Object.create(null) };
  return stateSchema.parse(JSON.parse(readSafe(file, MAX_CRON_STATE_BYTES).data.toString("utf8")));
}

export class CronStateStore {
  readonly file: string;
  private jobs: Record<string, CronJobState> = Object.create(null);
  private backoffs = new Map<string, CronQuotaBackoff>();
  private writable = true;
  private uncertain = false;
  private activeIds?: Set<string>;
  private nowMs = Date.now();
  isWritable(): boolean { return this.writable; }
  constructor(stateFile: string, private defaultKey: string | null = "agy:subscription") {
    this.file = resolve(dirname(stateFile), CRON_STATE_FILENAME);
    try {
      const parsed = readCronStateSnapshot(stateFile);
      this.jobs = parsed.jobs;
      this.backoffs = new Map(Object.entries(parsed.quotaBackoffs ?? {}));
      // The old singleton was the process subscription, never the foreground API.
      // Import once; the next durable write pins it to that identity.
      if (parsed.quotaBackoff && this.defaultKey && !this.backoffs.has(this.defaultKey)) this.backoffs.set(this.defaultKey, parsed.quotaBackoff);
    } catch { this.writable = false; log("cron_state_invalid"); }
  }
  get(id: string): CronJobState {
    const state = Object.hasOwn(this.jobs, id) ? this.jobs[id]! : {};
    return structuredClone(state);
  }
  getQuotaBackoff(key = this.defaultKey): CronQuotaBackoff | undefined {
    if (!key) return undefined;
    const backoff = this.backoffs.get(key);
    return backoff && { ...backoff };
  }
  quotaBackoffs(): Array<[string, CronQuotaBackoff]> {
    return Array.from(this.backoffs, ([key, backoff]) => [key, { ...backoff }]);
  }
  setQuotaBackoff(backoff: CronQuotaBackoff | undefined, key = this.defaultKey): boolean {
    if (!this.writable || !key || !targetKey.safeParse(key).success) return false;
    const parsed = quotaBackoffSchema.optional().safeParse(backoff);
    if (!parsed.success) return false;
    const previous = this.backoffs.get(key);
    if (parsed.data) this.backoffs.set(key, parsed.data);
    else this.backoffs.delete(key);
    if (this.persist()) return true;
    if (this.uncertain) return false;
    if (previous) this.backoffs.set(key, previous);
    else this.backoffs.delete(key);
    return false;
  }
  clearIncident(id: string): boolean { return !this.get(id).incident || this.set(id, { incident: undefined }); }
  ackIncident(id: string): boolean {
    const incident = this.get(id).incident;
    if (!incident || !this.writable) return false;
    const previous = this.jobs;
    if (!this.set(id, { incident: { ...incident, acked: true } })) {
      if (!this.uncertain) this.jobs = previous;
      return false;
    }
    log("cron_incident_acked"); return true;
  }
  prune(activeIds: Set<string>, nowMs: number): void {
    if (this.uncertain) return;
    this.activeIds = new Set(activeIds); this.nowMs = nowMs;
    let changed = false;
    for (const id of Object.keys(this.jobs)) {
      if (!activeIds.has(id)) { delete this.jobs[id]; changed = true; continue; }
      const state = this.jobs[id]!;
      if (state.recentSlots) {
        const slots = protectedSlots(state, nowMs);
        if (JSON.stringify(slots) !== JSON.stringify(state.recentSlots)) { state.recentSlots = slots; changed = true; }
      }
    }
    if (changed) this.persist();
  }
  set(id: string, patch: CronJobState): boolean {
    if (this.uncertain || (this.activeIds && !this.activeIds.has(id))) return false;
    // A published but uncertain digest remains visible; scheduler authorization also requires isWritable().
    if (patch.approvedDigest !== undefined && !this.writable) return false;
    const previous = this.jobs;
    try {
      idSchema.parse(id);
      const next = { ...this.get(id), ...patch };
      if (next.recentSlots) next.recentSlots = protectedSlots(next, this.nowMs);
      this.jobs = { ...this.jobs, [id]: jobStateSchema.parse(next) };
    } catch { this.writable = false; log("cron_state_invalid"); return false; }
    const saved = this.persist();
    if (!saved && !this.uncertain && patch.approvedDigest !== undefined) this.jobs = previous;
    return saved;
  }
  private persist(): boolean {
    if (!this.writable) return false;
    try {
      // Prune first; never write bytes that a fresh process would refuse to read.
      if (this.activeIds) for (const id of Object.keys(this.jobs)) if (!this.activeIds.has(id)) delete this.jobs[id];
      for (const state of Object.values(this.jobs)) if (state.recentSlots) state.recentSlots = protectedSlots(state, this.nowMs);
      const next = stateSchema.parse({ version: 1, jobs: this.jobs, quotaBackoffs: this.backoffs.size ? Object.fromEntries(this.backoffs) : undefined });
      const data = JSON.stringify(next, null, 2) + "\n";
      // Protected slots are authorization-adjacent safety state: fail closed, never trim to fit.
      if (Buffer.byteLength(data) > MAX_CRON_STATE_BYTES) fail();
      // Refuse to overwrite state corrupted or replaced since construction.
      const current = optionalStat(this.file) ? readSafe(this.file, MAX_CRON_STATE_BYTES) : undefined;
      if (current) stateSchema.parse(JSON.parse(current.data.toString("utf8")));
      writePrivateJson(this.file, data, { stat: current?.stat });
      return true;
    } catch (error) {
      this.writable = false;
      this.uncertain = error instanceof CommitUncertainError;
      log(this.uncertain ? "state_commit_uncertain" : "cron_state_invalid");
      return false;
    }
  }
}
