import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../../config.js";
import { redactDiagnostics, reportLocalDiagnostic } from "../../core/diagnostics.js";
import { log } from "../../logger.js";
import { encodeChatKey } from "../chat-key.js";
import { appendHistory, redactHistory } from "../memory/history.js";
import { extractOutboundFiles } from "../agent-output.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../session/isolated-runner.js";
import { jobHash, ScheduleError, schedules, toCronExecutionMode, type CronJob } from "./definition.js";
import { matchesCron, nextCronRun, parseCronExpression, slotKeyAt } from "./expr.js";
import { runCronPreflight, validatePreflightCommand } from "./preflight.js";
import { CronState, CronStateError, modelSchema, type CronJobState, type CronModel, type CronRunStatus } from "./state.js";

export type { CronJob };
type Settings = Pick<Config, "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency" | "cronModel" | "cronEffort"> & Partial<Pick<Config, "agentBackend" | "historyArchiveEnabled" | "knowledgeRoot">>;
type Run = { job: CronJob; expected: string; source: "manual" | "scheduled"; sourceChatKey?: string; slot?: string };
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: Pick<Run, "source" | "sourceChatKey"> & {
  signal: AbortSignal; messageIds?: number[];
}) => Promise<CronRunStatus>;
const minute = 60_000, grace = 5 * minute;

