import { basename, relative, resolve } from "node:path";
import { z } from "zod";
import { inspectFrontmatter, type FrontmatterIssueReason } from "./frontmatter-lint.js";
import { buildLinkIndex, extractMarkdownLinks, formatUtcTimestamp, openKnowledgeContext, probeInbox,
  readNote, resolveLinkTarget, scopeFields, truncateResponse, visibleLines, walkVault, type KnowledgeBaseOptions } from "./fs.js";

export { inspectFrontmatter, type FrontmatterIssueReason };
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

export interface KnowledgeHealthOptions extends KnowledgeBaseOptions {
  /** Optional internal/test budget overrides (never exposed to MCP tool arguments). */
  limits?: {
    files?: number;
    entries?: number;
    readBytes?: number;
    milliseconds?: number;
    responseBytes?: number;
  };
}
export type KnowledgeHealthCheck = "broken_links" | "orphans" | "frontmatter" | "conflicts" | "stale";

export const ALL_KNOWLEDGE_HEALTH_CHECKS: readonly KnowledgeHealthCheck[] = [
  "broken_links", "orphans", "frontmatter", "conflicts", "stale",
] as const;

export interface KnowledgeHealthInput {
  scope?: string;
  checks?: KnowledgeHealthCheck[];
  staleDays?: number;
  maxBytes?: number;
  includeArchive?: boolean;
  limitPerCheck?: number;
}

export interface KnowledgeFrontmatterIssue {
  path: string;
  reason: FrontmatterIssueReason;
}

export interface KnowledgeStaleIssue {
  path: string;
  updatedAt: string;
}

export interface KnowledgeIncompleteNotice {
  incomplete: true;
  message: string;
}

export type KnowledgeHealthResult = { kind: "error"; error: string; message: string } | {
  kind: "ok";
  engine: "rg" | "node";
  scope: string;
  scanned: { markdownFiles: number; allFiles: number; durationMs: number; budgetReached: boolean };
  summary: Partial<Record<KnowledgeHealthCheck, number>>;
  issues: {
    broken_links?: KnowledgeBrokenLinkIssue[];
    orphans?: string[];
    frontmatter?: KnowledgeFrontmatterIssue[];
    conflicts?: KnowledgeConflictIssue[];
    stale?: KnowledgeStaleIssue[];
  };
  truncated: Partial<Record<KnowledgeHealthCheck, boolean>>;
  incomplete?: {
    broken_links?: KnowledgeIncompleteNotice;
    orphans?: KnowledgeIncompleteNotice;
  };
};

export const KNOWLEDGE_HEALTH_LIMITS = {
  files: 10000,
  entries: 20000,
  depth: 12,
  defaultMaxBytes: 512 * 1024,
  minMaxBytes: 65536,
  maxMaxBytes: 20 * 1024 * 1024,
  readBytes: 12 * 1024 * 1024,
  milliseconds: 6000,
  rgBytes: 8 * 1024 * 1024,
  responseBytes: 10 * 1024,
  defaultStaleDays: 90,
  defaultLimitPerCheck: 15,
} as const;

const FAILURE = (error: string, message: string): KnowledgeHealthResult => ({ kind: "error", error, message });


const schema = z.strictObject({ ...scopeFields, checks: z.array(z.enum(ALL_KNOWLEDGE_HEALTH_CHECKS)).min(1).max(5).optional(),
  staleDays: z.int().min(1).max(3650).optional(), limitPerCheck: z.int().min(1).max(30).optional(),
  maxBytes: z.int().min(KNOWLEDGE_HEALTH_LIMITS.minMaxBytes).max(KNOWLEDGE_HEALTH_LIMITS.maxMaxBytes).optional(),
});
type Report = Extract<KnowledgeHealthResult, { kind: "ok" }>;

