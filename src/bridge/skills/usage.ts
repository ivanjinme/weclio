import { acquireLock } from "../../core/file-lock.js";
import { optionalStat, readBoundedFile, writeFileAtomic } from "../../core/safe-fs.js";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, within } from "../../core/paths.js";
import { log } from "../../logger.js";
import { hasUnsafeDisplayControl } from "../../core/display-safety.js";
import { isValidSkillSupportingPath, readBotSkill, SKILL_NAME_PATTERN, type SkillOptions } from "./skills.js";

export const MAX_SKILL_USAGE_BYTES = 256 * 1024;
export const MAX_SKILL_USAGE_ENTRIES = 200;
export const SKILL_USAGE_FILENAME = "skill-usage.json";
export const SKILL_USAGE_LOCK_FILENAME = "skill-usage.lock";
export const USAGE_CHANNEL_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_USAGE_CHANNELS = 16;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export function isValidUsageChannel(channel: string): boolean {
  return USAGE_CHANNEL_PATTERN.test(channel) && !RESERVED_KEYS.has(channel);
}
export type SkillUsageChannels = { telegram: number; acp: number } & Record<string, number>;
export interface SkillUsageRecord {
  uses: number;
  explicitUses: number;
  turnFailures: number;
  firstUsedAt: string;
  lastUsedAt: string;
  channels: SkillUsageChannels;
  recentDays: string[];
}
export interface SkillUsageStore { version: 1; updatedAt: string; skills: Record<string, SkillUsageRecord> }
const iso = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s);
const channelsSchema = z.record(z.string().refine(isValidUsageChannel), count)
  .refine(c => Object.hasOwn(c, "telegram") && Object.hasOwn(c, "acp") && Object.keys(c).length <= MAX_USAGE_CHANNELS)
  .transform(c => c as SkillUsageChannels);
const recordSchema = z.object({
  uses: count, explicitUses: count, turnFailures: count, firstUsedAt: iso, lastUsedAt: iso,
  channels: channelsSchema, recentDays: z.array(day).max(30),
}).strict().refine(r => {
  const channelTotal = Object.values(r.channels).reduce((sum, n) => sum + n, 0);
  return r.explicitUses <= r.uses && r.turnFailures <= r.uses && channelTotal === r.uses &&
    r.firstUsedAt <= r.lastUsedAt && r.recentDays.every((d, i) => (!i || r.recentDays[i - 1]! < d) && d >= r.firstUsedAt.slice(0, 10) && d <= r.lastUsedAt.slice(0, 10));
});
const storeSchema = z.object({ version: z.literal(1), updatedAt: iso, skills: z.record(z.string().regex(SKILL_NAME_PATTERN), recordSchema) }).strict()
  .refine(s => Object.keys(s.skills).length <= MAX_SKILL_USAGE_ENTRIES && Object.values(s.skills).every(r => r.lastUsedAt <= s.updatedAt));
const empty = (): SkillUsageStore => ({ version: 1, updatedAt: "1970-01-01T00:00:00.000Z", skills: {} });
function fail(): never { throw new Error("skill_usage_state_invalid"); }
class CorruptUsageError extends Error {}
function reportInvalid(): void { try { log("skill_usage_state_invalid"); } catch { /* Observability never blocks a chat. */ } }

