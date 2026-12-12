import { lstatSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { validateCwd } from "../../config.js";
import { canonicalPath, within } from "../../path-utils.js";
import { log } from "../../logger.js";
import { isSensitivePath } from "../../sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../file-safety.js";
import { fail, directories, verifyDirectories, readSafe, atomicWrite } from "../secure-json-file.js";
import { optionalStat } from "../safe-io.js";
import { schedulesSchema, normalizeCronExecution, type CronDefaults, type CronJob } from "./definition.js";

export const SCHEDULES_FILENAME = "schedules.json";
export const MAX_SCHEDULES_BYTES = 128 * 1024;
export interface CronOptions {
  knowledgeRoot?: string;
  defaultCwd: string; allowedRoots: string[]; stateFile: string; allowedIds: Set<number>;
}
export type SchedulesResult = { kind: "invalid" } | { kind: "ok"; config: { version: 1; jobs: CronJob[] }; exists: boolean };
function checkSchedulePath(options: CronOptions, path: string): void {
  const canonical = canonicalPath(path), roots = options.allowedRoots.map(canonicalPath);
  const lexical = [...options.allowedRoots.map(p => resolve(p)), ...roots];
  if (!lexical.some(r => within(path, r)) || !roots.some(r => within(canonical, r))) fail();
  const states = protectedStatePaths(options.stateFile);
  for (const name of [path, canonical]) for (let p = name;; p = dirname(p)) {
    if (isSensitivePath(p) || isProtectedStatePath(p, states)) fail();
    if (dirname(p) === p) break;
  }
}
export class SchedulesStore {
  private signature = "";
  constructor(readonly options: CronOptions, private defaults: CronDefaults = {}) {}
  private readCurrent(): { result: Extract<SchedulesResult, { kind: "ok" }>; raw?: { version: 1; jobs: Array<Record<string, unknown>> }; stat?: Stats } {
    const path = resolve(this.options.defaultCwd, SCHEDULES_FILENAME);
    checkSchedulePath(this.options, path);
    if (!optionalStat(path)) {
      this.signature = "missing";
      return { result: { kind: "ok", config: { version: 1, jobs: [] }, exists: false } };
    }
    const { data, stat } = readSafe(path, MAX_SCHEDULES_BYTES);
    checkSchedulePath(this.options, path);
    const signature = createHash("sha256").update(data).digest("hex");
    try {
      const raw = JSON.parse(data.toString("utf8")), parsed = schedulesSchema.parse(raw);
      const jobs = parsed.jobs.map(job => {
        const chatId = job.chatId ?? this.options.allowedIds.values().next().value;
        if (!chatId || !this.options.allowedIds.has(chatId)) fail();
        return normalizeCronExecution({ ...job, chatId,
          cwd: validateCwd(job.cwd ?? this.options.defaultCwd, this.options.allowedRoots, this.options.stateFile) }, this.defaults);
      });
      this.signature = "ok:" + signature;
      return { result: { kind: "ok", config: { version: 1, jobs }, exists: true }, raw, stat };
    } catch { this.invalid(signature); throw new Error("invalid_cron_config_logged"); }
  }
  private invalid(signature: string): void {
    if (this.signature !== "invalid:" + signature) log("cron_config_invalid");
    this.signature = "invalid:" + signature;
  }
  read(): SchedulesResult {
    try { return this.readCurrent().result; }
    catch (e) {
      if (!(e instanceof Error && e.message === "invalid_cron_config_logged")) {
        let signature = "unsafe";
        try { const s = lstatSync(resolve(this.options.defaultCwd, SCHEDULES_FILENAME)); signature += `:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`; } catch { /* Stable failure state. */ }
        this.invalid(signature);
      }
      return { kind: "invalid" };
    }
  }
  setEnabled(id: string, enabled: boolean): "ok" | "missing" | "invalid" {
    try {
      const path = resolve(this.options.defaultCwd, SCHEDULES_FILENAME), dirs = directories(path);
      const current = this.readCurrent();
      if (!current.raw) return "missing";
      const job = current.raw.jobs.find(j => j.id === id.toLowerCase());
      if (!job) return "missing";
      job.enabled = enabled;
      checkSchedulePath(this.options, path); verifyDirectories(dirs);
      const data = JSON.stringify(current.raw, null, 2) + "\n";
      if (Buffer.byteLength(data) > MAX_SCHEDULES_BYTES) fail();
      atomicWrite(path, data, dirs, current.stat);
      return this.read().kind === "ok" ? "ok" : "invalid";
    } catch (e) {
      if (!(e instanceof Error && e.message === "invalid_cron_config_logged")) this.invalid("write_failed");
      return "invalid";
    }
  }
}