export class CronScheduler {
  private state: CronState;
  private started: number;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private queue: Run[] = [];
  private active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private backoff = 0;
  private strikes = 0;
  private lastProblem?: string;
  constructor(private config: Settings, private manager: {
    runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult>;
    backendCapabilities?(): { kind: NonNullable<Settings["agentBackend"]> };
  }, private deliver: CronDelivery, private options: { now?: () => Date; tickIntervalMs?: number; delay?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
    this.state = new CronState(config.stateFile); this.started = +this.now();
  }
  private now() { return this.options.now?.() ?? new Date(); }
  private definitions() {
    const agentBackend = this.manager.backendCapabilities?.().kind ?? this.config.agentBackend ?? "agy";
    const defs = schedules({ ...this.config, allowedRoots: this.config.allowedCwdRoots, agentBackend });
    const state = this.state.read(), ids = new Set(defs.jobs.map(j => j.id));
    const removed = Object.keys(state.jobs).filter(id => !ids.has(id));
    if (removed.length) this.state.update(s => { for (const id of removed) delete s.jobs[id]; });
    const identity = (job: CronJob) => {
      const target = this.preflightTarget(job);
      return { target, valid: !job.preflight || !!target, key: jobHash(job, agentBackend, target) };
    };
    return { ...defs, state, agentBackend, identity };
  }
  // The same corrupt file may be observed on every tick and by several queued jobs.
  // Only locally classified failures have a diagnostic; never format a task exception.
  private reportProblem(error: unknown, fallback: "cron_config_invalid" | "cron_state_invalid" = "cron_state_invalid") {
    if (this.stopped) return;
    const event = error instanceof CronStateError ? "cron_state_invalid" : error instanceof ScheduleError ? "cron_config_invalid" : fallback;
    const reason = error instanceof CronStateError || error instanceof ScheduleError ? error.reason : undefined;
    const problem = event + ":" + (reason ?? "");
    if (problem === this.lastProblem) return;
    this.lastProblem = problem;
    log(event);
    if (reason) reportLocalDiagnostic(event === "cron_config_invalid" ? "schedules.json" : "cron-state.json", reason);
  }
  modelSettings() {
    const override = this.state.read().modelOverride;
    const defaults = { model: this.config.cronModel || undefined, effort: this.config.cronEffort || undefined };
    return { effective: override ?? defaults, overridden: !!override, hasDefaults: !!(defaults.model || defaults.effort) };
  }
  model(): CronModel { return this.modelSettings().effective; }
  setModel(value?: CronModel) { this.state.update(s => { s.modelOverride = value && modelSchema.parse(value); }); }
  lookupReply(chatKey: string, messageId: number) {
    try { return this.state.read().recentBroadcasts.findLast(b => b.chatKey === chatKey && b.messageIds.includes(messageId)); }
    catch (error) { this.reportProblem(error); return; }
  }
  clearChat(chatKey: string) {
    try { if (this.state.read().recentBroadcasts.some(b => b.chatKey === chatKey))
      this.state.update(s => { s.recentBroadcasts = s.recentBroadcasts.filter(b => b.chatKey !== chatKey); }); }
    catch (error) { this.reportProblem(error); }
  }
  start() {
    if (this.timer || this.stopped) return;
    this.tick(); this.timer = setInterval(() => this.tick(), this.options.tickIntervalMs ?? 15000).unref();
  }
  async stop(timeout = 5000) {
    clearInterval(this.timer); this.stopped = true; this.queue = [];
    const tasks = [...this.active.values()].map(run => { run.controller.abort(); return run.done; });
    if (tasks.length) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, timeout).unref(); });
      await Promise.race([Promise.allSettled(tasks), deadline]); clearTimeout(timer);
    }
  }
  private interval(job: CronJob, state: CronJobState) {
    return (state.lastRunAt ? Date.parse(state.lastRunAt) : this.started) + job.everyMinutes! * minute;
  }
  preflightTarget(job: CronJob) {
    if (!job.preflight) return;
    try { return validatePreflightCommand(job.preflight.command, job.cwd, this.config.allowedCwdRoots, this.config.stateFile); }
    catch { return; }
  }
  listJobs() {
    const { jobs, state, identity } = this.definitions(), now = this.now();
    return { enabled: this.config.cronEnabled, jobs: jobs.map(job => {
      const last = state.jobs[job.id] ?? {}, { target, valid, key } = identity(job);
      const approvalKey = valid ? key : undefined, approved = valid && last.approvedHash === key;
      const completed = !!job.at && last.atCompletedValue === job.at, expired = !!job.at && !completed && +now - Date.parse(job.at) > grace;
      const next = job.enabled && approved && this.config.cronEnabled && !completed && !expired ? job.cron
        ? nextCronRun(parseCronExpression(job.cron), now, job.timezone) : new Date(Math.max(+now, job.at ? Date.parse(job.at) : this.interval(job, last))) : undefined;
      return { ...last, ...job, definition: job, preflightTarget: target, approvalKey, approved, completed, expired, nextRunAt: next?.toISOString(),
        running: this.active.has(job.id), queued: this.queue.some(r => r.job.id === job.id) };
    }) };
  }
  setEnabled(id: string, enabled: boolean, expected?: string) {
    const defs = this.definitions(), job = defs.jobs.find(j => j.id === id);
    if (!job) return false;
    const { target, valid, key } = defs.identity(job);
    if (enabled && !valid || expected !== undefined && expected !== key) return false;
    defs.enable(job, enabled);
    this.state.patch(id, { approvedHash: enabled ? jobHash(job, defs.agentBackend, target) : undefined });
    return true;
  }
  private busy(id: string) { return this.active.has(id) || this.queue.some(r => r.job.id === id); }
  triggerJob(id: string, sourceChatKey?: string, expected?: string) {
    const { jobs, identity, state } = this.definitions(), job = jobs.find(j => j.id === id);
    if (this.stopped) return "stopped";
    if (!job) return "missing";
    if (this.busy(id)) return "busy";
    const { key, valid } = identity(job);
    if (expected !== undefined && (!valid || key !== expected || !job.enabled || state.jobs[id]?.approvedHash !== key)) return "stale";
    this.queue.push({ job, expected: key, source: "manual", sourceChatKey }); this.pump(); return "started";
  }
  cancelJob(id: string) {
    if (!this.busy(id)) return false;
    this.queue = this.queue.filter(r => r.job.id !== id); this.active.get(id)?.controller.abort(); return true;
  }
  tick() {
    if (!this.config.cronEnabled || this.stopped) return;
    try {
      const { jobs, state, identity } = this.definitions(), now = this.now();
      for (const job of jobs) {
        const last = state.jobs[job.id];
        if (!job.enabled || !last?.approvedHash || this.busy(job.id) || !job.preflight?.noAgent && +now < this.backoff) continue;
        const { key, valid } = identity(job);
        if (!valid || last.approvedHash !== key) continue;
        const slot = job.cron ? slotKeyAt(now, job.timezone) : undefined;
        // Local wall time is monotone per rule, including the repeated DST hour.
        const due = job.cron ? (!last.lastTriggeredSlot || slot! > last.lastTriggeredSlot) && matchesCron(parseCronExpression(job.cron), now, job.timezone)
          : job.at ? last.atCompletedValue !== job.at && +now >= Date.parse(job.at) && +now - Date.parse(job.at) <= grace
          : +now >= this.interval(job, last);
        if (due) this.queue.push({ job, expected: key, source: "scheduled", slot });
      }
      this.pump();
      this.lastProblem = undefined;
    } catch (error) { this.reportProblem(error, "cron_config_invalid"); }
  }
  private pump() {
    while (!this.stopped && this.queue.length && this.active.size < this.config.cronMaxConcurrency) {
      const run = this.queue.shift()!, id = run.job.id, controller = new AbortController();
      const done = Promise.resolve().then(() => this.execute(run, controller.signal)).catch(error => {
        if (!controller.signal.aborted) this.reportProblem(error);
      }).finally(() => { this.active.delete(id); this.pump(); });
      this.active.set(id, { controller, done });
    }
  }
  private async execute({ job, expected, source, sourceChatKey, slot }: Run, signal: AbortSignal) {
    const { id, cwd, threadId } = job, chatKey = encodeChatKey(job.chatId, threadId), now = this.now(), time = now.toISOString();
    const { jobs, state, identity } = this.definitions(), current = jobs.find(j => j.id === id), last = state.jobs[id] ?? {};
    if (signal.aborted || !current) return;
    const { target, valid, key } = identity(current);
    if (key !== expected) return;
    const approvedFull = valid && last.approvedHash === expected;
    if (source === "scheduled") {
      if (job.at && (+now < Date.parse(job.at) || +now - Date.parse(job.at) > grace)) return;
      if (!approvedFull || !job.enabled || !job.preflight?.noAgent && +now < this.backoff) return;
      this.state.patch(id, { lastRunAt: time, lastTriggeredSlot: slot, atCompletedValue: job.at });
    }
    const base = { cwd, durationMs: 0, text: "" };
    let result: IsolatedTaskResult;
    try {
      const pre = job.preflight && await runCronPreflight({ config: job.preflight, expectedTarget: target ?? null, cwd, jobId: id, source, time, signal,
        allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile });
      if (pre && pre.outcome !== "continue") {
        result = { ...base, status: pre.outcome, text: "text" in pre ? pre.text : "stderr" in pre ? pre.stderr ?? "" : "",
          errorKind: "errorKind" in pre ? pre.errorKind : undefined, errorCode: "errorCode" in pre ? pre.errorCode : undefined };
      } else {
        const { model, effort } = this.model();
        result = await this.manager.runIsolatedTask({ ...job, mode: toCronExecutionMode(job.mode), chatKey, approvedFull, cronModel: model, cronEffort: effort,
          source, now, signal, preflightContext: pre?.context });
        if (result.errorKind === "rate_limited" || result.errorKind === "overloaded") {
          this.backoff = +this.now() + [5, 15, 30, 60][Math.min(3, this.strikes++)]! * minute;
        } else if (result.status === "ok" || result.status === "silent") this.strikes = this.backoff = 0;
      }
    } catch { result = { ...base, status: "error" }; }
    const visible = extractOutboundFiles(result.text).text.replace(/(?![\n\t\u200d])[\p{Cc}\p{Cf}]/gu, "");
    const summary = redactHistory(redactDiagnostics(visible)).trim();
    const failed = result.status === "error" || result.status === "timeout";
    const muted = failed && source === "scheduled" && last.lastErrorNotifiedAt && +now - Date.parse(last.lastErrorNotifiedAt) < 360 * minute;
    let status: CronRunStatus = result.status, notified = false;
    const messageIds: number[] = [];
    if (!signal.aborted && status !== "cancelled" && !muted && (status !== "silent" || source === "manual")) {
      let deliveryFailed = true;
      for (const ms of [0, 5000, 20000]) {
        try {
          if (ms) await (this.options.delay?.(ms, signal) ?? sleep(ms, undefined, { signal }));
          if (signal.aborted) break;
          const sent = await this.deliver(job, result, { signal, source, sourceChatKey, messageIds });
          if (sent !== "error") {
            deliveryFailed = false;
            notified = sent === "ok"; status = notified ? result.status : sent; break;
          }
        } catch { if (signal.aborted) break; }
        status = "error";
      }
      if (deliveryFailed && !signal.aborted) log("cron_delivery_failed");
    }
    if (signal.aborted) status = "cancelled";
    if (status !== "cancelled" && status !== "silent" && summary) appendHistory({ ...this.config, allowedRoots: this.config.allowedCwdRoots }, {
      role: "assistant", kind: "scheduled", origin: "scheduled", chatKey, threadId, sessionId: result.sessionId, cwd, text: `[cron: ${id}]\n${summary}` });
    const error = ["error", "timeout", "topic_not_found"].includes(status);
    this.state.update(s => {
      s.jobs[id] = { ...s.jobs[id], lastRunAt: time, lastStatus: status, consecutiveFailures: error ? (last.consecutiveFailures ?? 0) + 1 : 0,
        lastErrorNotifiedAt: error ? failed && notified ? this.now().toISOString() : last.lastErrorNotifiedAt : undefined };
      if (messageIds.length && summary && status === "ok") {
        s.recentBroadcasts.push({ jobId: id, jobName: redactHistory(job.name), chatKey, deliveredAt: this.now().toISOString(),
          summary: Buffer.from(summary).subarray(0, 2048).toString().replace(/\uFFFD$/, ""), messageIds: messageIds.slice(-100) });
        s.recentBroadcasts = s.recentBroadcasts.slice(-30);
      }
    });
  }
}
