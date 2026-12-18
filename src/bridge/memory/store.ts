import { unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, within } from "../../core/paths.js";
import { hash } from "../../core/canonical-hash.js";
import { acquireLock, LockError } from "../../core/file-lock.js";
import { fsyncDirectory, isMissing, optionalStat, sameNode, writeFileAtomic } from "../../core/safe-fs.js";
import { redactHistory } from "../../core/text-redaction.js";
import { TOPIC_NAME_RE, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, readMemoryFile, scanMemory, truncateMemory,
  type MemoryOptions, type MemoryWarning, type RawMemory } from "./memory.js";
import { createMemoryBackup, readMemoryBackup, type BackupEntry } from "./backups.js";
import { validTopicSlug } from "./topics.js";

const text = z.string().refine(v => v.isWellFormed() && !v.includes("\0") && Buffer.byteLength(v) <= MAX_MEMORY_FILE_BYTES);
const required = text.min(1);
const operation = [
  z.strictObject({ op: z.literal("add"), text: required }),
  z.strictObject({ op: z.literal("patch"), oldText: required, text }),
  z.strictObject({ op: z.literal("remove"), oldText: required }),
] as const;
const op = z.discriminatedUnion("op", operation);
const target = { expectedVersion: z.string().regex(/^(?:missing|[a-f0-9]{64})$/), topic: z.string().regex(TOPIC_NAME_RE).optional() };
const replaceSchema = z.strictObject({ ...target, text });
const removeSchema = z.strictObject({ expectedVersion: z.string().regex(/^[a-f0-9]{64}$/), topic: z.string().regex(TOPIC_NAME_RE) });
const inputSchema = z.discriminatedUnion("op", [
  operation[0].extend(target), operation[1].extend(target), operation[2].extend(target),
  z.strictObject({ ...target, op: z.literal("batch"), operations: z.array(op).min(1).max(32) }),
]);
export type MemoryWriteInput = z.infer<typeof inputSchema>;
export interface MemoryFailure {
  kind: "error"; error: string; message: string; target?: string; version?: string; candidates?: string[]; warnings?: MemoryWarning[]; stopRetry?: boolean;
}
export interface MemoryReadResult {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean; exists: boolean; version: string; warnings?: MemoryWarning[];
  topic?: string;
}
export interface MemoryWriteResult {
  kind: "ok"; version: string; bytes: number; limit: number; percent: number; exists: true; topic?: string; backupId?: string;
}
export interface MemoryRemoveResult {
  kind: "ok"; topic: string; deleted: true; previousVersion: string; backupId?: string;
}
export interface MemoryRestoreResult {
  kind: "ok"; dryRun: boolean; target: string; targetPath?: string; topic?: string;
  backup?: BackupEntry; backupVersion?: string; currentExists?: boolean; currentVersion?: string; currentBytes?: number;
  canRestore?: boolean; blockedReason?: string;
  restoredFrom?: string; version?: string; bytes?: number; limit?: number; percent?: number; backupId?: string;
}
function failure(error: string, message: string, extra: Partial<MemoryFailure> = {}): MemoryFailure { return { kind: "error", error, message, ...extra }; }
const targetLabel = (topic?: string) => topic ? `memory/${topic}.md` : "MEMORY.md";
function metrics(bytes: number) { return { bytes, limit: MAX_MEMORY_BYTES, percent: Math.round(bytes / MAX_MEMORY_BYTES * 100) }; }
export function memoryRead(options: MemoryOptions, topic?: string): MemoryReadResult | MemoryFailure {
  if (topic !== undefined && !validTopicSlug(topic)) {
    return failure("invalid_input", "Topic name must be a lowercase slug (a-z, 0-9, -, _, max 48 chars).");
  }
  try {
    const raw = readMemoryFile(memoryLocation(options, topic)), warnings = scanMemory(raw.text);
    return { kind: "ok", text: truncateMemory(raw.text), ...metrics(raw.data.length), truncated: raw.data.length > MAX_MEMORY_BYTES,
      exists: raw.exists, version: raw.version, ...(topic ? { topic } : {}), ...(warnings.length ? { warnings } : {}) };
  } catch { return failure("unavailable", "Cannot safely read memory."); }
}
// Redact the WHOLE source before clipping, so a clipped credential cannot evade redaction.
function candidates(text: string): string[] {
  return redactHistory(text).split(/\r?\n/).filter(line => line.trim()).slice(0, 3)
    .map(line => scanMemory(line).includes("injection_pattern") ? "[unsafe reference omitted]" : Array.from(line).slice(0, 160).join(""));
}
export function isOverMemoryBudget(nextBytes: number, originalBytes: number): boolean {
  return nextBytes > MAX_MEMORY_BYTES && (originalBytes <= MAX_MEMORY_BYTES || nextBytes >= originalBytes);
}

