import { basename } from "node:path";
import { redactHistory } from "../../core/text-redaction.js";
import type { ParsedLink } from "./markdown-links.js";

export interface KnowledgeBrokenLinkIssue {
  path: string;
  line: number;
  raw: string;
}

export type ConflictIssueReason = "sync_conflict" | "empty_file" | "oversized_file";

export interface KnowledgeConflictIssue {
  path: string;
  reason: ConflictIssueReason;
  bytes?: number;
}

const SYNC_CONFLICT_PATTERN = /(?:\.sync-conflict-|conflicted copy|\bconflict\s+copy\b|\(conflict\b)/i;
const ROOT_ORPHAN_EXEMPT = new Set(["readme.md", "agents.md"]);

export function isSyncConflict(path: string): boolean {
  return SYNC_CONFLICT_PATTERN.test(basename(path));
}

export function sizeConflict(path: string, bytes: number | undefined, limit: number): KnowledgeConflictIssue | undefined {
  if (bytes === 0) return { path, reason: "empty_file" };
  if (bytes !== undefined && bytes > limit) return { path, reason: "oversized_file", bytes };
}

export function staleCandidate(path: string, mtimeMs: number | undefined, cutoff: number) {
  if (mtimeMs !== undefined && mtimeMs < cutoff) return { path, mtimeMs };
}

export function isOrphan(rel: string, inboxPrefix: string | undefined, unread: ReadonlySet<string>,
  outlinks: ReadonlySet<string>, inlinks: ReadonlySet<string>): boolean {
  if (unread.has(rel) || ROOT_ORPHAN_EXEMPT.has(rel.toLowerCase())) return false;
  if (inboxPrefix && (rel === inboxPrefix || rel.startsWith(`${inboxPrefix}/`))) return false;
  return !outlinks.has(rel) && !inlinks.has(rel);
}

/** A line may be unsafe only in context (e.g. inside a multi-line credential).
 * Match against the full redacted document before exposing any link on it. */
export function brokenLinkChecker(path: string, raw: string, clean: (value: string, limit: number) => string) {
  const safeLines = new Set(redactHistory(raw).split(/\r?\n/)), rawLines = raw.split(/\r?\n/);
  return (link: ParsedLink): KnowledgeBrokenLinkIssue | undefined => {
    if (!safeLines.has(redactHistory(rawLines[link.line - 1] ?? ""))) return;
    return { path, line: link.line, raw: clean(link.raw, 180) };
  };
}
