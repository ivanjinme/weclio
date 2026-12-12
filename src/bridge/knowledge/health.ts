import { lstatSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { within } from "../../path-utils.js";
import { inspectFrontmatter, type FrontmatterIssueReason } from "./frontmatter-lint.js";
import { isSyncConflict, sizeConflict, staleCandidate, isOrphan, brokenLinkChecker,
  type KnowledgeBrokenLinkIssue, type KnowledgeConflictIssue } from "./health-checks.js";
export { inspectFrontmatter, type FrontmatterIssueReason } from "./frontmatter-lint.js";
export type { KnowledgeBrokenLinkIssue, KnowledgeConflictIssue, ConflictIssueReason } from "./health-checks.js";
import {
  buildLinkIndex, enumerateKnowledgeFiles, extractMarkdownLinks, formatUtcTimestamp,
  isValidRelativeKnowledgePath, KNOWLEDGE_TOOL_EXCLUDED, normalizeRelPosix, openKnowledgeContext,
  probeInboxDirectory, readSafeUtf8File, resolveLinkTarget, type KnowledgeBaseOptions,
} from "./fs.js";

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

function isMarkdown(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseInput(input: unknown): KnowledgeHealthInput | undefined {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !["scope", "checks", "staleDays", "maxBytes", "includeArchive", "limitPerCheck"].includes(k))) return;
  if (v.scope !== undefined && (typeof v.scope !== "string" || (v.scope !== "" && !isValidRelativeKnowledgePath(v.scope)))) return;
  let checks: KnowledgeHealthCheck[] | undefined;
  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks) || v.checks.length < 1 || v.checks.length > 5) return;
    const seen = new Set<KnowledgeHealthCheck>();
    for (const item of v.checks) {
      if (typeof item !== "string" || !(ALL_KNOWLEDGE_HEALTH_CHECKS as readonly string[]).includes(item)) return;
      seen.add(item as KnowledgeHealthCheck);
    }
    checks = [...seen];
  }
  if (v.staleDays !== undefined && (typeof v.staleDays !== "number" || !Number.isInteger(v.staleDays) || v.staleDays < 1 || v.staleDays > 3650)) return;
  if (v.maxBytes !== undefined && (typeof v.maxBytes !== "number" || !Number.isInteger(v.maxBytes)
    || v.maxBytes < KNOWLEDGE_HEALTH_LIMITS.minMaxBytes || v.maxBytes > KNOWLEDGE_HEALTH_LIMITS.maxMaxBytes)) return;
  if (v.includeArchive !== undefined && typeof v.includeArchive !== "boolean") return;
  if (v.limitPerCheck !== undefined && (typeof v.limitPerCheck !== "number" || !Number.isInteger(v.limitPerCheck) || v.limitPerCheck < 1 || v.limitPerCheck > 30)) return;
  return {
    scope: v.scope ? v.scope : undefined,
    checks,
    staleDays: v.staleDays as number | undefined,
    maxBytes: v.maxBytes as number | undefined,
    includeArchive: v.includeArchive as boolean | undefined,
    limitPerCheck: v.limitPerCheck as number | undefined,
  };
}

