import { dirname, relative, resolve } from "node:path";
import { z } from "zod";
import { redactHistory } from "../../core/text-redaction.js";
import { extractNoteMetadata, formatUtcTimestamp, openKnowledgeContext, probeInbox, readNote, scopeFields,
  truncateResponse, walkVault, type KnowledgeBaseOptions } from "./fs.js";

export type KnowledgeOverviewOptions = KnowledgeBaseOptions;

export interface KnowledgeOverviewInput {
  scope?: string;
  depth?: number;
  recentLimit?: number;
  includeArchive?: boolean;
}

export interface KnowledgeTreeNode {
  path: string;
  markdownFiles: number;
  children?: KnowledgeTreeNode[];
}

export interface KnowledgeRecentNote {
  path: string;
  updatedAt: string;
  title?: string;
}

export type KnowledgeOverviewResult = { kind: "error"; error: string; message: string } | {
  kind: "ok";
  scope: string;
  hasAgentsGuide: boolean;
  inbox?: { path: string; source: "configured" | "detected" | "default"; exists: boolean; markdownFiles: number };
  summary: { markdownFiles: number; directories: number; truncated: boolean; budgetReached: boolean };
  tree: KnowledgeTreeNode[];
  recent: KnowledgeRecentNote[];
};

export const KNOWLEDGE_OVERVIEW_LIMITS = {
  entries: 6000,
  walkDepth: 10,
  maxTreeNodes: 80,
  headBytes: 4096,
  milliseconds: 2500,
  responseBytes: 7 * 1024,
} as const;

const failure = (error: string, message: string): KnowledgeOverviewResult => ({ kind: "error", error, message });


const schema = z.strictObject({ ...scopeFields, depth: z.int().min(1).max(3).default(2), recentLimit: z.int().min(0).max(20).default(10) });
export function knowledgeOverview(options: KnowledgeOverviewOptions, input: unknown = {}): KnowledgeOverviewResult {
  if (!options.knowledgeRoot) return failure("unavailable", "Knowledge overview unavailable or disabled.");
  const args = schema.safeParse(input).data;
  if (!args) return failure("invalid_input", "Invalid knowledge overview arguments.");
  try {
    // The directory tree includes empty folders, so use the native walker rather than rg --files.
    const ctx = openKnowledgeContext({ ...options, rgBinary: null }, undefined, args.includeArchive);
    const limits = KNOWLEDGE_OVERVIEW_LIMITS, { root, clean } = ctx, scope = resolve(root, args.scope ?? "");
    const bound = { ...limits, depth: limits.walkDepth, files: limits.entries, rgBytes: 0 };
    const vault = walkVault(ctx, scope, bound), scopeRel = relative(root, scope);
    const notes = vault.files.filter(p => /\.md$/i.test(p)), counts = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const path of vault.dirs) {
      const parent = dirname(path) === "." ? "" : dirname(path);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(path);
      counts.set(path, 0);
    }
    for (const note of notes) for (let dir = dirname(note); counts.has(dir); dir = dirname(dir))
      counts.set(dir, counts.get(dir)! + 1);
    let nodes = 0, truncated = false;
    const treeFor = (dir: string, depth: number): KnowledgeTreeNode[] => {
      const result: KnowledgeTreeNode[] = [];
      for (const path of (children.get(dir) ?? []).sort((a,b) => counts.get(b)! - counts.get(a)! || (a < b ? -1 : 1))) {
        if (++nodes > limits.maxTreeNodes) { truncated = true; break; }
        if (clean(path, 256) !== path) continue;
        const sub = depth > 1 ? treeFor(path, depth - 1) : [];
        result.push({ path, markdownFiles: counts.get(path)!, ...(sub.length ? { children: sub } : {}) });
      }
      return result;
    };
    const tree = treeFor(scopeRel, args.depth), recent: KnowledgeRecentNote[] = [];
    const seconds = (p: string) => Math.floor(vault.stats.get(p)!.mtimeMs / 1000);
    notes.sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1));
    for (const path of notes.slice(0, args.recentLimit)) {
      if (vault.expired()) break;
      const head = readNote(ctx, resolve(root, path), limits.headBytes, Infinity, true);
      const raw = head.kind === "ok" ? head.value.raw : "";
      const title = extractNoteMetadata(raw, redactHistory(raw), clean, path).title;
      recent.push({ path, updatedAt: formatUtcTimestamp(seconds(path) * 1000), ...(title ? { title } : {}) });
    }
    let hasAgentsGuide = false;
    try { hasAgentsGuide = !!ctx.check(resolve(root, "AGENTS.md")); } catch { /* optional */ }
    const info = probeInbox(ctx, options.stateFile, options.knowledgeInbox);
    let inbox: Extract<KnowledgeOverviewResult, { kind: "ok" }>["inbox"];
    if (info) {
      const { path, source, exists } = info;
      const markdownFiles = counts.get(path) ?? (!exists ? 0 : info.absPath === scope ? notes.length :
        walkVault(ctx, info.absPath, { ...bound, depth: 0 }).files.filter(p => /\.md$/i.test(p)).length);
      inbox = { path, source, exists, markdownFiles };
    }
    const summary = { markdownFiles: notes.length, directories: vault.dirs.length, truncated, budgetReached: vault.budgetReached || vault.expired() };
    return truncateResponse({ kind: "ok" as const, scope: clean(scopeRel || ".", 256), hasAgentsGuide, ...(inbox ? { inbox } : {}),
      summary, tree, recent }, limits.responseBytes, () => {
      summary.truncated = true;
      return !!(recent.pop() ?? tree.pop());
    });
  } catch { return failure("unavailable", "Knowledge overview unavailable or unsafe scope."); }
}
