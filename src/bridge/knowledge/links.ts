import { dirname, posix, resolve } from "node:path";
import { z } from "zod";
import { redactHistory } from "../../core/text-redaction.js";
import { optionalStat } from "../../core/safe-fs.js";
import { buildLinkIndex, extractMarkdownLinks, isValidRelativeKnowledgePath, openKnowledgeContext, readNote,
  resolveLinkTarget, truncateResponse, walkVault, type KnowledgeBaseOptions, type ParsedLink } from "./fs.js";

export type KnowledgeLinksOptions = KnowledgeBaseOptions;
export type KnowledgeLinksDirection = "backlinks" | "outlinks" | "both";

export interface KnowledgeLinksInput {
  path: string;
  direction?: KnowledgeLinksDirection;
  includeArchive?: boolean;
  limit?: number;
}

export interface KnowledgeOutlink {
  line: number;
  raw: string;
  resolvedPath?: string;
  exists: boolean;
  kind: ParsedLink["kind"];
}

export interface KnowledgeBacklink {
  path: string;
  line: number;
  raw: string;
  kind: ParsedLink["kind"];
  snippet: string;
}

export type KnowledgeLinksResult = { kind: "error"; error: string; message: string } | {
  kind: "ok";
  engine: "rg" | "node";
  target: { path: string; exists: boolean };
  outlinks: KnowledgeOutlink[];
  backlinks: KnowledgeBacklink[];
  counts: { outlinks: number; brokenOutlinks: number; backlinks: number };
  truncated: boolean;
  budgetReached: boolean;
};

export const KNOWLEDGE_LINKS_LIMITS = {
  files: 2000,
  entries: 6000,
  depth: 12,
  fileBytes: 512 * 1024,
  readBytes: 8 * 1024 * 1024,
  milliseconds: 4000,
  rgBytes: 2 * 1024 * 1024,
  responseBytes: 8 * 1024,
  snippetChars: 140,
} as const;

const failure = (error: string, message: string): KnowledgeLinksResult => ({ kind: "error", error, message });

