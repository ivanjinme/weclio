import { stripVTControlCharacters } from "node:util";
import { cleanHistoryField } from "../../../core/text-redaction.js";
import { argumentsFor, brainFlags, flag, value } from "../../../core/args.js";
import type { BackupEntry } from "../../../bridge/memory/backups.js";
import type { MemoryBackupInspectResult, MemoryFailure, MemoryReadResult, MemoryRestoreResult, MemoryWriteResult } from "../../../bridge/memory/store.js";
import type { TopicMemorySummary } from "../../../bridge/memory/topics.js";

export const MEMORY_USAGE = `Usage: wanda memory read [--topic <slug>] [--json] [--env-file <path>]
       wanda memory write '<JSON>' [--topic <slug>] [--json] [--env-file <path>]
       wanda memory topics [--json] [--env-file <path>]
       wanda memory backups [--topic <slug>] [--json] [--env-file <path>]
       wanda memory backup-read <backup-id> [--json] [--env-file <path>]
       wanda memory restore <backup-id> [--yes|--apply] [--json] [--env-file <path>]
Write JSON: {"expectedVersion":"missing","op":"add","text":"A durable fact.\\n"}
patch: oldText + text; remove: oldText; batch: operations array (add/patch/remove).
Optional topic targets workspace/memory/<slug>.md (lowercase slug; plain Markdown, first line is its summary).
Read first; use the returned full SHA-256 version (or "missing"). add is a literal append.
Only exact unique oldText is accepted. No path arguments. Writes are cooperative, not an OS editor lock.`;

export type ParsedMemoryArgs =
  | { action: "read"; topic?: string; json: boolean; envFile?: string }
  | { action: "write"; topic?: string; input: unknown; json: boolean; envFile?: string }
  | { action: "topics"; json: boolean; envFile?: string }
  | { action: "backups"; topic?: string; json: boolean; envFile?: string }
  | { action: "backup-read"; backupId: string; json: boolean; envFile?: string }
  | { action: "restore"; backupId: string; yes: boolean; json: boolean; envFile?: string };

export function parseMemoryArgs(args: string[]): ParsedMemoryArgs {
  const action = args[0];
  if (action === "backup-read") {
    const { values, positionals } = argumentsFor(args.slice(1), brainFlags, true);
    if (positionals.length !== 1) throw new Error("usage");
    return { action, backupId: positionals[0]!, json: !!values.json, envFile: values["env-file"] };
  }
  if (action !== "read" && action !== "write" && action !== "topics" && action !== "backups" && action !== "restore") {
    throw new Error("usage");
  }
  const { values: v, positionals } = argumentsFor(args.slice(1), { ...brainFlags, yes: flag, apply: flag, topic: value }, true);
  const { topic, "env-file": envFile } = v, json = !!v.json, yes = !!(v.yes || v.apply), positional = positionals[0];
  if (v.yes && v.apply || yes && action !== "restore" || topic && (action === "restore" || action === "topics") ||
      positionals.length > (action === "write" || action === "restore" ? 1 : 0)) throw new Error("usage");
  if (action === "read") return { action, ...(topic !== undefined ? { topic } : {}), json, envFile };
  if (action === "topics") return { action, json, envFile };
  if (action === "backups") return { action, ...(topic !== undefined ? { topic } : {}), json, envFile };
  if (action === "restore") {
    if (positional === undefined) throw new Error("usage");
    return { action, backupId: positional, yes, json, envFile };
  }
  if (positional === undefined) throw new Error("usage");
  let input = JSON.parse(positional) as unknown;
  if (topic !== undefined) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("usage");
    const rec = input as Record<string, unknown>;
    if (rec.topic !== undefined && rec.topic !== topic) throw new Error("usage");
    input = { ...rec, topic };
  }
  return { action, ...(topic !== undefined ? { topic } : {}), input, json, envFile };
}

type BackupDisplay = Omit<MemoryBackupInspectResult, "text"> & { text?: string; safetyNote?: string };

// Inspection scans the complete, original snapshot before either output mode sees it.
export function displayBackup(result: MemoryBackupInspectResult | MemoryFailure): BackupDisplay | MemoryFailure {
  if (result.kind === "error") return result;
  const { text, ...metadata } = result;
  if (metadata.warnings?.includes("injection_pattern"))
    return { ...metadata, safetyNote: "Body omitted: possible prompt injection detected." };
  return { ...metadata, text: cleanHistoryField(stripVTControlCharacters(text)) };
}

export type MemoryCliResult =
  | BackupDisplay
  | MemoryReadResult
  | MemoryWriteResult
  | MemoryRestoreResult
  | { kind: "ok"; topics: TopicMemorySummary[]; skipped: boolean; truncated?: boolean }
  | { kind: "ok"; backups: BackupEntry[] }
  | MemoryFailure;

export function formatMemoryResult(result: MemoryCliResult): string {
  if (result.kind === "error") return JSON.stringify(result); // Closed errors/candidates, never native error text.
  if ("topics" in result) {
    if (!result.topics.length) return result.skipped ? "No valid topic memories (some unsafe entries skipped)." : "No topic memories in memory/.";
    return result.topics.map(t => `${t.topic} (${t.bytes}B, ${t.updatedAt.slice(0, 10)}) — ${t.summary}`).join("\n") +
      (result.truncated ? "\n[note] Topic scan reached the 256-file limit; additional entries were omitted." : "") +
      (result.skipped ? "\n[note] Some unsafe or malformed entries were skipped." : "");
  }
  if ("backups" in result) {
    if (!result.backups.length) return "No pre-write memory backups found.";
    return result.backups.map(b => `${b.id}  target=${b.target}  bytes=${b.bytes}  at=${b.createdAt}`).join("\n");
  }
  if ("entry" in result) {
    const { id, target, bytes } = result.entry;
    return `Backup: ${id} (${bytes}B)\ntarget: ${target}\nversion: ${result.version}\n` +
      `Direct restore: ${result.canDirectRestore ? "ready" : "blocked (" + result.blockedReason + ")"}` +
      (result.warnings ? "\nwarnings: " + result.warnings.join(", ") : "") + "\n\n" + (result.safetyNote ?? result.text);
  }
  if ("dryRun" in result) {
    if (result.dryRun) {
      const targetLine = result.targetPath ? `${result.target} (${result.targetPath})` : result.target;
      const status = result.canRestore === false ? `\nstatus: blocked (${result.blockedReason ?? "unavailable"})` : "\nstatus: ready (pass --yes to restore)";
      return `Restore preview (not applied):\nbackup: ${result.backup!.id} (${result.backup!.bytes}B, sha256:${result.backupVersion!.slice(0, 12)})\ntarget: ${targetLine} (exists=${result.currentExists}, bytes=${result.currentBytes})${status}`;
    }
    return `Restored ${result.target} from ${result.restoredFrom} (${result.bytes}/${result.limit} bytes, ${result.percent}%)\nversion: ${result.version}` +
      (result.backupId ? `\npre-restore backup: ${result.backupId}` : "");
  }
  const label = result.topic ? `memory/${result.topic}.md` : "MEMORY.md";
  return `${label}: ${result.bytes}/${result.limit} bytes (${result.percent}%)\nversion: ${result.version}` +
    ("text" in result
      ? `\nexists: ${result.exists}; truncated: ${result.truncated}` +
        (result.warnings?.length ? `\nwarnings: ${result.warnings.join(", ")}` : "") + `\n\n${result.text}`
      : "\nSaved." + (result.backupId ? `\nbackup: ${result.backupId}` : ""));
}
