import { relative, resolve, sep } from "node:path";
import { z } from "zod";
import { redactHistory } from "../../core/text-redaction.js";
import { cleanRedacted, extractNoteMetadata, formatUtcTimestamp, KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_RG_PATHS,
  openKnowledgeContext, readNote, scopeFields, snippetAt, truncateResponse, walkVault, type KnowledgeBaseOptions } from "./fs.js";

export { KNOWLEDGE_RG_PATHS };
export type KnowledgeSearchOptions = KnowledgeBaseOptions;
export interface KnowledgeSearchHit {
  path: string; updatedAt: string; title?: string; tags?: string[]; pathMatched: boolean; matches: Array<{ line: number; snippet: string }>;
}
export type KnowledgeSearchResult = { kind: "error"; error: string; message: string } | {
  kind: "ok"; engine: "rg" | "node"; scope: string; query: string; totalMatched: number;
  truncated: boolean; budgetReached: boolean; results: KnowledgeSearchHit[];
};
export const KNOWLEDGE_SEARCH_LIMITS = { fileBytes: 512 * 1024, files: 2000, entries: 6000, depth: 12,
  readBytes: 8 * 1024 * 1024, milliseconds: 4000, rgBytes: 2 * 1024 * 1024, responseBytes: 7 * 1024, maxMatches: 2, snippetChars: 140 } as const;

const failure = (error: string, message: string): KnowledgeSearchResult => ({ kind: "error", error, message });


const schema = z.strictObject({ ...scopeFields,
  query: z.string().trim().min(1).max(256).refine(q => !q.includes("\0") && q.split(/\s+/u).length <= 8),
  limit: z.int().min(1).max(20).optional(), sort: z.enum(["recent", "relevance"]).optional(),
});
export function knowledgeSearch(options: KnowledgeSearchOptions, input: unknown): KnowledgeSearchResult {
  try {
    if (!options.knowledgeRoot) return failure("unavailable", "Knowledge search unavailable or disabled.");
    const args = schema.safeParse(input).data;
    if (!args) return failure("invalid_input", "Invalid knowledge search arguments.");
    const limits = KNOWLEDGE_SEARCH_LIMITS;
    const ctx = openKnowledgeContext(options, KNOWLEDGE_BASE_EXCLUDED, args.includeArchive);
    const { root, clean } = ctx, scope = resolve(root, args.scope ?? "");
    const terms = [...new Set(args.query.toLowerCase().split(/\s+/u))];
    const anchor = terms.reduce((best, term) => term.length > best.length ? term : best);
    const vault = walkVault(ctx, scope, limits, { anchor });
    const { engine, expired } = vault;
    let budgetReached = vault.budgetReached, readBytes = 0;
    const hits: Array<{ hit: KnowledgeSearchHit; priority: number; score: number; mtimeSec: number; dateKey: number }> = [];
    for (const rel of vault.files) {
      if (expired() || readBytes >= limits.readBytes) { budgetReached = true; break; }
      const loaded = readNote(ctx, resolve(root, rel), limits.fileBytes, limits.readBytes - readBytes);
      if (loaded.kind === "budget") { budgetReached = true; break; }
      if (loaded.kind === "skip") { readBytes += loaded.chargedBytes; continue; }
      const { raw, stat, bytesRead } = loaded.value;
      readBytes += bytesRead;
      const lower = raw.toLowerCase(), lowerPath = rel.toLowerCase();
      if (!terms.every(term => lowerPath.includes(term) || lower.includes(term))) continue;
      const safe = redactHistory(raw), { dateKey, ...meta } = extractNoteMetadata(raw, safe, rel);
      const title = meta.title?.toLowerCase();
      let pathTerms = 0, titleTerms = 0, score = 0;
      for (const term of terms) {
        if (lowerPath.includes(term)) pathTerms++;
        if (title?.includes(term)) titleTerms++;
      }
      const matches: KnowledgeSearchHit["matches"] = [];
      // Redaction can collapse multiline keys and mask reused values on other lines.
      // Keep source numbering and require agreement with the document whenever it changed.
      const safeLines = safe === raw ? undefined : new Set(safe.split(/\r?\n/));
      const lines = raw.split(/\r?\n/), lowerLines = lower === raw ? lines : lower.split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!, lowerLine = lowerLines[index]!;
        if (!terms.some(term => lowerLine.includes(term))) continue;
        const redacted = safeLines ? redactHistory(line) : line;
        if (safeLines && !safeLines.has(redacted)) continue;
        const sanitized = cleanRedacted(redacted);
        const folded = sanitized === line ? lowerLine : sanitized.toLowerCase();
        let first = Infinity;
        for (const term of terms) {
          const position = folded.indexOf(term);
          if (position < 0) continue;
          score++;
          if (position < first) first = position;
        }
        if (first !== Infinity && matches.length < limits.maxMatches) {
          matches.push({ line: index + 1, snippet: snippetAt(sanitized, first, limits.snippetChars) });
        }
      }
      const mtimeSec = Math.floor(stat.mtimeMs / 1000);
      hits.push({ hit: { path: rel, updatedAt: formatUtcTimestamp(stat.mtimeMs), ...meta, pathMatched: pathTerms > 0, matches }, priority: pathTerms + titleTerms, score, mtimeSec, dateKey });
    }
    vault.verify();
    const byPath = (a: { hit: KnowledgeSearchHit }, b: { hit: KnowledgeSearchHit }) => a.hit.path < b.hit.path ? -1 : a.hit.path > b.hit.path ? 1 : 0;
    hits.sort(args.sort === "recent"
      ? (a, b) => b.mtimeSec - a.mtimeSec || b.dateKey - a.dateKey || b.priority - a.priority || b.score - a.score || byPath(a, b)
      : (a, b) => b.priority - a.priority || b.score - a.score || b.mtimeSec - a.mtimeSec || b.dateKey - a.dateKey || byPath(a, b));
    const results = hits.slice(0, args.limit ?? 8).map(h => h.hit);
    const response: KnowledgeSearchResult = { kind: "ok", engine, scope: clean(relative(root, scope).split(sep).join("/") || ".", 256),
      query: clean(args.query, 256), totalMatched: hits.length, truncated: hits.length > results.length,
      budgetReached: budgetReached || expired(), results };
    return truncateResponse(response, limits.responseBytes, () => {
      response.truncated = true;
      return !!results.pop();
    });
  } catch { return failure("unavailable", "Knowledge search unavailable or unsafe scope."); }
}
