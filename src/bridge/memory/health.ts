import { classifyMemoryBudget, DEFAULT_MEMORY_SOFT_LIMIT_BYTES, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES } from "../../core/memory-budget.js";
import { listMemoryBackups } from "./backups.js";
import { cleanMemoryText, type MemoryOptions, type MemoryWarning } from "./memory.js";
import { memoryRead } from "./store.js";
import { fitTopicIndex, MAX_AUTO_LOADED_TOPIC_BYTES, scanDormantTopics, scanTopics } from "./topics.js";

export interface MemoryHealthOptions { softLimitBytes?: number }
export type MemoryFileHealthStatus = "unreadable" | "missing" | "unsafe" | "oversized" | "soft_warn" | "ok";
export interface MemoryHealthSummary {
  softLimitBytes: number;
  hardLimitBytes: number;
  maxFileBytes: number;
  core: { status: MemoryFileHealthStatus; bytes?: number; percent?: number; warnings?: MemoryWarning[] };
  topics: {
    unavailable: boolean; total: number; indexed: number; omitted: number; dirTruncated: boolean;
    softWarn: number; oversized: number; wouldAutoLoadTruncate: number; unsafe: number; unreadable: number; totalBytes: number;
  };
  dormant: { total: number; totalBytes: number; unavailable: boolean; unreadable: number; dirTruncated: boolean };
  backups: { total: number; oversized: number; unavailable: boolean };
}

function inspectCore(options: MemoryOptions, softLimit: number): MemoryHealthSummary["core"] {
  const core = memoryRead(options);
  if (core.kind === "error") return { status: "unreadable" };
  if (!core.exists) return { status: "missing" };
  const { bytes, percent, warnings } = core;
  if (warnings?.length) return { status: "unsafe", bytes, percent, warnings };
  const budget = classifyMemoryBudget(bytes, softLimit);
  return { status: budget === "normal" ? "ok" : budget, bytes, percent };
}

/** Read-only diagnostics. Never return identifiers, content or filesystem errors. */
export function inspectMemoryHealth(options: MemoryOptions,
  { softLimitBytes = DEFAULT_MEMORY_SOFT_LIMIT_BYTES }: MemoryHealthOptions = {}): MemoryHealthSummary {
  classifyMemoryBudget(0, softLimitBytes); // Validate even when the workspace is empty.
  const core = inspectCore(options, softLimitBytes);
  let softWarn = 0, oversized = 0, wouldAutoLoadTruncate = 0, unsafe = 0, totalBytes = 0;
  const scan = scanTopics(options, (_topic, text, bytes, warnings) => {
    totalBytes += bytes;
    const budget = classifyMemoryBudget(bytes, softLimitBytes);
    if (budget === "soft_warn") softWarn++;
    if (budget === "oversized") oversized++;
    if (warnings.length) unsafe++;
    if (!warnings.includes("credential_pattern") && Buffer.byteLength(cleanMemoryText(text)) > MAX_AUTO_LOADED_TOPIC_BYTES)
      wouldAutoLoadTruncate++;
  });
  const { count, omitted } = fitTopicIndex(scan.topics);
  const backups = listMemoryBackups(options), dormant = scanDormantTopics(options);
  return {
    softLimitBytes, hardLimitBytes: MAX_MEMORY_BYTES, maxFileBytes: MAX_MEMORY_FILE_BYTES, core,
    topics: { unavailable: scan.unavailable, total: scan.topics.length, indexed: count, omitted,
      dirTruncated: scan.truncated, softWarn, oversized, wouldAutoLoadTruncate, unsafe, unreadable: scan.unreadable, totalBytes },
    dormant: { total: dormant.topics.length, totalBytes: dormant.topics.reduce((sum, row) => sum + row.bytes, 0),
      unavailable: dormant.unavailable || dormant.conflict, unreadable: dormant.unreadable, dirTruncated: dormant.truncated },
    backups: backups.kind === "error" ? { unavailable: true, total: 0, oversized: 0 } :
      { unavailable: false, total: backups.backups.length, oversized: backups.backups.filter(b => b.bytes > MAX_MEMORY_BYTES).length },
  };
}