/** Pure preview shared by manual review and the cooperative writer. No disk side effects. */
export function previewMemoryWrite(original: string, input: MemoryWriteInput): { kind: "ok"; text: string } | MemoryFailure {
  const target = targetLabel(input.topic);
  let text = original;
  for (const op of input.op === "batch" ? input.operations : [input]) {
    if (op.op === "add") text += op.text;
    else {
      const at = text.indexOf(op.oldText);
      if (at < 0 || text.indexOf(op.oldText, at + 1) >= 0) {
        const hint = at < 0 && !input.topic ? " Pass topic if targeting a memory/<slug>.md file;" : "";
        return failure(
          at < 0 ? "no_match" : "multiple_matches",
          `${at < 0 ? `oldText was not found in ${target}.` : `oldText matched multiple times in ${target}.`}${hint} oldText must match exactly once. Candidates are read-only references, not replacements.`,
          { target, candidates: candidates(text) },
        );
      }
      text = text.slice(0, at) + (op.op === "patch" ? op.text : "") + text.slice(at + op.oldText.length);
    }
    if (Buffer.byteLength(text) > MAX_MEMORY_FILE_BYTES * 2) return failure("budget", "Intermediate batch exceeds the safety budget.", { target });
  }
  if (!text.isWellFormed()) return failure("invalid_text", "An operation would split a Unicode character.", { target });
  return previewText(text, Buffer.byteLength(original), target);
}
function previewText(text: string, originalBytes: number, target: string): ReturnType<typeof previewMemoryWrite> {
  const warnings = scanMemory(text), bytes = Buffer.byteLength(text);
  if (warnings.length) return failure("unsafe_content", "Memory safety scan rejected the result; sensitive content is not echoed.", { target, warnings });
  if (isOverMemoryBudget(bytes, originalBytes))
    return failure("budget", "Memory must fit 16 KiB; an already oversized file must strictly shrink.", { target });
  return { kind: "ok", text };
}
function withLockedMemory<T>(options: MemoryOptions, topic: string | undefined,
  mutate: (path: string, raw: RawMemory, verify: () => void) => T | MemoryFailure): T | MemoryFailure {
  let lock: ReturnType<typeof acquireLock> | undefined;
  const target = targetLabel(topic);
  try {
    const path = memoryLocation(options, topic), dir = dirname(resolve(options.stateFile));
    if (within(canonicalPath(dir), canonicalPath(options.defaultCwd))) throw new Error("invalid_state");
    lock = acquireLock(resolve(dir, "memory.lock"));
    return mutate(path, readMemoryFile(path, true), () => {
      lock!.verify();
      if (memoryLocation(options, topic) !== path) throw new Error("file_changed");
    });
  } catch (error) {
    if (error instanceof LockError && error.reason === "occupied") return failure("lock_timeout", "Memory is busy; retry later.", { target });
    if (error instanceof Error && ["file_exists", "file_changed"].includes(error.message))
      return failure("conflict", `Target ${target} changed during write. Read again before retrying.`, { target });
    return failure("unavailable", "Memory or pre-write backup is unavailable.", { target });
  } finally { lock?.release(); }
}

function replace(options: MemoryOptions, topic: string | undefined, prepare: (raw: RawMemory) => ReturnType<typeof previewMemoryWrite>): MemoryWriteResult | MemoryFailure {
  const target = targetLabel(topic);
  return withLockedMemory<MemoryWriteResult>(options, topic, (path, raw, beforePublish) => {
    const preview = prepare(raw);
    if (preview.kind === "error") return { ...preview, target, version: raw.version };
    const data = Buffer.from(preview.text);
    const backupId = raw.data.length > 0 && !raw.data.equals(data) ? createMemoryBackup(options, topic, raw) : undefined;
    const written = writeFileAtomic(path, data, { expectedStat: raw.stat ?? null, maxBytes: MAX_MEMORY_FILE_BYTES, beforePublish });
    if (written.uncertain) return failure("uncertain", "Memory was replaced but durability is uncertain. Read again before retrying.", { target, stopRetry: true });
    return { kind: "ok", exists: true, version: hash(data), ...metrics(data.length), ...(topic ? { topic } : {}), ...(backupId ? { backupId } : {}) };
  });
}

function versionConflict(topic: string | undefined, version: string) {
  const target = targetLabel(topic);
  return failure("conflict", topic
    ? `Target ${target} changed (version mismatch). Read again and review before retrying.`
    : "Target MEMORY.md changed (version mismatch). Pass topic if targeting a memory/<slug>.md file; read again and review before retrying.",
    { target, version });
}

export function memoryWrite(options: MemoryOptions, value: unknown): MemoryWriteResult | MemoryFailure {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use expectedVersion, an optional topic slug and exact add/patch/remove or up to 32 batch operations.");
  const input = parsed.data;
  return replace(options, input.topic, raw => raw.version !== input.expectedVersion
    ? versionConflict(input.topic, raw.version)
    : previewMemoryWrite(raw.text, input));
}

