import { randomBytes } from "node:crypto";
import { validateCwd, type Config } from "../../config.js";
import { log } from "../../logger.js";
import { extractOutboundFiles } from "../outbound-files.js";
import { CronKvStore, applyCronKvPatch, type CronKvPatch, type CronKvCommitError } from "./kv.js";
import { CronOutputStore } from "./outputs.js";
import { CronBroadcastStore } from "./broadcasts.js";
import { runCronPreflight } from "./preflight.js";
import { matchesCron, nextCronRun, parseCronExpression, slotKeyAt } from "./expr.js";
import { readCronDeliverySnapshot, CronDeliveryStore, createPendingDelivery, deliverySummary, MAX_AUTO_DELIVERY_RETRIES, AUTO_DELIVERY_RETRY_BACKOFF_MS, type PendingCronDelivery, type PendingCronDeliverySummary } from "./delivery.js";
import type { OutboundFileRequest } from "../outbound-files.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../session/manager.js";

import { DEFAULT_BACKEND, type AgentBackendKind } from "../../backend/types.js";
import { jobDigest, legacyJobDigest, piDefaultProvider, quotaKey, type CronDefaults, type CronJob, type CronRunStatus } from "./definition.js";
import { readSchedulesSnapshot, type CronOptions, SchedulesStore, type SchedulesResult } from "./schedules-store.js";
import { readCronStateSnapshot, CronStateStore, cronSlot, slotIdentity, protectedSlots, type CronJobState, type CronIncident, type CronQuotaBackoff } from "./state.js";

export { MAX_CRON_JOBS, jobDigest, legacyJobDigest, normalizeCronExecution, type CronJob, type CronExecStatus, type CronDeliveryStatus, type CronRunStatus } from "./definition.js";
export { SchedulesStore, SCHEDULES_FILENAME, MAX_SCHEDULES_BYTES, type CronOptions, type SchedulesResult } from "./schedules-store.js";
export { CronStateStore, MAX_CRON_STATE_BYTES, MAX_RECENT_SLOTS, CRON_STATE_FILENAME, type CronJobState, type CronIncident, type CronQuotaBackoff } from "./state.js";
export const AT_MISFIRE_GRACE_MS = 5 * 60 * 1000;
function matchesApproval(job: CronJob, state: CronJobState, digest: string): boolean {
  // Even a matching historical v2 digest with provider:null is not authorization.
  if (!state.approvedDigest || (!job.preflight?.noAgent && !quotaKey(job))) return false;
  if (state.approvedTarget) return state.approvedTarget === quotaKey(job) && state.approvedDigest === digest;
  if (job.preflight?.noAgent) return state.approvedDigest === digest;
  return !!job.approvalScope && job.approvalScope === job.backend && job.provider === "subscription" &&
    !job.backendDefaults && state.approvedDigest === legacyJobDigest(job);
}

/** Cross-process observation only. Do not instantiate a scheduler or a recovering store here. */
export function readCronSnapshot(options: CronOptions & CronDefaults, now = Date.now()) {
  const schedules = readSchedulesSnapshot(options, options);
  if (schedules.kind === "invalid") return schedules;
  const { jobs } = readCronStateSnapshot(options.stateFile);
  const deliveries = readCronDeliverySnapshot(options.stateFile);
  return { kind: "ok" as const, jobs: schedules.config.jobs.map(job => {
    const state = Object.hasOwn(jobs, job.id) ? jobs[job.id]! : {};
    const record = Object.hasOwn(deliveries, job.id) ? deliveries[job.id] : undefined;
    const digest = jobDigest(job);
    return {
      id: job.id, chatId: job.chatId,
      pendingApproval: job.enabled && !matchesApproval(job, state, digest),
      incident: !!state.incident && !state.incident.acked && state.incident.executionDigest === digest,
      deliveryStatus: record && record.chatId === job.chatId && record.threadId === job.threadId &&
        Date.parse(record.expiresAt) > now ? record.deliveryStatus : undefined,
    };
  }) };
}