const schema = z.strictObject({
  path: z.string().trim().transform(p => p.replace(/^\.\//, "")).refine(p => isValidRelativeKnowledgePath(p) && p !== "." && !p.endsWith("/")),
  direction: z.enum(["backlinks", "outlinks", "both"]).default("both"), includeArchive: z.boolean().optional(),
  limit: z.int().min(1).max(50).default(25),
});

function linkTargetsTarget(
  link: ParsedLink,
  resolved: { resolvedPath?: string; exists: boolean },
  targetRel: string,
  targetExists: boolean,
  hasExactCaseSibling: boolean,
): boolean {
  const targetNoExt = targetRel.toLowerCase().endsWith(".md") ? targetRel.slice(0, -3) : targetRel;
  if (resolved.resolvedPath) {
    if (resolved.resolvedPath === targetRel || `${resolved.resolvedPath}.md` === targetRel || resolved.resolvedPath === targetNoExt) return true;
    // Only fall back to case-insensitive match when no exact-case sibling distinguishes them.
    if (!hasExactCaseSibling) {
      const resLower = resolved.resolvedPath.toLowerCase();
      const targetLower = targetRel.toLowerCase();
      if (resLower === targetLower || `${resLower}.md` === targetLower || resLower === targetNoExt.toLowerCase()) return true;
    }
    return false;
  }
  // When checking dangling backlinks to a deleted/moved note, match bare wikilinks by basename as well.
  if (!targetExists && !resolved.exists && (link.kind === "wikilink" || link.kind === "embed")) {
    const rawTarget = link.target.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    const targetLower = targetRel.toLowerCase();
    const targetNoExtLower = targetNoExt.toLowerCase();
    const targetBaseLower = posix.basename(targetLower);
    const targetBaseNoExtLower = targetBaseLower.endsWith(".md") ? targetBaseLower.slice(0, -3) : targetBaseLower;
    if (rawTarget === targetLower || rawTarget === targetNoExtLower) return true;
    if (!rawTarget.includes("/") && (rawTarget === targetBaseLower || rawTarget === targetBaseNoExtLower)) return true;
  }
  return false;
}


export function knowledgeLinks(options: KnowledgeLinksOptions, input: unknown): KnowledgeLinksResult {
  if (!options.knowledgeRoot) return failure("unavailable", "Knowledge links unavailable or disabled.");
  const args = schema.safeParse(input).data;
  if (!args) return failure("invalid_input", "Invalid knowledge links arguments.");
  try {
    const limits = KNOWLEDGE_LINKS_LIMITS, { path, direction, limit } = args;
    const ctx = openKnowledgeContext(options, undefined, args.includeArchive), { root, clean } = ctx;
    const file = resolve(root, path);
    if (ctx.blocked(file) || clean(path, 256) !== path || path.split("/").slice(0, -1).some(ctx.excludedDirectory))
      return failure("unavailable", "Unsafe target.");
    const exists = !!optionalStat(file);
    if (exists) ctx.check(file);
    else if (optionalStat(dirname(file))) ctx.check(dirname(file), true);
    const base = posix.basename(path).replace(/\.md$/i, "");
    // Include percent escapes in the same prefilter: destinations may mix literal and encoded Unicode.
    const vault = walkVault(ctx, root, limits, direction === "outlinks" ? undefined : { links: [base, "%", "İ"] });
    const index = buildLinkIndex(vault.files), siblings = (index.lower.get(path.toLowerCase())?.length ?? 0) > 1;
    const outlinks: KnowledgeOutlink[] = [], backlinks: KnowledgeBacklink[] = [];
    const counts = { outlinks: 0, brokenOutlinks: 0, backlinks: 0 };
    let remaining: number = limits.readBytes, budgetReached = vault.budgetReached;
    const candidates = direction === "outlinks" ? [] : vault.files.filter(rel => /\.md$/i.test(rel) && rel !== path &&
      (siblings || rel.toLowerCase() !== path.toLowerCase()) && (!vault.matching || vault.matching.has(rel)));
    if (exists && direction !== "backlinks") candidates.unshift(path);
    for (const rel of candidates) {
      if (vault.expired()) { budgetReached = true; break; }
      const note = readNote(ctx, resolve(root, rel), limits.fileBytes, remaining);
      if (note.kind === "budget") { budgetReached = true; break; }
      if (note.kind === "skip") { remaining -= note.chargedBytes; continue; }
      const { raw, bytesRead } = note.value;
      remaining -= bytesRead;
      const safe = new Set(redactHistory(raw).split(/\r?\n/)), lines = raw.split(/\r?\n/);
      const parsed = extractMarkdownLinks(raw, vault.expired);
      if (parsed.timedOut) budgetReached = true;
      for (const link of parsed.links) {
        const line = redactHistory(lines[link.line - 1]!);
        if (!safe.has(line)) continue;
        const target = resolveLinkTarget(rel, link, index);
        const item = { line: link.line, raw: clean(link.raw, 180), kind: link.kind };
        if (rel === path) {
          if (!target.exists) counts.brokenOutlinks++;
          if (++counts.outlinks <= limit) outlinks.push({ ...item, exists: target.exists,
            ...(target.resolvedPath ? { resolvedPath: clean(target.resolvedPath, 256) } : {}) });
        } else if (linkTargetsTarget(link, target, path, exists, siblings) && ++counts.backlinks <= limit) {
          const at = Math.max(0, line.indexOf(link.raw) - 40);
          backlinks.push({ ...item, path: rel, snippet: clean(line, line.length).slice(at, at + limits.snippetChars) });
        }
      }
    }
    vault.verify();
    const response = { kind: "ok" as const, engine: vault.engine, target: { path, exists }, outlinks, backlinks, counts,
      budgetReached: budgetReached || vault.expired(), truncated: counts.outlinks > limit || counts.backlinks > limit };
    return truncateResponse(response, limits.responseBytes, () => {
      response.truncated = true;
      return !!(backlinks.length > outlinks.length ? backlinks.pop() : outlinks.pop());
    });
  } catch { return failure("unavailable", "Knowledge links unavailable or unsafe path."); }
}
