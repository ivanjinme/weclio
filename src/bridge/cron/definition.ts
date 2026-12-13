import { resolve } from "node:path";
import { z } from "zod";
import { validateCwd } from "../../config.js";
import { hash, canonicalReview } from "../../core/canonical-hash.js";
import { optionalStat, readBoundedFile, writeFileAtomic } from "../../core/safe-fs.js";
import { capabilitiesFor, type AgentBackendKind } from "../../backend/types.js";
import { isProtectedStatePath, protectedStatePaths } from "../file-safety.js";
import { isSensitivePath } from "../../sensitive-paths.js";
import { isValidTimeZone, parseCronExpression } from "./expr.js";

export const MAX_SCHEDULES_BYTES = 128 * 1024, SCHEDULES_FILENAME = "schedules.json";
export const MAX_CRON_JOBS = 50;
export const idSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/);
export const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/)
  .refine(value => Number.isFinite(Date.parse(value)));
export const preflightSchema = z.strictObject({
  command: z.string().trim().min(1).max(1024).regex(/^[^\x00-\x1f\x7f]+$/),
  args: z.array(z.string().max(1024).refine(v => !v.includes("\0"))).max(32).optional(),
  timeoutSeconds: z.number().int().min(1).max(120).default(30), noAgent: z.boolean().default(false),
});
const jobSchema = z.object({
  id: idSchema, name: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().default(true),
  cron: z.string().transform(value => value.trim().split(/\s+/).join(" "))
    .refine(value => { try { parseCronExpression(value); return true; } catch { return false; } }).optional(),
  everyMinutes: z.number().int().min(1).max(10080).optional(), at: timestamp.optional(),
  timezone: z.string().refine(isValidTimeZone).optional(), prompt: z.string().trim().min(1).max(16000).optional(),
  chatId: z.number().int().positive().safe().optional(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().trim().min(1).optional(), mode: z.enum(["full", "auto", "accept-edits", "default", "plan"]).optional(),
  timeoutSeconds: z.number().int().min(30).max(3600).default(300), heartbeat: z.boolean().default(false),
  preflight: preflightSchema.optional(),
}).strict().refine(j => !!j.prompt || j.preflight?.noAgent === true)
  .refine(j => [j.cron, j.everyMinutes, j.at].filter(v => v !== undefined).length === 1)
  .refine(j => !j.cron || j.cron.length <= 448);
export const schedulesSchema = z.strictObject({ version: z.literal(1), jobs: z.array(jobSchema).max(MAX_CRON_JOBS) })
  .refine(c => new Set(c.jobs.map(j => j.id)).size === c.jobs.length);
export interface CronOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; allowedIds: Set<number>; agentBackend?: AgentBackendKind;
}
type Parsed = z.infer<typeof jobSchema>;
export type CronJob = Parsed & { chatId: number; name: string; prompt: string; cwd: string; mode: NonNullable<Parsed["mode"]> };
export const jobHash = (job: CronJob, agentBackend: AgentBackendKind) => hash(canonicalReview({ agentBackend, job }));

export function schedules(options: CronOptions) {
  const { defaultCwd, allowedRoots, stateFile, allowedIds } = options;
  const path = resolve(validateCwd(defaultCwd, allowedRoots, stateFile), SCHEDULES_FILENAME);
  const states = protectedStatePaths(stateFile);
  const file = optionalStat(path) && readBoundedFile(path, MAX_SCHEDULES_BYTES, {
    noFollow: true, singleLink: true, rejectBinary: true, allowedRoots, isSensitivePath,
    isProtectedStatePath: p => isProtectedStatePath(p, states),
  });
  const raw = file ? JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.data)) : { version: 1, jobs: [] };
  const guarded = capabilitiesFor(options.agentBackend ?? "agy").approval === "guarded";
  const jobs: CronJob[] = schedulesSchema.parse(raw).jobs.map(j => {
    const chatId = j.chatId ?? allowedIds.values().next().value;
    if (!chatId || !allowedIds.has(chatId)) throw new Error("invalid_destination");
    return { ...j, chatId, name: j.name ?? j.id, prompt: j.prompt ?? "", mode: j.mode ?? (guarded ? "plan" : "full"),
      cwd: validateCwd(j.cwd ?? defaultCwd, allowedRoots, stateFile) };
  });
  return { jobs, enable(job: CronJob, enabled: boolean) {
    if (job.enabled === enabled) return;
    raw.jobs[jobs.indexOf(job)].enabled = enabled;
    writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n", { expectedStat: file!.stat, maxBytes: MAX_SCHEDULES_BYTES });
    job.enabled = enabled;
  } };
}