export interface CronJobView extends CronJob, CronJobState {
  kvKeyCount: number; pendingDelivery?: PendingCronDeliverySummary; approved: boolean; pendingApproval: boolean;
  running: boolean; queued: boolean; nextRunAt?: string; expired: boolean; completed: boolean;
  activeKind?: "running" | "delivering" | "queued" | "resending";
  activeStartedAt?: string; activeElapsedMs?: number;
}
export interface CronDeliveryOutcome { messageIds?: number[]; delivered: boolean; mayDuplicate: boolean; archived: boolean; topicNotFound?: boolean; cancelled?: boolean }
export interface CronDeliveryContext {
  runId?: string; incident?: CronIncident; mirrorToSession?: boolean; kvError?: CronKvCommitError;
  source: "manual" | "scheduled" | "resend"; sourceChatKey?: string; signal: AbortSignal;
  recoveryNotice?: "interrupted"; textTruncated?: boolean; alreadyArchived?: boolean;
  preExtracted?: { text: string; requests: OutboundFileRequest[]; truncated: number };
  onAttemptStart?: () => void; onOutcome?: (outcome: CronDeliveryOutcome) => void;
}
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: CronDeliveryContext) => Promise<CronRunStatus>;
interface PendingRun { job: CronJob; source: "manual" | "scheduled"; sourceChatKey?: string; controller: AbortController; queuedAt: string }
export class CronScheduler {
  private schedules: SchedulesStore;
  private state: CronStateStore;
  private deliveries: CronDeliveryStore;
  private kv: CronKvStore;
  private outputs: CronOutputStore;
  readonly broadcasts: CronBroadcastStore;
  private loggedBackoffUntil = new Map<string, string>();
  private quotaGeneration = new Map<string, number>();
  private subscription: AgentBackendKind;
  private resending = new Map<string, { controller: AbortController; done: Promise<void>; startedAt: string }>();
  private explicitlyCancelled = new WeakSet<AbortController>();
  private now: () => Date;
  private startedAt: number;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private queue: PendingRun[] = [];
  private unapproved = new Map<string, string>();
  private running = new Map<string, { run: PendingRun; done: Promise<void>; runId: string; startedAt: string }>();
  constructor(private config: Pick<Config, "knowledgeRoot" | "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency"> & CronDefaults,
    private manager: { backendCapabilities?(): { requiresApprovedFull: boolean; kind: AgentBackendKind }; runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> }, private deliver: CronDelivery,
    private options: { now?: () => Date; tickIntervalMs?: number } = {}) {
    this.now = options.now ?? (() => new Date()); this.startedAt = this.now().getTime();
    const agentBackend = manager.backendCapabilities?.().kind ?? config.agentBackend;
    this.subscription = agentBackend ?? DEFAULT_BACKEND;
    this.schedules = new SchedulesStore({ ...config, allowedRoots: config.allowedCwdRoots }, { ...config, agentBackend });
    this.state = new CronStateStore(config.stateFile, quotaKey({ backend: this.subscription,
      provider: this.subscription === "pi" ? piDefaultProvider(config.piModel) : undefined }) ?? null);
    this.deliveries = new CronDeliveryStore(config.stateFile, () => this.now().getTime());
    this.kv = new CronKvStore(config.stateFile);
    this.outputs = new CronOutputStore(config.stateFile);
    this.broadcasts = new CronBroadcastStore(config.stateFile, () => this.now().getTime());
    this.reconcileSchedules();
  }
  start(): void {
    if (this.timer || this.stopped) return;
    this.tick(); this.timer = setInterval(() => this.tick(), this.options.tickIntervalMs ?? 15000); this.timer.unref();
  }
  // Owner-only refresh, including orphan cleanup. Cross-bot readers use readCronSnapshot instead.
  private reconcileSchedules(kvCounts?: Map<string, number>): SchedulesResult {
    const current = this.schedules.read();
    if (current.kind === "ok") {
      const ids = new Set(current.config.jobs.map(job => job.id));
      this.state.prune(ids, this.now().getTime());
      this.deliveries.prune(ids);
      const counts = this.kv.prune(ids);
      if (kvCounts) for (const [id, count] of counts) kvCounts.set(id, count);
      this.outputs.prune(ids);
      for (const record of this.deliveries.list()) {
        const state = this.state.get(record.jobId);
        if (this.state.isWritable() && state.lastRunId === record.runId &&
          (state.lastDeliveryStatus === "delivering" || state.lastDeliveryStatus === "pending") && record.deliveryStatus === "uncertain")
          this.state.set(record.jobId, { lastDeliveryStatus: "uncertain", lastStatus: "error" });
      }
      for (const id of this.unapproved.keys()) if (!ids.has(id)) this.unapproved.delete(id);
    }
    return current;
  }
  tick(): void {
    this.deliveries.prune(); this.broadcasts.prune();
    if (this.stopped || !this.config.cronEnabled) return;
    const current = this.reconcileSchedules(); if (current.kind !== "ok") return;
    const now = this.now(), ms = now.getTime();
    if (this.deliveries.isWritable()) for (const record of this.deliveries.list()) {
      if (!record.mayDuplicate && (record.deliveryStatus === "pending" || record.deliveryStatus === "failed") &&
        !(record.execStatus !== "ok" && this.state.get(record.jobId).incident?.acked) &&
        record.autoRetries < MAX_AUTO_DELIVERY_RETRIES && (!record.nextRetryAt || ms >= Date.parse(record.nextRetryAt)) &&
        !this.busy(record.jobId) && this.validDelivery(record)) {
        const job = current.config.jobs.find(j => j.id === record.jobId);
        if (job) this.startResend(job, record, true);
      }
    }
    // Resume already accepted work when a quota window expires, even if no new job is due.
    this.drain();
    for (const job of current.config.jobs) {
      if (!job.enabled) continue;
      const state = this.state.get(job.id), digest = jobDigest(job);
      if (!this.approved(job, state, digest)) {
        if (this.unapproved.get(job.id) !== digest) log("cron_skipped_unapproved");
        this.unapproved.set(job.id, digest); continue;
      }
      this.unapproved.delete(job.id);
      const slot = job.cron ? slotKeyAt(now, job.timezone) : undefined;
      const due = job.cron ? matchesCron(parseCronExpression(job.cron), now, job.timezone) &&
          !(state.recentSlots ? state.recentSlots.some(value => slotIdentity(value) === cronSlot(job, slot!)) : state.lastTriggeredSlot === slot)
        : job.everyMinutes !== undefined ? ms - (state.lastRunAt ? Date.parse(state.lastRunAt) : this.startedAt) >= job.everyMinutes * 60000
        : state.atCompletedValue !== job.at && ms >= Date.parse(job.at!) && ms - Date.parse(job.at!) <= AT_MISFIRE_GRACE_MS;
      if (!due) continue;
      if (this.skipForBackoff(job, "scheduled")) continue;
      if (this.busy(job.id)) { log("cron_skipped_busy"); continue; }
      this.enqueue(job, "scheduled", undefined, slot);
    }
  }
  getJobKv(id: string) { return this.kv.get(id.toLowerCase()); }
  isKvWritable(): boolean { return this.kv.isWritable(); }
  clearJobKv(id: string): boolean { return this.clearJobKvDetailed(id) === "ok"; }
  clearJobKvDetailed(id: string): "ok" | "missing" | "invalid" | "state_invalid" {
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    if (!this.kv.isWritable()) return "state_invalid";
    if (!this.kv.clear(found.job.id)) return "state_invalid";
    return this.state.set(found.job.id, { lastKvError: undefined, lastKvErrorAt: undefined }) ? "ok" : "state_invalid";
  }
  ackIncident(id: string): boolean { return this.ackIncidentDetailed(id) === "ok"; }
  ackIncidentDetailed(id: string, expectedSignature?: string, expectedDigest?: string, expectedIncidentId?: string): "ok" | "missing" | "no_incident" | "stale" | "invalid" | "state_invalid" {
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    if (!this.state.isWritable()) return "state_invalid";
    const incident = this.state.get(found.job.id).incident;
    if (!incident) return "no_incident";
    if (expectedIncidentId !== undefined && expectedIncidentId !== (incident.incidentId ?? "")) return "stale";
    if (expectedSignature !== undefined && expectedSignature !== incident.signature) return "stale";
    if (expectedDigest !== undefined && expectedDigest !== (incident.executionDigest ?? "")) return "stale";
    return this.state.ackIncident(found.job.id) ? "ok" : "state_invalid";
  }
  getQuotaBackoff(key?: string): CronQuotaBackoff | undefined { return this.state.getQuotaBackoff(key); }
  quotaBackoffs() { return this.state.quotaBackoffs(); }
  private skipForBackoff(job: CronJob, source: "manual" | "scheduled"): boolean {
    const key = quotaKey(job);
    if (!key) return false;
    const backoff = this.state.getQuotaBackoff(key);
    if (source !== "scheduled" || job.preflight?.noAgent || !backoff || this.now().getTime() >= Date.parse(backoff.until)) return false;
    if (this.loggedBackoffUntil.get(key) !== backoff.until) { log("cron_skipped_backoff"); this.loggedBackoffUntil.set(key, backoff.until); }
    return true;
  }
  private busy(id: string): boolean { return this.running.has(id) || this.resending.has(id) || this.queue.some(r => r.job.id === id); }
  listJobs(): { enabled: boolean; configStatus: "ok" | "invalid"; jobs: CronJobView[] } {
    const counts = new Map<string, number>(), current = this.reconcileSchedules(counts);
    return { enabled: this.config.cronEnabled, configStatus: current.kind, jobs: current.kind === "ok" ? current.config.jobs.map(j => this.view(j, counts.get(j.id) ?? 0)) : [] };
  }
  private approved(job: CronJob, state: CronJobState, digest = jobDigest(job)): boolean {
    return this.state.isWritable() && matchesApproval(job, state, digest);
  }
  private view(job: CronJob, kvCount = this.kv.keyCount(job.id)): CronJobView {
    const state = this.state.get(job.id), now = this.now();
    const approved = this.approved(job, state);
    const completed = !!job.at && state.atCompletedValue === job.at, expired = !!job.at && !completed && now.getTime() - Date.parse(job.at) > AT_MISFIRE_GRACE_MS;
    let next: Date | undefined;
    if (job.enabled && approved && this.config.cronEnabled && !completed && !expired) {
      next = job.cron ? nextCronRun(parseCronExpression(job.cron), now, job.timezone) : job.everyMinutes !== undefined
        ? new Date(Math.max(now.getTime(), (state.lastRunAt ? Date.parse(state.lastRunAt) : this.startedAt) + job.everyMinutes * 60000))
        : new Date(Math.max(now.getTime(), Date.parse(job.at!)));
    }
    const pending = this.deliveries.get(job.id);
    const runningEntry = this.running.get(job.id), resendingEntry = this.resending.get(job.id), queuedEntry = this.queue.find(r => r.job.id === job.id);
    // Persisted statuses may still describe the previous run; only a matching runId belongs to this run.
    const activeKind = runningEntry ? state.lastRunId === runningEntry.runId ? "delivering" : "running"
      : resendingEntry ? "resending" : queuedEntry ? "queued" : undefined;
    const activeStartedAt = runningEntry?.startedAt ?? resendingEntry?.startedAt ?? queuedEntry?.queuedAt;
    const activeElapsedMs = activeStartedAt === undefined ? undefined : Math.max(0, now.getTime() - Date.parse(activeStartedAt));
    return { ...job, ...state, kvKeyCount: kvCount, pendingDelivery: pending ? deliverySummary(pending) : undefined, approved, pendingApproval: job.enabled && !approved, running: this.running.has(job.id) || this.resending.has(job.id), queued: this.queue.some(r => r.job.id === job.id), completed, expired, nextRunAt: next?.toISOString(),
      activeKind, activeStartedAt, activeElapsedMs };
  }
  getJob(id: string): { kind: "ok"; job: CronJobView } | { kind: "missing" | "invalid" } {
    const current = this.reconcileSchedules(); if (current.kind !== "ok") return current;
    const job = current.config.jobs.find(j => j.id === id.toLowerCase());
    return job ? { kind: "ok", job: this.view(job) } : { kind: "missing" };
  }
  approveJob(id: string, expectedDigest: string): { kind: "ok"; job: CronJobView } | { kind: "missing" | "invalid" | "state_invalid" | "digest_mismatch" } {
    const current = this.reconcileSchedules(); if (current.kind !== "ok") return current;
    const job = current.config.jobs.find(j => j.id === id.toLowerCase());
    if (!job) return { kind: "missing" };
    const actual = jobDigest(job);
    if (!/^[a-f0-9]{64}$/i.test(expectedDigest) || actual !== expectedDigest.toLowerCase()) return { kind: "digest_mismatch" };
    const approvedTarget = quotaKey(job);
    if (!approvedTarget && !job.preflight?.noAgent) return { kind: "invalid" };
    if (!this.state.isWritable() || !this.state.set(job.id, { approvedDigest: actual, approvedTarget })) return { kind: "state_invalid" };
    this.unapproved.delete(job.id);
    return { kind: "ok", job: this.view(job) };
  }
  setJobEnabled(id: string, enabled: boolean): "ok" | "missing" | "invalid" {
    const result = this.schedules.setEnabled(id, enabled);
    if (result === "ok") this.reconcileSchedules();
    return result;
  }
  triggerJob(id: string, sourceChatKey?: string): "started" | "busy" | "missing" | "invalid" | "stopped" {
    if (this.stopped) return "stopped";
    const current = this.reconcileSchedules(); if (current.kind !== "ok") return current.kind;
    const job = current.config.jobs.find(j => j.id === id.toLowerCase());
    if (!job) return "missing";
    if (this.busy(job.id)) return "busy";
    this.enqueue(job, "manual", sourceChatKey); return "started";
  }
  private enqueue(job: CronJob, source: "manual" | "scheduled", sourceChatKey?: string, slot?: string): void {
    const time = this.now().toISOString();
    // Persist acceptance before execution/queueing: restart must not replay accepted cron/at slots.
    const saved = this.state.set(job.id, { lastRunAt: time,
      ...(slot ? { lastTriggeredSlot: slot, recentSlots: [...protectedSlots(this.state.get(job.id), this.now().getTime()), `${Math.floor(Date.parse(time) / 60000)}:${cronSlot(job, slot)}`] } : {}),
      ...(source === "scheduled" && job.at ? { atCompletedAt: time, atCompletedValue: job.at } : {}) });
    if (source === "scheduled" && !saved) return;
    this.queue.push({ job, source, sourceChatKey, controller: new AbortController(), queuedAt: time }); this.drain();
  }
  private drain(): void {
    while (!this.stopped && this.queue.length && this.running.size < this.config.cronMaxConcurrency) {
      // Acceptance (especially atCompletedValue) is already durable. Defer blocked work;
      // never silently drop it, and let manual/script-only work pass a blocked Agent run.
      const index = this.queue.findIndex(run => !this.skipForBackoff(run.job, run.source));
      if (index < 0) return;
      const run = this.queue.splice(index, 1)[0]!;
      const runId = randomBytes(8).toString("hex"), startedAt = this.now().toISOString();
      const done = Promise.resolve().then(() => this.execute(run, runId)).finally(() => { this.running.delete(run.job.id); this.drain(); });
      this.running.set(run.job.id, { run, done, runId, startedAt });
    }
  }
  private async execute(run: PendingRun, runId: string): Promise<void> {
    const { job, controller } = run; log("cron_run_started");
    const start = this.now().getTime();
    let result: IsolatedTaskResult, preflightPatch: CronKvPatch | undefined, agentRan = false;
    const digest = jobDigest(job);
    const plannedKey = quotaKey(job);
    // A Pi approval identifies intent, not proof that the native session reached it.
    let key = job.backend === "pi" ? undefined : plannedKey;
    let agentQuotaGeneration: number | undefined;
    let preflightFailed = false;
    const kv = this.kv.get(job.id), upstreamContexts = this.outputs.getMany(job.contextFrom ?? []);
    const scriptResult = (status: IsolatedTaskResult["status"], text = ""): IsolatedTaskResult =>
      ({ status, text, cwd: job.cwd, durationMs: Math.max(0, this.now().getTime() - start) });
    try {
      let preflightContext: string | undefined, agentKv = kv;
      let completed: IsolatedTaskResult | undefined;
      if (job.preflight) {
        const preflight = await runCronPreflight({ config: job.preflight, jobId: job.id, cwd: job.cwd,
          allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile, source: run.source,
          time: this.now().toISOString(), kv, upstreamContexts, signal: controller.signal });
        if (preflight.outcome === "error" || preflight.outcome === "timeout") {
          preflightFailed = true; log("cron_preflight_failed");
          completed = { ...scriptResult(preflight.outcome), errorKind: preflight.errorKind, errorCode: preflight.errorCode };
        } else if (preflight.outcome === "cancelled") completed = scriptResult("cancelled");
        else {
          preflightPatch = preflight.kvPatch;
          if (preflight.outcome === "silent") { log("cron_preflight_silent"); completed = scriptResult("silent"); }
          else if (preflight.outcome === "ok") completed = scriptResult("ok", preflight.text);
          else {
            preflightContext = preflight.context;
            if (preflightPatch) agentKv = applyCronKvPatch(kv, preflightPatch) ?? kv;
          }
        }
      }
      if (completed) result = completed;
      else {
        agentRan = true;
        // A native Pi manual run learns its lane only after opening. Retain the
        // start generation so its success cannot clear a newer concurrent backoff.
        const generations = plannedKey ? undefined : new Map(this.quotaGeneration);
        if (plannedKey) agentQuotaGeneration = this.quotaGeneration.get(plannedKey);
        const approvedFull = !!job.approvalScope && this.approved(job, this.state.get(job.id), digest);
        result = await this.manager.runIsolatedTask({ ...job, approvedFull,
          borrowSubscription: job.backend === this.subscription && !(job.backend === "agy" && job.provider === "gemini_api"),
          source: run.source, now: this.now(),
          signal: controller.signal, kv: agentKv, preflightContext, upstreamContexts });
        if (job.backend === "pi") {
          const observed = quotaKey({ backend: "pi", provider: result.piProvider });
          if (plannedKey === observed) key = observed;
          else if (!plannedKey && run.source === "manual" && observed) {
            key = observed;
            agentQuotaGeneration = generations?.get(key);
          }
        }
      }
    } catch {
      preflightFailed = !!job.preflight && !agentRan;
      if (preflightFailed) log("cron_preflight_failed");
      result = { ...scriptResult(controller.signal.aborted ? "cancelled" : "error"), errorKind: preflightFailed ? "preflight" : "unknown" };
    }
    const execStatus = controller.signal.aborted ? "cancelled" : result.status;
    let kvError: CronKvCommitError | undefined;
    const kvState: Pick<CronJobState, "lastKvError" | "lastKvErrorAt"> = {};
    if (execStatus === "ok" || execStatus === "silent") {
      const patches = [...(preflightPatch ? [preflightPatch] : []), ...(result.kvPatches ?? [])];
      // No updates means no commit/read and no new warning; retain any earlier failure marker.
      if (patches.length > 0) {
        const committed = this.kv.applyPatches(job.id, patches);
        if (!committed.ok) { kvError = committed.reason; log("cron_kv_commit_failed"); }
        kvState.lastKvError = kvError; kvState.lastKvErrorAt = kvError ? this.now().toISOString() : undefined;
      }
      // Script-only health is not evidence that the backend's quota has recovered.
      if (agentRan && key && agentQuotaGeneration === this.quotaGeneration.get(key) && this.state.getQuotaBackoff(key)) this.state.setQuotaBackoff(undefined, key);
      this.state.clearIncident(job.id);
      if (execStatus === "ok") this.outputs.set(job.id, { runId, finishedAt: this.now().toISOString(),
        text: extractOutboundFiles(result.text).text, truncated: result.text.includes("[output truncated]") });
    }
    let suppressed = false;
    if (execStatus === "error" || execStatus === "timeout") {
      if (agentRan && key && (result.errorKind === "rate_limited" || result.errorKind === "overloaded")) {
        const previous = this.state.getQuotaBackoff(key), reason = result.errorKind;
        const consecutive = previous?.reason === reason ? Math.min(Number.MAX_SAFE_INTEGER, previous.consecutive + 1) : 1;
        const minutes = reason === "rate_limited" ? [5, 15, 30, 60] : [2, 5, 15, 30];
        this.quotaGeneration.set(key, (this.quotaGeneration.get(key) ?? 0) + 1);
        this.state.setQuotaBackoff({ reason, consecutive, updatedAt: this.now().toISOString(),
          until: new Date(this.now().getTime() + minutes[Math.min(consecutive - 1, 3)]! * 60_000).toISOString() }, key);
        log("cron_quota_backoff");
      }
      const code = Number.isSafeInteger(result.errorCode) ? ":" + result.errorCode : "";
      const signature = preflightFailed ? execStatus === "timeout" ? "preflight:timeout" : "preflight:exit" + code
        : execStatus === "timeout" ? "agent:timeout" : "agent:" + (result.errorKind ?? "unknown") + code;
      const previous = this.state.get(job.id).incident;
      const same = previous?.signature === signature && previous.executionDigest === digest;
      const time = this.now().toISOString();
      const incident: CronIncident = same ? { ...previous, lastSeenAt: time, count: Math.min(Number.MAX_SAFE_INTEGER, previous.count + 1) }
        : { incidentId: randomBytes(8).toString("hex"), signature, executionDigest: digest, firstSeenAt: time, lastSeenAt: time, count: 1, acked: false };
      suppressed = run.source === "scheduled" && !!same && (incident.acked ||
        (!!incident.lastNotifiedAt && this.now().getTime() - Date.parse(incident.lastNotifiedAt) < 6 * 60 * 60_000 && incident.count > 1));
      if (!suppressed) incident.lastNotifiedAt = time;
      this.state.set(job.id, { incident });
    }
    this.state.set(job.id, { ...kvState, lastTarget: agentRan ? key : undefined, lastExecutionDigest: digest,
      lastRunId: runId, lastFinishedAt: this.now().toISOString(), lastDurationMs: result.durationMs,
      lastExecStatus: execStatus, lastDeliveryStatus: execStatus === "silent" || suppressed ? "silent" : execStatus === "cancelled" ? "cancelled" : "pending",
      lastStatus: execStatus, lastDeliveryAt: undefined });
    if (execStatus === "cancelled") { log("cron_run_cancelled"); return; }
    if (suppressed) { log("cron_incident_suppressed"); return; }
    if (execStatus === "silent") {
      // Retain any older undelivered result; a silent heartbeat is not a replacement.
      try { await this.deliver(job, result, { source: run.source, sourceChatKey: run.sourceChatKey, signal: controller.signal, runId, mirrorToSession: job.mirrorToSession, kvError }); } catch { /* Best effort manual acknowledgement. */ }
      if (controller.signal.aborted) this.setDeliveryState(job.id, runId, { lastStatus: "cancelled" });
      log("cron_run_silent"); return;
    }
    const record = { ...createPendingDelivery(job, result, runId, run.source, this.now().getTime()), ...(kvError ? { kvError } : {}) };
    await this.attemptDelivery(job, result, record, controller, run.source, run.sourceChatKey);
    const status = this.state.get(job.id).lastStatus;
    log(status === "ok" ? "cron_run_completed" : status === "timeout" ? "cron_run_timeout" : status === "cancelled" ? "cron_run_cancelled" : "cron_run_failed");
  }
  private setDeliveryState(id: string, runId: string, patch: CronJobState): void {
    if (this.state.get(id).lastRunId === runId) this.state.set(id, patch);
  }
  private validDelivery(record: PendingCronDelivery): boolean {
    if (!this.config.allowedIds.has(record.chatId)) return false;
    try { return validateCwd(record.cwd, this.config.allowedCwdRoots, this.config.stateFile) === record.cwd; } catch { return false; }
  }
  private async attemptDelivery(job: CronJob, result: IsolatedTaskResult, record: PendingCronDelivery,
    controller: AbortController, source: CronDeliveryContext["source"], sourceChatKey?: string, preFenced = false): Promise<void> {
    const save = () => {
      // Never resurrect a deleted, expired, evicted or newer record.
      return this.deliveries.get(record.jobId)?.runId === record.runId && this.deliveries.set(record);
    };
    if (!preFenced) {
      record = { ...record, attempts: Math.min(100, record.attempts + 1), lastAttemptAt: this.now().toISOString(),
        deliveryStatus: "delivering", nextRetryAt: undefined };
      // First persistence is already crash-fenced: never leave a replayable pending record on
      // disk if a subsequent write fails but immediate delivery must still proceed.
      // Resends require a durable fence; otherwise a crash could replay an attempted send.
      if (source === "resend") { if (!save()) return; }
      else this.deliveries.set(record);
    }
    this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: "delivering" });
    let outcome: CronDeliveryOutcome | undefined, attempted = false, returned: CronRunStatus | undefined;
    try {
      returned = await this.deliver(job, result, {
        source, sourceChatKey, signal: controller.signal, runId: record.runId,
        // A stale resend must not present confirmation controls for a newer incident.
        incident: (record.execStatus === "error" || record.execStatus === "timeout") && this.state.get(job.id).lastRunId === record.runId
          ? this.state.get(job.id).incident : undefined,
        mirrorToSession: record.mirrorToSession === true, kvError: record.kvError,
        ...(source === "resend" ? { recoveryNotice: record.mayDuplicate ? "interrupted" as const : undefined,
          alreadyArchived: record.archived, textTruncated: record.textTruncated,
          preExtracted: { text: record.text, requests: record.files ?? [], truncated: record.filesTruncated ?? 0 } } : {}),
        onAttemptStart: () => { attempted = true; },
        onOutcome: value => { outcome = value; },
      });
    } catch { /* Native errors and output never enter logs. */ }
    // Compatibility with injected legacy delivery callbacks, which do not report outcomes.
    outcome ??= { delivered: returned === result.status && !controller.signal.aborted,
      topicNotFound: returned === "topic_not_found", cancelled: returned === "cancelled" || controller.signal.aborted,
      mayDuplicate: attempted || returned !== "topic_not_found", archived: record.archived };
    record.archived ||= outcome.archived;
    record.mayDuplicate ||= outcome.mayDuplicate;
    const cancelled = outcome.cancelled || controller.signal.aborted;
    if (outcome.topicNotFound) {
      this.deliveries.delete(job.id, record.runId);
      this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: "topic_not_found", lastStatus: "topic_not_found" });
      log("cron_delivery_failed"); return;
    }
    if (cancelled) {
      // Only explicit cancelJob() marks user cancellation; shutdown aborts (including telegram.abortPendingOperations()
      // invoked before scheduler.stop()) must preserve restart recovery semantics.
      record.deliveryStatus = this.explicitlyCancelled.has(controller) ? "cancelled" : record.mayDuplicate ? "uncertain" : "pending";
      record.nextRetryAt = record.deliveryStatus === "pending" ? this.now().toISOString() : undefined;
      save(); this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: record.deliveryStatus, lastStatus: "cancelled" }); return;
    }
    if (outcome.delivered) {
      this.deliveries.delete(job.id, record.runId);
      this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: "delivered", lastDeliveryAt: this.now().toISOString(), lastStatus: record.execStatus });
      if (source === "resend") log("cron_delivery_resent");
      return;
    }
    record.deliveryStatus = record.mayDuplicate ? "uncertain" : "failed";
    record.nextRetryAt = !record.mayDuplicate && record.autoRetries < MAX_AUTO_DELIVERY_RETRIES
      ? new Date(this.now().getTime() + AUTO_DELIVERY_RETRY_BACKOFF_MS[record.autoRetries]!).toISOString() : undefined;
    save();
    this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: record.deliveryStatus, lastStatus: "error" });
    log(record.mayDuplicate ? "cron_delivery_uncertain" : "cron_delivery_failed");
  }
  private startResend(job: CronJob, record: PendingCronDelivery, automatic = false): boolean {
    const fenced: PendingCronDelivery = {
      ...record, attempts: Math.min(100, record.attempts + 1),
      autoRetries: automatic ? record.autoRetries + 1 : record.autoRetries,
      lastAttemptAt: this.now().toISOString(), deliveryStatus: "delivering", nextRetryAt: undefined,
    };
    // Persist the durable delivering fence synchronously before reporting "started" or consuming autoRetries.
    if (this.deliveries.get(fenced.jobId)?.runId !== fenced.runId || !this.deliveries.set(fenced)) return false;
    const controller = new AbortController();
    const target = { ...job, name: fenced.jobName, chatId: fenced.chatId, threadId: fenced.threadId, cwd: fenced.cwd, mirrorToSession: fenced.mirrorToSession === true };
    const result: IsolatedTaskResult = { status: fenced.execStatus, text: fenced.text, cwd: fenced.cwd, sessionId: fenced.sessionId, durationMs: 0 };
    const done = Promise.resolve().then(() => this.attemptDelivery(target, result, fenced, controller, "resend", undefined, true))
      .finally(() => { this.resending.delete(job.id); });
    this.resending.set(job.id, { controller, done, startedAt: this.now().toISOString() });
    return true;
  }
  resendDelivery(id: string, expectedRunId?: string): "started" | "busy" | "missing" | "no_pending" | "stale" | "invalid" | "state_invalid" | "stopped" {
    if (this.stopped) return "stopped";
    if (!this.deliveries.isWritable()) return "state_invalid";
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    id = found.job.id;
    if (this.busy(id)) return "busy";
    const record = this.deliveries.get(id);
    if (!this.deliveries.isWritable()) return "state_invalid";
    if (!record) return "no_pending";
    if (expectedRunId !== undefined && expectedRunId !== record.runId) return "stale";
    if (!this.validDelivery(record)) return "invalid";
    return this.startResend(found.job, record) ? "started" : "state_invalid";
  }
  discardDelivery(id: string, expectedRunId?: string): "ok" | "busy" | "missing" | "no_pending" | "stale" | "invalid" | "state_invalid" {
    if (!this.deliveries.isWritable()) return "state_invalid";
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    id = found.job.id;
    if (this.busy(id)) return "busy";
    const record = this.deliveries.get(id);
    if (!this.deliveries.isWritable()) return "state_invalid";
    if (!record) return "no_pending";
    if (expectedRunId !== undefined && expectedRunId !== record.runId) return "stale";
    if (!this.deliveries.delete(id, record.runId)) return "state_invalid";
    log("cron_delivery_discarded"); return "ok";
  }
  cancelJob(id: string): boolean {
    id = id.toLowerCase(); const index = this.queue.findIndex(r => r.job.id === id);
    if (index >= 0) {
      const [cancelled] = this.queue.splice(index, 1);
      this.state.set(id, { lastTarget: undefined, lastExecutionDigest: jobDigest(cancelled!.job),
        lastRunId: randomBytes(8).toString("hex"), lastFinishedAt: this.now().toISOString(), lastExecStatus: "cancelled", lastDeliveryStatus: "cancelled", lastStatus: "cancelled", lastDurationMs: 0 });
      log("cron_run_cancelled"); return true;
    }
    const controller = this.running.get(id)?.run.controller ?? this.resending.get(id)?.controller;
    if (!controller) return false;
    this.explicitlyCancelled.add(controller); controller.abort(); return true;
  }
  async stop(timeoutMs = 5000): Promise<void> {
    this.stopped = true; clearInterval(this.timer); this.timer = undefined;
    for (const run of [...this.queue]) this.cancelJob(run.job.id);
    for (const { run } of this.running.values()) run.controller.abort();
    for (const { controller } of this.resending.values()) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled([...this.running.values(), ...this.resending.values()].map(r => r.done)), new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs); timer.unref();
      })]);
    } finally { clearTimeout(timer); }
  }
}
