import { createHash } from "node:crypto";
import { z } from "zod";
import { AGENT_BACKENDS, DEFAULT_BACKEND, capabilitiesFor, type AgentBackendKind } from "../../backend/types.js";
import type { Config } from "../../config.js";
import { isPiProvider, piModelProvider, resolveExecutionIdentity } from "../session/execution-target.js";
import { isValidTimeZone, parseCronExpression } from "./expr.js";

export const MAX_CRON_JOBS = 50;
export type CronExecStatus = "ok" | "silent" | "error" | "timeout" | "cancelled";
export type CronDeliveryStatus = "pending" | "delivering" | "delivered" | "silent" | "failed" | "uncertain" | "topic_not_found" | "cancelled";
export type CronRunStatus = "ok" | "silent" | "error" | "timeout" | "cancelled" | "topic_not_found";
export const idSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/);
export const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/)
  .refine(value => Number.isFinite(Date.parse(value)));
const jobSchema = z.object({
  id: idSchema, name: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().default(true),
  cron: z.string().transform(value => value.trim().split(/\s+/).join(" "))
    .refine(value => { try { parseCronExpression(value); return true; } catch { return false; } }).optional(),
  everyMinutes: z.number().int().min(1).max(10080).optional(), at: timestamp.optional(),
  timezone: z.string().refine(isValidTimeZone).optional(), prompt: z.string().trim().min(1).max(16000).optional(),
  chatId: z.number().int().positive().safe().optional(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().trim().min(1).optional(), mode: z.enum(["full", "auto", "accept-edits", "default", "plan"]).optional(),
  backend: z.enum(AGENT_BACKENDS).optional(), provider: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(120).optional(), effort: z.string().trim().min(1).max(64).optional(),
  timeoutSeconds: z.number().int().min(30).max(3600).default(300), heartbeat: z.boolean().default(false),
  preflight: z.object({
    command: z.string().trim().min(1).max(1024),
    args: z.array(z.string().max(1024).refine(v => !v.includes("\0"))).max(32).optional(),
    timeoutSeconds: z.number().int().min(1).max(120).default(30), noAgent: z.boolean().default(false),
  }).strict().optional(),
  contextFrom: z.array(idSchema).min(1).max(5).optional(), mirrorToSession: z.boolean().optional(),
}).strict().refine(j => !!j.prompt || j.preflight?.noAgent === true)
  .refine(j => !j.contextFrom || (new Set(j.contextFrom).size === j.contextFrom.length && !j.contextFrom.includes(j.id))).refine(j => [j.cron, j.everyMinutes, j.at].filter(v => v !== undefined).length === 1)
  .refine(j => !j.cron || `${j.timezone ?? "local"}|${j.cron}|2000-01-01T00:00`.length <= 512);
export const schedulesSchema = z.object({ version: z.literal(1), jobs: z.array(jobSchema).max(MAX_CRON_JOBS) }).strict()
  .refine(c => new Set(c.jobs.map(j => j.id.toLowerCase())).size === c.jobs.length)
  .refine(c => c.jobs.every(j => !j.contextFrom || j.contextFrom.every(id => c.jobs.some(upstream => upstream.id === id))));
type ParsedJob = z.infer<typeof jobSchema>;
export type CronJob = ParsedJob & {
  mode: NonNullable<ParsedJob["mode"]>; name: string; chatId: number; cwd: string; prompt: string;
  approvalScope?: AgentBackendKind; backendDefaults?: { model?: string; effort?: string };
};

export type CronDefaults = Pick<Config, "agentBackend" | "piModel" | "piThinking" | "claudeModel" | "claudeEffort" | "codexModel" | "codexEffort">;

function backendDefaults(backend: AgentBackendKind, config: CronDefaults) {
  switch (backend) {
    case "agy": return {};
    case "pi": return { model: config.piModel, effort: config.piThinking };
    case "claude": return { model: config.claudeModel, effort: config.claudeEffort };
    case "codex": return { model: config.codexModel, effort: config.codexEffort };
  }
}

// Resolve once, before approval or queue acceptance. Never consult the live chat provider.
export function normalizeCronExecution(job: ParsedJob & { chatId: number; cwd: string }, defaults: CronDefaults): CronJob {
  const explicit = job.backend !== undefined || job.provider !== undefined;
  const identity = resolveExecutionIdentity(job, defaults.agentBackend ?? DEFAULT_BACKEND);
  const { backend, model } = identity;
  const guarded = capabilitiesFor(backend).approval === "guarded";
  const mode = job.mode ?? (guarded ? "plan" : "full");
  const base = { ...job, name: job.name ?? job.id, prompt: job.prompt ?? "", mode, model,
    ...(guarded && mode === "full" ? { approvalScope: backend } : {}) };
  // Legacy untagged adapters are agy-only. A local script has no model identity.
  if (!explicit && (!defaults.agentBackend || job.preflight?.noAgent)) return base;
  const configured = backendDefaults(backend, defaults);
  const inherited = { model: model ? undefined : configured.model || undefined, effort: job.effort ? undefined : configured.effort || undefined };
  const provider = backend === "pi" && !model ? piDefaultProvider(inherited.model) : identity.provider;
  return { ...base, backend, provider,
    ...(inherited.model || inherited.effort ? { backendDefaults: inherited } : {}) };
}

export function piDefaultProvider(model?: string): string | undefined {
  // Do not turn an opaque CLI preference into a mandatory model selection.
  return model && model.length > 120 ? undefined : piModelProvider(model);
}

export function quotaKey(job: Pick<CronJob, "backend" | "provider">): string | undefined {
  // A native Pi default has no known quota lane until get_state resolves a model.
  if (job.backend === "pi" && !isPiProvider(job.provider)) return undefined;
  return (job.backend ?? DEFAULT_BACKEND) + ":" + (job.provider ?? "subscription");
}

// Fixed field order and normalized schema defaults; enabled deliberately does not revoke approval.
export function approvalPayload(job: CronJob): Record<string, unknown> {
  const fields = ["id", "name", "cron", "everyMinutes", "at", "timezone", "prompt", "chatId", "threadId", "cwd", "mode", "model", "effort", "timeoutSeconds", "heartbeat"] as const;
  const payload: Record<string, unknown> = Object.fromEntries(fields.map(key => [key, job[key] ?? null]));
  // Do not serialize absent new fields (or false mirror): legacy approvals are byte-identical.
  if (job.preflight !== undefined) payload.preflight = {
    command: job.preflight.command, args: job.preflight.args ?? [],
    timeoutSeconds: job.preflight.timeoutSeconds, noAgent: job.preflight.noAgent,
  };
  if (job.contextFrom?.length) payload.contextFrom = job.contextFrom;
  if (job.mirrorToSession === true) payload.mirrorToSession = true;
  // Do not transfer a legacy implicit-full approval across a backend switch.
  if (job.approvalScope) payload.approvalScope = job.approvalScope;
  if (job.backend || job.provider) {
    payload.version = 2;
    payload.backend = job.backend;
    payload.provider = job.provider ?? null;
    if (job.backendDefaults) payload.backendDefaults = { model: job.backendDefaults.model, effort: job.backendDefaults.effort };
  }
  return payload;
}

export function jobDigest(job: CronJob): string {
  return createHash("sha256").update(JSON.stringify(approvalPayload(job))).digest("hex");
}

// v1 had no backend identity except the explicit full scope on Codex/Claude.
// Never infer an unscoped agent approval's origin from today's default backend.
export function legacyJobDigest(job: CronJob): string {
  return jobDigest({ ...job, backend: undefined, provider: undefined });
}