export function knowledgeHealth(options: KnowledgeHealthOptions, input: unknown = {}): KnowledgeHealthResult {
  try {
    if (!options.knowledgeRoot) return FAILURE("unavailable", "Knowledge health check unavailable or disabled.");
    const args = parseInput(input);
    if (!args) return FAILURE("invalid_input", "Invalid knowledge health arguments.");

    const start = performance.now();
    const limits = { ...KNOWLEDGE_HEALTH_LIMITS, ...options.limits };
    const checks = new Set<KnowledgeHealthCheck>(args.checks ?? ALL_KNOWLEDGE_HEALTH_CHECKS);
    const staleDays = args.staleDays ?? limits.defaultStaleDays;
    const maxBytes = args.maxBytes ?? limits.defaultMaxBytes;
    const includeArchive = Boolean(args.includeArchive);
    const limitPerCheck = args.limitPerCheck ?? limits.defaultLimitPerCheck;

    const ctx = openKnowledgeContext(options, KNOWLEDGE_TOOL_EXCLUDED, includeArchive);
    const { root, clean, blocked, directories } = ctx;
    const scopeDir = resolve(root, args.scope ?? "");
    const verifyScope = directories(scopeDir);
    const verifyRoot = directories(root);
    const scopeRel = normalizeRelPosix(relative(root, scopeDir));
    const remainingMs = () => limits.milliseconds - (performance.now() - start);
    const expired = () => remainingMs() <= 0;

    const wantBrokenLinks = checks.has("broken_links");
    const wantOrphans = checks.has("orphans");
    const wantFrontmatter = checks.has("frontmatter");
    const wantConflicts = checks.has("conflicts");
    const wantStale = checks.has("stale");
    const needFullVault = wantBrokenLinks || wantOrphans;

    const enumRoot = needFullVault ? root : scopeDir;
    const verifyEnumRoot = needFullVault ? verifyRoot : verifyScope;
    const inventory = enumerateKnowledgeFiles(ctx, enumRoot, verifyEnumRoot, {
      rgBinary: options.rgBinary,
      excluded: KNOWLEDGE_TOOL_EXCLUDED,
      includeArchive,
      maxFiles: limits.files,
      maxEntries: limits.entries,
      maxDepth: limits.depth,
      rgBytes: limits.rgBytes,
      remainingMs,
    });

    let budgetReached = inventory.budgetReached;
    const allVaultFiles = needFullVault
      ? inventory.files
      : inventory.files.map(rel => (scopeRel ? `${scopeRel}/${rel}` : rel));
    const inScope = (rel: string) => !scopeRel || rel === scopeRel || rel.startsWith(`${scopeRel}/`);
    const linkIndex = needFullVault ? buildLinkIndex(allVaultFiles) : undefined;

    const inScopeMd: string[] = [];
    const outOfScopeMd: string[] = [];
    const conflictIssues: KnowledgeConflictIssue[] = [];
    const staleCandidates: Array<{ path: string; mtimeMs: number }> = [];
    const brokenLinkIssues: KnowledgeBrokenLinkIssue[] = [];
    const frontmatterIssues: KnowledgeFrontmatterIssue[] = [];
    const staleCutoffMs = Date.now() - staleDays * 86_400_000;

    let scannedAllFiles = 0;
    let scannedMdFiles = 0;
    let readBytes = 0;
    let orphansIncomplete = budgetReached;
    let orphansSkippedFiles = false;
    const brokenLinksIncomplete = wantBrokenLinks && inventory.budgetReached;

    // Track graph connectivity across the vault for orphan detection.
    const hasOutlink = new Set<string>();
    const hasInlink = new Set<string>();
    const unreadInScopeMd = new Set<string>();

    // Pass 1: classify enumerated files, check sync conflicts & file size/mtime metadata.
    for (const rel of allVaultFiles) {
      if (expired()) { budgetReached = true; orphansIncomplete = true; break; }
      if (!rel || rel.split("/").includes("..") || rel.includes("\0")) continue;
      const abs = resolve(root, rel);
      if (!within(abs, root) || blocked(abs) || clean(rel, rel.length) !== rel) continue;

      const fileInScope = inScope(rel);
      const md = isMarkdown(rel);
      if (fileInScope) scannedAllFiles++;

      if (fileInScope && wantConflicts && isSyncConflict(rel)) {
        try {
          const verifyDir = directories(dirname(abs));
          const st = lstatSync(abs);
          verifyDir();
          if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && realpathSync(abs) === abs) {
            conflictIssues.push({ path: rel, reason: "sync_conflict" });
          }
        } catch { /* Skip inaccessible or unsafe entries. */ }
      }

      if (!md) continue;
      if (fileInScope) {
        scannedMdFiles++;
        inScopeMd.push(rel);
      } else if (wantOrphans) {
        outOfScopeMd.push(rel);
      }
    }

    const needReadInScope = wantBrokenLinks || wantOrphans || wantFrontmatter;
    const needStatInScope = wantConflicts || wantStale || needReadInScope;

    // Pass 2: inspect in-scope markdown files (single read per file for links + frontmatter + metadata).
    for (const rel of inScopeMd) {
      if (expired()) { budgetReached = true; orphansIncomplete = true; break; }
      const abs = resolve(root, rel);
      let statSize: number | undefined;
      let statMtimeMs: number | undefined;

      if (needStatInScope) {
        try {
          const verifyDir = directories(dirname(abs));
          const st = lstatSync(abs);
          verifyDir();
          if (st.isSymbolicLink() || !st.isFile()) {
            unreadInScopeMd.add(rel);
            continue;
          }
          if (st.nlink !== 1 || realpathSync(abs) !== abs) {
            unreadInScopeMd.add(rel);
            if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
            continue;
          }
          statSize = st.size;
          statMtimeMs = st.mtimeMs;
        } catch {
          unreadInScopeMd.add(rel);
          if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
          continue;
        }
      }

      const stale = wantStale && staleCandidate(rel, statMtimeMs, staleCutoffMs);
      if (stale) staleCandidates.push(stale);
      const conflict = sizeConflict(rel, statSize, maxBytes);
      if (conflict) {
        if (wantConflicts) conflictIssues.push(conflict);
        if (conflict.reason === "empty_file") continue;
        unreadInScopeMd.add(rel);
        if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
        continue;
      }
      if (!needReadInScope) continue;

      if (readBytes >= limits.readBytes) {
        budgetReached = true;
        orphansIncomplete = true;
        unreadInScopeMd.add(rel);
        break;
      }
      const loaded = readSafeUtf8File(ctx, abs, maxBytes, limits.readBytes - readBytes);
      if (loaded.kind === "budget") {
        budgetReached = true;
        orphansIncomplete = true;
        unreadInScopeMd.add(rel);
        break;
      }
      if (loaded.kind === "skip") {
        readBytes += loaded.chargedBytes;
        unreadInScopeMd.add(rel);
        if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
        continue;
      }
      const { raw, bytesRead } = loaded.value;
      readBytes += bytesRead;

      if (wantFrontmatter) {
        const fmReason = inspectFrontmatter(raw);
        if (fmReason) frontmatterIssues.push({ path: rel, reason: fmReason });
      }

      if ((wantBrokenLinks && !brokenLinksIncomplete) || (wantOrphans && !orphansIncomplete)) {
        const parsed = extractMarkdownLinks(raw, expired);
        if (parsed.timedOut) {
          budgetReached = true;
          orphansIncomplete = true;
          unreadInScopeMd.add(rel);
        }
        const brokenLink = wantBrokenLinks && !brokenLinksIncomplete ? brokenLinkChecker(rel, raw, clean) : undefined;
        for (const link of parsed.links) {
          const resolved = resolveLinkTarget(rel, link, linkIndex!);
          if (resolved.exists && resolved.resolvedPath && resolved.resolvedPath !== rel) {
            hasOutlink.add(rel);
            hasInlink.add(resolved.resolvedPath);
          } else if (!resolved.exists && brokenLink) {
            const issue = brokenLink(link);
            if (issue) brokenLinkIssues.push(issue);
          }
        }
      }
    }

    // Pass 3 (only when checking orphans under a narrower scope): scan out-of-scope markdown files for inlinks.
    if (wantOrphans && !orphansIncomplete) {
      for (const rel of outOfScopeMd) {
        if (expired() || readBytes >= limits.readBytes) {
          budgetReached = true;
          orphansIncomplete = true;
          break;
        }
        const abs = resolve(root, rel);
        try {
          const verifyDir = directories(dirname(abs));
          const st = lstatSync(abs);
          verifyDir();
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.size === 0) continue;
          if (st.nlink !== 1 || st.size > maxBytes || realpathSync(abs) !== abs) {
            orphansSkippedFiles = true;
            orphansIncomplete = true;
            break;
          }
        } catch {
          orphansSkippedFiles = true;
          orphansIncomplete = true;
          break;
        }
        const loaded = readSafeUtf8File(ctx, abs, maxBytes, limits.readBytes - readBytes);
        if (loaded.kind === "budget") {
          budgetReached = true;
          orphansIncomplete = true;
          break;
        }
        if (loaded.kind === "skip") {
          readBytes += loaded.chargedBytes;
          orphansSkippedFiles = true;
          orphansIncomplete = true;
          break;
        }
        readBytes += loaded.value.bytesRead;
        const parsed = extractMarkdownLinks(loaded.value.raw, expired);
        if (parsed.timedOut) {
          budgetReached = true;
          orphansIncomplete = true;
          break;
        }
        for (const link of parsed.links) {
          const resolved = resolveLinkTarget(rel, link, linkIndex!);
          if (resolved.exists && resolved.resolvedPath && resolved.resolvedPath !== rel) {
            hasInlink.add(resolved.resolvedPath);
          }
        }
      }
    }

    verifyEnumRoot();
    verifyScope();

    // Compute orphan list (or mark incomplete when vault graph scan hit budget).
    const orphanPaths: string[] = [];
    if (wantOrphans && !orphansIncomplete) {
      const inbox = probeInboxDirectory(ctx, options.stateFile, options.knowledgeInbox);
      const inboxPrefix = inbox?.exists ? inbox.path : undefined;
      for (const rel of inScopeMd) {
        if (isOrphan(rel, inboxPrefix, unreadInScopeMd, hasOutlink, hasInlink)) orphanPaths.push(rel);
      }
      orphanPaths.sort(compareStrings);
    }

    brokenLinkIssues.sort((a, b) => compareStrings(a.path, b.path) || a.line - b.line);
    frontmatterIssues.sort((a, b) => compareStrings(a.path, b.path));
    conflictIssues.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.reason, b.reason));
    staleCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || compareStrings(a.path, b.path));

    const summary: Partial<Record<KnowledgeHealthCheck, number>> = {};
    const issues: Extract<KnowledgeHealthResult, { kind: "ok" }>["issues"] = {};
    const truncated: Partial<Record<KnowledgeHealthCheck, boolean>> = {};

    if (wantBrokenLinks) {
      summary.broken_links = brokenLinkIssues.length;
      issues.broken_links = brokenLinkIssues.slice(0, limitPerCheck);
      truncated.broken_links = issues.broken_links.length < brokenLinkIssues.length;
    }
    if (wantOrphans) {
      summary.orphans = orphanPaths.length;
      issues.orphans = orphanPaths.slice(0, limitPerCheck);
      truncated.orphans = issues.orphans.length < orphanPaths.length;
    }
    if (wantFrontmatter) {
      summary.frontmatter = frontmatterIssues.length;
      issues.frontmatter = frontmatterIssues.slice(0, limitPerCheck);
      truncated.frontmatter = issues.frontmatter.length < frontmatterIssues.length;
    }
    if (wantConflicts) {
      summary.conflicts = conflictIssues.length;
      issues.conflicts = conflictIssues.slice(0, limitPerCheck);
      truncated.conflicts = issues.conflicts.length < conflictIssues.length;
    }
    if (wantStale) {
      summary.stale = staleCandidates.length;
      issues.stale = staleCandidates.slice(0, limitPerCheck).map(item => ({
        path: item.path,
        updatedAt: formatUtcTimestamp(item.mtimeMs),
      }));
      truncated.stale = issues.stale.length < staleCandidates.length;
    }

    const incomplete: NonNullable<Extract<KnowledgeHealthResult, { kind: "ok" }>["incomplete"]> = {};
    if (brokenLinksIncomplete) {
      incomplete.broken_links = {
        incomplete: true,
        message: "Vault file inventory hit budget limits; broken-link detection was skipped to avoid false positives.",
      };
    }
    if (wantOrphans && orphansIncomplete) {
      incomplete.orphans = {
        incomplete: true,
        message: budgetReached
          ? "Vault scan hit budget limits; orphan detection was skipped to avoid false positives."
          : orphansSkippedFiles
            ? "One or more markdown files exceeded maxBytes or could not be read; orphan detection was skipped to avoid false positives."
            : "Vault scan was incomplete; orphan detection was skipped to avoid false positives.",
      };
    }

    const response: Extract<KnowledgeHealthResult, { kind: "ok" }> = {
      kind: "ok",
      engine: inventory.engine,
      scope: clean(scopeRel || ".", 256),
      scanned: {
        markdownFiles: scannedMdFiles,
        allFiles: scannedAllFiles,
        durationMs: Math.max(0, Math.round(performance.now() - start)),
        budgetReached: budgetReached || expired(),
      },
      summary,
      issues,
      truncated,
      ...(Object.keys(incomplete).length ? { incomplete } : {}),
    };

    const trimOrder: KnowledgeHealthCheck[] = ["stale", "orphans", "broken_links", "conflicts", "frontmatter"];
    while (Buffer.byteLength(JSON.stringify(response)) > limits.responseBytes) {
      let trimmed = false;
      for (const key of trimOrder) {
        const list = response.issues[key];
        if (list && list.length) {
          list.pop();
          response.truncated[key] = true;
          trimmed = true;
          break;
        }
      }
      if (!trimmed) break;
    }

    return response;
  } catch {
    return FAILURE("unavailable", "Knowledge health check unavailable or unsafe scope.");
  }
}
