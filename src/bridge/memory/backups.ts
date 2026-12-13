import { randomBytes } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../core/paths.js";
import { optionalStat, writeFileAtomic } from "../../core/safe-fs.js";
import { MAX_MEMORY_FILE_BYTES, readMemoryFile, type MemoryOptions, type RawMemory } from "./memory.js";
import { validTopicSlug } from "./topics.js";
export const MEMORY_BACKUPS_DIR = "memory-backups";
export const MAX_MEMORY_BACKUPS_PER_TARGET = 10;
export const MAX_MEMORY_BACKUPS_TOTAL = 100;

// Example: MEMORY.20261211T112030123Z.abcdef012345.9f2a.md
//          topic.wanda.20261211T112030123Z.abcdef012345.9f2a.md
const BACKUP_FILENAME_RE = /^(MEMORY|topic\.([a-z0-9][a-z0-9_-]{0,47}))\.(\d{8}T\d{9}Z)\.([a-f0-9]{12})\.([a-f0-9]{4})\.md$/;

export interface BackupEntry {
  id: string;
  target: string;
  topic?: string;
  createdAt: string;
  bytes: number;
  versionPrefix: string;
}

function directory(options: MemoryOptions) {
  const state = dirname(resolve(options.stateFile)), dir = resolve(state, MEMORY_BACKUPS_DIR);
  const stat = optionalStat(dir);
  if (within(canonicalPath(state), canonicalPath(options.defaultCwd)) || optionalStat(state)?.isDirectory() === false ||
      stat && (!stat.isDirectory() || stat.mode & 0o077)) throw new Error("backup_unavailable");
  return resolve(canonicalPath(state), MEMORY_BACKUPS_DIR);
}
function parse(id: string, bytes: number): BackupEntry | undefined {
  const match = BACKUP_FILENAME_RE.exec(id);
  if (!match) return;
  const [, , topic, stamp, prefix] = match;
  const createdAt = stamp!.replace(/^(....)(..)(..)T(..)(..)(..)(...)Z$/, "$1-$2-$3T$4:$5:$6.$7Z");
  if (!Number.isFinite(Date.parse(createdAt))) return;
  return { id, target: topic ? "memory/" + topic + ".md" : "MEMORY.md", ...(topic ? { topic } : {}),
    bytes, createdAt, versionPrefix: prefix! };
}
const failure = (error: string) => ({ kind: "error" as const, error, message: "Memory backup: " + error });
function entries(dir: string) {
  const result: BackupEntry[] = [];
  if (optionalStat(dir)) for (const id of readdirSync(dir)) {
    const entry = parse(id, 0);
    if (!entry) continue;
    const stat = optionalStat(resolve(dir, id));
    if (stat?.isFile() && stat.nlink === 1 && !(stat.mode & 0o077)) result.push({ ...entry, bytes: stat.size });
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}
export function listMemoryBackups(options: MemoryOptions, topic?: string) {
  if (topic !== undefined && !validTopicSlug(topic)) return failure("invalid_input");
  try { return { kind: "ok" as const, backups: entries(directory(options)).filter(b => !topic || b.topic === topic) }; }
  catch { return failure("unavailable"); }
}
export function readMemoryBackup(options: MemoryOptions, id: string) {
  const entry = parse(id, 0);
  if (!entry) return failure("invalid_input");
  try {
    const raw = readMemoryFile(resolve(directory(options), id), true);
    if (!raw.exists) return failure("missing");
    if (raw.stat!.mode & 0o077) return failure("unavailable");
    if (!raw.data.length || !raw.version.startsWith(entry.versionPrefix)) return failure("corrupt_backup");
    return { kind: "ok" as const, ...raw, entry: { ...entry, bytes: raw.data.length } };
  } catch { return failure("unavailable"); }
}
export function createMemoryBackup(options: MemoryOptions, topic: string | undefined, raw: RawMemory) {
  const dir = directory(options), previous = entries(dir);
  // Preserve a total order even for multiple writes in the same millisecond.
  const stamp = new Date(Math.max(Date.now(), previous.length ? Date.parse(previous[0]!.createdAt) + 1 : 0)).toISOString().replace(/[-:.]/g, "");
  const id = [topic ? "topic." + topic : "MEMORY", stamp, raw.version.slice(0, 12), randomBytes(2).toString("hex"), "md"].join(".");
  const written = writeFileAtomic(resolve(dir, id), raw.data, { expectedStat: null, maxBytes: MAX_MEMORY_FILE_BYTES });
  if (written.uncertain) throw new Error("backup_unavailable");
  let total = 1, matching = 1;
  for (const entry of previous) {
    if (entry.topic === topic) matching++;
    if (entry.topic !== topic || matching <= MAX_MEMORY_BACKUPS_PER_TARGET) {
      if (++total <= MAX_MEMORY_BACKUPS_TOTAL) continue;
    }
    try { unlinkSync(resolve(dir, entry.id)); } catch { /* Retry retention on the next change. */ }
  }
  return id;
}