export function memoryReplace(options: MemoryOptions, value: unknown): MemoryWriteResult | MemoryFailure {
  const parsed = replaceSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use expectedVersion, an optional topic slug and replacement text.");
  const { topic, expectedVersion, text } = parsed.data;
  return replace(options, topic, raw => raw.version !== expectedVersion
    ? versionConflict(topic, raw.version)
    : previewText(text, raw.data.length, targetLabel(topic)));
}

export function memoryRemove(options: MemoryOptions, value: unknown): MemoryRemoveResult | MemoryFailure {
  const parsed = removeSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use a topic slug and the existing file's expectedVersion.");
  const { topic, expectedVersion } = parsed.data;
  return withLockedMemory<MemoryRemoveResult>(options, topic, (path, raw, verify) => {
    if (!raw.stat || raw.version !== expectedVersion) return versionConflict(topic, raw.version);
    const backupId = raw.data.length ? createMemoryBackup(options, topic, raw) : undefined;
    verify();
    const current = optionalStat(path);
    if (!current) return versionConflict(topic, "missing");
    if (!sameNode(current, raw.stat) || current.nlink !== 1 ||
        current.size !== raw.stat.size || current.mtimeMs !== raw.stat.mtimeMs) throw new Error("file_changed");
    try { unlinkSync(path); }
    catch (error) { if (isMissing(error)) return versionConflict(topic, "missing"); throw error; }
    try { fsyncDirectory(dirname(path)); }
    catch { return failure("uncertain", "Memory was removed but durability is uncertain. Read again before retrying.", { target: targetLabel(topic), stopRetry: true }); }
    return { kind: "ok", topic, deleted: true, previousVersion: raw.version, ...(backupId ? { backupId } : {}) };
  });
}

export type MemoryBackupBlockedReason = "budget" | "unsafe_content" | "target_unavailable";
export interface MemoryBackupInspectResult {
  kind: "ok";
  entry: BackupEntry;
  version: string;
  text: string;
  warnings?: MemoryWarning[];
  canDirectRestore: boolean;
  blockedReason?: MemoryBackupBlockedReason;
  currentExists?: boolean;
  currentBytes?: number;
  currentVersion?: string;
}

function restoreBlock(entry: BackupEntry, warnings: MemoryWarning[], current: RawMemory) {
  if (warnings.length) return "unsafe_content";
  if (isOverMemoryBudget(entry.bytes, current.data.length)) return "budget";
}

/** Trusted, authorized hosts only. Returns the full, unredacted snapshot; not for MCP model tools. */
export function inspectMemoryBackup(options: MemoryOptions, id: string): MemoryBackupInspectResult | MemoryFailure {
  const backup = readMemoryBackup(options, id);
  if (backup.kind === "error") return backup;
  const { entry, text, version } = backup, warnings = scanMemory(text);
  const snapshot = { kind: "ok" as const, entry, text, version, ...(warnings.length ? { warnings } : {}) };
  try {
    const current = readMemoryFile(memoryLocation(options, entry.topic), true);
    const blockedReason = restoreBlock(entry, warnings, current);
    return { ...snapshot, currentExists: current.exists, currentBytes: current.data.length, currentVersion: current.version,
      canDirectRestore: !blockedReason, ...(blockedReason ? { blockedReason } : {}) };
  } catch {
    return { ...snapshot, canDirectRestore: false, blockedReason: "target_unavailable" };
  }
}

export function memoryRestore(options: MemoryOptions, id: string, apply = false): MemoryRestoreResult | MemoryFailure {
  const backup = readMemoryBackup(options, id);
  if (backup.kind === "error") return backup;
  const { topic, target } = backup.entry;
  const check = (raw: RawMemory) => {
    const warnings = scanMemory(backup.text);
    const reason = restoreBlock(backup.entry, warnings, raw);
    if (reason === "unsafe_content") return failure(reason, "Unsafe backup content.", { warnings });
    if (reason === "budget") return failure(reason, "Backup exceeds the 16 KiB memory budget.");
    return { kind: "ok" as const, text: backup.text };
  };
  try {
    const targetPath = memoryLocation(options, topic);
    if (apply) {
      const saved = replace(options, topic, check);
      return saved.kind === "error" ? saved : { ...saved, target, targetPath, restoredFrom: id, dryRun: false };
    }
    const raw = readMemoryFile(targetPath, true), preview = check(raw);
    return { kind: "ok", dryRun: true, topic, target, targetPath, backup: backup.entry, backupVersion: backup.version,
      currentExists: raw.exists, currentVersion: raw.version, currentBytes: raw.data.length, canRestore: preview.kind === "ok",
      ...(preview.kind === "error" ? { blockedReason: preview.error } : {}) };
  } catch { return failure("unavailable", "Cannot inspect target memory."); }
}