/** Pure lexical extraction, not command execution or filesystem canonicalization. */
export function extractSkillNamesFromToolUpdate(defaultCwd: string, update: Record<string, unknown>, allowedRoots?: string[], knowledgeRoot?: string, sessionCwd?: string): string[] {
  if (knowledgeRoot) return [...new Set([
    ...extractSkillNamesFromToolUpdate(defaultCwd, update, allowedRoots, undefined, sessionCwd),
    ...extractSkillNamesFromToolUpdate(knowledgeRoot, update, allowedRoots, undefined, sessionCwd),
  ])].sort();
  try {
    const expand = (p: string) => p === "~" ? homedir() : p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : p;
    if (hasUnsafeDisplayControl(defaultCwd) || !isAbsolute(expand(defaultCwd))) return [];
    const cwd = resolve(expand(defaultCwd)), root = resolve(cwd, ".agents/skills");
    const allowed = allowedRoots?.map(p => resolve(expand(p))) ?? [cwd];
    if (!allowed.some(p => within(root, p))) return [];
    const names = new Set<string>();
    const add = (raw: string, base: string) => {
      if (!raw || raw.includes("\\") || /[\p{Cc}\p{Cf}]/u.test(raw)) return;
      // Reject traversal rather than laundering an out-of-scope reference through resolve().
      if (raw.split("/").includes("..")) return;
      const p = resolve(base, expand(raw));
      if (!within(p, root) || !allowed.some(r => within(p, r))) return;
      const relative = p.slice(root.length + 1), split = relative.indexOf("/");
      if (split < 0) return;
      const name = relative.slice(0, split), file = relative.slice(split + 1);
      if (SKILL_NAME_PATTERN.test(name) && (file === "SKILL.md" || isValidSkillSupportingPath(file))) names.add(name);
    };
    const scan = (text: unknown, base: string) => {
      if (typeof text !== "string" || text.length > 256 * 1024) return;
      // Direct path values may contain spaces in DEFAULT_CWD; quoted command/title paths too.
      add(text, base);
      for (const m of text.matchAll(/"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'`<>|;&()=,]+)/g)) {
        add((m[1] ?? m[2] ?? m[3] ?? m[4])!, base);
      }
    };
    const raw = update.rawInput;
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    const origin = sessionCwd ?? cwd;
    if (!isAbsolute(origin) || hasUnsafeDisplayControl(origin)) return [];
    const requestedCwd = input?.cwd;
    const base = typeof requestedCwd === "string" && !hasUnsafeDisplayControl(requestedCwd) && !requestedCwd.split("/").includes("..")
      ? resolve(origin, expand(requestedCwd)) : origin;
    if (Array.isArray(update.locations)) for (const location of update.locations.slice(0, 256)) {
      if (location && typeof location === "object") scan((location as Record<string, unknown>).path, base);
    }
    if (input) for (const key of ["Path", "path", "file_path", "target_file", "CommandLine", "command", "args", "cwd"]) {
      const value = input[key];
      if (Array.isArray(value)) for (const part of value.slice(0, 256)) scan(part, base);
      else scan(value, base);
    }
    else scan(raw, origin);
    scan(update.title, base);
    return [...names].sort();
  } catch { return []; }
}

function usagePath(o: SkillOptions) {
  const dir = dirname(resolve(o.stateFile)), path = resolve(dir, SKILL_USAGE_FILENAME);
  if (within(canonicalPath(dir), canonicalPath(o.defaultCwd)) ||
    [path, resolve(dir, SKILL_USAGE_LOCK_FILENAME)].some(p => canonicalPath(p) === canonicalPath(o.stateFile))) fail();
  return path;
}
function load(path: string) {
  const stat = optionalStat(path);
  if (!stat) return { store: empty(), stat: null };
  if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o444)) fail();
  try {
    const file = readBoundedFile(path, MAX_SKILL_USAGE_BYTES, { noFollow: true, singleLink: true });
    const raw = JSON.parse(file.data.toString()) as unknown;
    // Reject invalid skill keys and prototype-reserved channel keys (notably "__proto__") before Zod parses.
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rawSkills = (raw as Record<string, unknown>).skills;
      if (rawSkills && typeof rawSkills === "object" && !Array.isArray(rawSkills)) {
        for (const skillKey of Object.keys(rawSkills)) {
          if (!SKILL_NAME_PATTERN.test(skillKey)) throw new CorruptUsageError();
          const record = (rawSkills as Record<string, unknown>)[skillKey];
          if (record && typeof record === "object" && !Array.isArray(record)) {
            const channels = (record as Record<string, unknown>).channels;
            if (channels && typeof channels === "object" && !Array.isArray(channels)) {
              for (const channelKey of Object.keys(channels)) {
                if (!isValidUsageChannel(channelKey)) throw new CorruptUsageError();
              }
            }
          }
        }
      }
    }
    return { store: storeSchema.parse(raw), stat: file.stat };
  } catch (e) {
    if (!(e instanceof SyntaxError || e instanceof z.ZodError || e instanceof CorruptUsageError || stat.size > MAX_SKILL_USAGE_BYTES)) throw e;
    reportInvalid(); return { store: empty(), stat, corrupt: true };
  }
}
export function readSkillUsage(options: SkillOptions): { kind: "ok"; store: SkillUsageStore; readOnly: boolean } | { kind: "degraded"; store: SkillUsageStore; readOnly: true } {
  try {
    const path = usagePath(options), snapshot = load(path);
    const lock = optionalStat(resolve(dirname(path), SKILL_USAGE_LOCK_FILENAME));
    if (lock && (!lock.isFile() || lock.nlink !== 1)) fail();
    const readOnly = !!lock;
    if (snapshot.corrupt) return { kind: "degraded", store: snapshot.store, readOnly: true };
    return { kind: "ok", store: snapshot.store, readOnly };
  } catch { reportInvalid(); return { kind: "degraded", store: empty(), readOnly: true }; }
}
export function recordSkillUsage(options: SkillOptions, input: {
  skills: string[]; channel: string; explicitSkills?: string[]; hadFailure: boolean; at?: Date;
}): { kind: "ok" | "noop" | "degraded" } {
  let lock;
  try {
    const skills = [...new Set(input.skills.filter(s => typeof s === "string" && SKILL_NAME_PATTERN.test(s)))].sort();
    if (!skills.length) return { kind: "noop" };
    if (typeof input.channel !== "string" || !isValidUsageChannel(input.channel) || typeof input.hadFailure !== "boolean" || skills.length > MAX_SKILL_USAGE_ENTRIES) fail();
    const at = (input.at ?? new Date()).toISOString();
    const path = usagePath(options);
    lock = acquireLock(resolve(dirname(path), SKILL_USAGE_LOCK_FILENAME));
    const { store, stat } = load(path);
    const explicit = new Set(input.explicitSkills ?? []);
    for (const name of skills) {
      const r = Object.hasOwn(store.skills, name) ? store.skills[name]! : {
        uses: 0, explicitUses: 0, turnFailures: 0, firstUsedAt: at, lastUsedAt: at,
        channels: { telegram: 0, acp: 0 }, recentDays: [],
      };
      r.uses++; r.channels[input.channel] = (Object.hasOwn(r.channels, input.channel) ? r.channels[input.channel]! : 0) + 1;
      if (explicit.has(name)) r.explicitUses++;
      if (input.hadFailure) r.turnFailures++;
      r.firstUsedAt = r.firstUsedAt < at ? r.firstUsedAt : at;
      r.lastUsedAt = r.lastUsedAt > at ? r.lastUsedAt : at;
      r.recentDays = [...new Set([...r.recentDays, at.slice(0, 10)])].sort().slice(-30);
      store.skills[name] = r;
    }
    const protectedNames = new Set(skills);
    const candidates = (Object.keys(store.skills).length > MAX_SKILL_USAGE_ENTRIES ? Object.keys(store.skills) : []).filter(n => !protectedNames.has(n)).map(name => ({ name,
      missing: readBotSkill(options, name).kind === "missing", at: store.skills[name]!.lastUsedAt,
    })).sort((a, b) => Number(b.missing) - Number(a.missing) || a.at.localeCompare(b.at) || a.name.localeCompare(b.name));
    while (Object.keys(store.skills).length > MAX_SKILL_USAGE_ENTRIES) {
      const candidate = candidates.shift(); if (!candidate) fail(); delete store.skills[candidate.name];
    }
    store.updatedAt = store.updatedAt > at ? store.updatedAt : at;
    lock.verify();
    writeFileAtomic(path, JSON.stringify(storeSchema.parse(store)) + "\n", { expectedStat: stat, maxBytes: MAX_SKILL_USAGE_BYTES, privateDirectory: true });
    return { kind: "ok" };
  } catch { reportInvalid(); return { kind: "degraded" }; }
  finally { lock?.release(); }
}