export function knowledgeHealth(options: KnowledgeHealthOptions, input: unknown = {}): KnowledgeHealthResult {
  try {
    if (!options.knowledgeRoot) return FAILURE("unavailable", "Knowledge health check unavailable or disabled.");
    const args = schema.safeParse(input).data;
    if (!args) return FAILURE("invalid_input", "Invalid knowledge health arguments.");

    const start = performance.now();
    const limits = { ...KNOWLEDGE_HEALTH_LIMITS, ...options.limits };
    const checks = new Set<KnowledgeHealthCheck>(args.checks ?? ALL_KNOWLEDGE_HEALTH_CHECKS);
    const staleDays = args.staleDays ?? limits.defaultStaleDays;
    const maxBytes = args.maxBytes ?? limits.defaultMaxBytes;
    const includeArchive = Boolean(args.includeArchive);
    const limitPerCheck = args.limitPerCheck ?? limits.defaultLimitPerCheck;

    const ctx = openKnowledgeContext(options, undefined, includeArchive), { root, clean } = ctx;
    const scope = resolve(root, args.scope ?? ""), scopeRel = relative(root, scope);
    ctx.check(scope, true);
    const orphans = checks.has("orphans"), broken = checks.has("broken_links"), graph = orphans || broken;
    const vault = walkVault(ctx, graph ? root : scope, limits), { files, stats, expired } = vault;
    const index = graph ? buildLinkIndex(files) : undefined;
    const local = (p: string) => !scopeRel || p.startsWith(scopeRel + "/");
    const scoped = files.filter(local).sort(), markdown = scoped.filter(p => /\.md$/i.test(p));
    const connected = new Set<string>(), cutoff = Date.now() - staleDays * 86400000;
    const issues: Report["issues"] = {}, summary: Report["summary"] = {}, truncated: Report["truncated"] = {};
    const incomplete: NonNullable<Report["incomplete"]> = {};
    for (const key of checks) issues[key] = [];
    if (issues.conflicts) for (const path of scoped) {
      const bytes = stats.get(path)!.size;
      if (SYNC_CONFLICT_PATTERN.test(basename(path))) issues.conflicts.push({ path, reason: "sync_conflict" });
      if (!/\.md$/i.test(path)) continue;
      if (!bytes) issues.conflicts.push({ path, reason: "empty_file" });
      if (bytes > maxBytes) issues.conflicts.push({ path, reason: "oversized_file", bytes });
    }
    const time = (p: string) => stats.get(p)!.mtimeMs;
    if (issues.stale) issues.stale = markdown.filter(p => time(p) < cutoff).sort((a,b) => time(a) - time(b))
      .map(path => ({ path, updatedAt: formatUtcTimestamp(time(path)) }));

    // Only orphan detection needs the bodies of notes outside the requested scope.
    const candidates = orphans ? [...markdown, ...files.filter(p => !local(p) && /\.md$/i.test(p))] : markdown;
    let budgetReached = vault.budgetReached, skipped = false, remaining = limits.readBytes, brokenCount = 0;
    if (graph || issues.frontmatter) for (const path of candidates) {
      if (expired() || remaining <= 0) { budgetReached = true; break; }
      if (!stats.get(path)!.size) continue;
      const note = readNote(ctx, resolve(root, path), maxBytes, remaining);
      if (note.kind === "budget") { budgetReached = true; break; }
      if (note.kind === "skip") { skipped = true; remaining -= note.chargedBytes; continue; }
      const { raw, bytesRead } = note.value;
      remaining -= bytesRead;
      if (local(path) && issues.frontmatter) {
        const reason = inspectFrontmatter(raw);
        if (reason) issues.frontmatter.push({ path, reason });
      }
      if (!index || vault.budgetReached) continue;
      const parsed = extractMarkdownLinks(raw, expired);
      if (parsed.timedOut) { budgetReached = true; break; }
      const report = broken && local(path) && parsed.links.length;
      const visible = report ? visibleLines(raw) : undefined;
      for (const link of parsed.links) {
        if (expired()) { budgetReached = true; break; }
        const target = resolveLinkTarget(path, link, index);
        if (target.exists && target.resolvedPath && target.resolvedPath !== path) {
          connected.add(path); connected.add(target.resolvedPath);
        } else if (!target.exists && visible?.(link.line) !== undefined && ++brokenCount <= limitPerCheck) {
          issues.broken_links!.push({ path, line: link.line, raw: clean(link.raw, 180) });
        }
      }
    }
    vault.verify();
    if (broken && vault.budgetReached)
      incomplete.broken_links = { incomplete: true, message: "Vault file inventory hit budget limits; broken-link detection skipped." };
    if (orphans) {
      if (budgetReached || skipped) incomplete.orphans = { incomplete: true,
        message: "Vault scan incomplete (budget, maxBytes or unreadable notes); orphan detection skipped." };
      else {
        const inbox = probeInbox(ctx, options.stateFile, options.knowledgeInbox);
        issues.orphans = markdown.filter(p => !connected.has(p) && !ROOT_ORPHAN_EXEMPT.has(p.toLowerCase()) &&
          !(inbox?.exists && p.startsWith(inbox.path + "/")));
      }
    }
    for (const key of checks) {
      const rows = issues[key]!;
      summary[key] = key === "broken_links" ? brokenCount : rows.length;
      truncated[key] = summary[key] > limitPerCheck;
      rows.splice(limitPerCheck);
    }
    const scanned = { markdownFiles: markdown.length, allFiles: scoped.length, durationMs: Math.round(performance.now() - start),
      budgetReached: budgetReached || expired() };
    const response: Report = { kind: "ok", engine: vault.engine, scope: clean(scopeRel || ".", 256), scanned, summary, issues,
      truncated, ...(Object.keys(incomplete).length ? { incomplete } : {}) };
    return truncateResponse(response, limits.responseBytes, () => {
      const key = ALL_KNOWLEDGE_HEALTH_CHECKS.findLast(k => issues[k]?.length);
      if (!key) return false;
      issues[key]!.pop(); truncated[key] = true; return true;
    });
  } catch { return FAILURE("unavailable", "Knowledge health unavailable or unsafe scope."); }
}
