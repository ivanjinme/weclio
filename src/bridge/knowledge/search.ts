import { relative, resolve, sep } from "node:path";
import { z } from "zod";
import { cjkFallbackMinimum, expandCjkFallbackTerms } from "../../core/search-terms.js";
import { redactHistory } from "../../core/text-redaction.js";
import { cleanRedacted, extractNoteMetadata, formatUtcTimestamp, KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_RG_PATHS,
  openKnowledgeContext, scopeFields, snippetAt, truncateResponse, walkVault, type KnowledgeBaseOptions } from "./fs.js";

export { KNOWLEDGE_RG_PATHS };
export type KnowledgeSearchOptions = KnowledgeBaseOptions;
export interface KnowledgeSearchHit {
  path: string; updatedAt: string; title?: string; tags?: string[]; pathMatched: boolean; matches: Array<{ line: number; snippet: string }>;
}
export type KnowledgeSearchResult = { kind: "error"; error: string; message: string } | {
  kind: "ok"; engine: "rg" | "node"; scope: string; query: string; totalMatched: number;
  truncated: boolean; budgetReached: boolean; relaxed?: true; results: KnowledgeSearchHit[];
};
export const KNOWLEDGE_SEARCH_LIMITS = { fileBytes: 512 * 1024, files: 2000, entries: 6000, depth: 12,
  readBytes: 8 * 1024 * 1024, milliseconds: 4000, rgBytes: 2 * 1024 * 1024, responseBytes: 7 * 1024, maxMatches: 2, snippetChars: 140 } as const;

const failure = (error: string, message: string): KnowledgeSearchResult => ({ kind: "error", error, message });
const schema = z.strictObject({ ...scopeFields,
  query: z.string().trim().min(1).max(256).refine(q => !q.includes("\0") && q.split(/\s+/u).length <= 8),
  limit: z.int().min(1).max(20).optional(), sort: z.enum(["recent", "relevance"]).optional(),
});

function fallbackFor(query: string) {
  const normalized = query.normalize("NFKC"), separator = /[\s/\\_]/u;
  if (separator.test(query) || separator.test(normalized) || /\.[a-z0-9]{1,8}$/i.test(normalized)) return [];
  return expandCjkFallbackTerms(query);
}

type RankedHit = { hit: KnowledgeSearchHit; coverage: number; priority: number; score: number; mtimeSec: number; dateKey: number };
type Candidate = { rel: string; raw: string; lower: string; lowerPath: string; mtimeMs: number };

function rankNote(note: Candidate, terms: string[], relaxed: boolean): RankedHit {
  const { rel, raw, lower, lowerPath, mtimeMs } = note;
  const limits = KNOWLEDGE_SEARCH_LIMITS;
  // Only relaxed matches need a distinct, visible term count. Strict membership is literal.
  const covered = relaxed ? new Set<string>() : undefined;
  const safe = redactHistory(raw), { dateKey, ...meta } = extractNoteMetadata(raw, safe, rel);
  const title = meta.title?.toLowerCase();
  let pathTerms = 0, titleTerms = 0, score = 0;
  for (const term of terms) {
    if (lowerPath.includes(term)) { pathTerms++; covered?.add(term); }
    if (title?.includes(term)) titleTerms++;
  }
  const matches: KnowledgeSearchHit["matches"] = [];
  let firstSnippet: string | undefined;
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
    let folded = sanitized === line ? lowerLine : sanitized.toLowerCase();
    // A hidden value may itself contain a word like "hidden". Keep snippet offsets intact.
    if (covered && redacted !== line) {
      folded = folded.replace(/\[(?:sensitive field|sensitive argument|credential) hidden\]/g, mask => " ".repeat(mask.length));
    }
    let first = Infinity, novel = Infinity;
    for (const term of terms) {
      const position = folded.indexOf(term);
      if (position < 0 || covered && !lowerLine.includes(term)) continue;
      covered?.add(term);
      score++;
      if (position < first) first = position;
      if (firstSnippet !== undefined && !firstSnippet.includes(term)) novel = Math.min(novel, position);
    }
    // Keep the original second line until a line adds something the first snippet didn't show.
    if (novel !== Infinity) {
      matches[1] = { line: index + 1, snippet: snippetAt(sanitized, novel, limits.snippetChars) };
      firstSnippet = undefined;
    } else if (first !== Infinity && matches.length < limits.maxMatches) {
      matches.push({ line: index + 1, snippet: snippetAt(sanitized, first, limits.snippetChars) });
      if (covered && matches.length === 1) firstSnippet = snippetAt(folded, first, limits.snippetChars);
    }
  }
  return { hit: { path: rel, updatedAt: formatUtcTimestamp(mtimeMs), ...meta, pathMatched: pathTerms > 0, matches },
    coverage: covered?.size ?? 0, priority: pathTerms + titleTerms, score, mtimeSec: Math.floor(mtimeMs / 1000), dateKey };
}

export function knowledgeSearch(options: KnowledgeSearchOptions, input: unknown): KnowledgeSearchResult {
  try {
    if (!options.knowledgeRoot) return failure("unavailable", "Knowledge search unavailable or disabled.");
    const args = schema.safeParse(input).data;
    if (!args) return failure("invalid_input", "Invalid knowledge search arguments.");
    const limits = KNOWLEDGE_SEARCH_LIMITS, deadline = performance.now() + limits.milliseconds;
    const ctx = openKnowledgeContext(options, KNOWLEDGE_BASE_EXCLUDED, args.includeArchive);
    const { root, clean } = ctx, scope = resolve(root, args.scope ?? "");
    const terms = [...new Set(args.query.toLowerCase().split(/\s+/u))];
    const anchor = terms.reduce((best, term) => term.length > best.length ? term : best);
    const fallbackTerms = fallbackFor(args.query), minimum = cjkFallbackMinimum(fallbackTerms.length);
    const canRelax = fallbackTerms.length >= 2;
    const strictHits: RankedHit[] = [], fallbackHits: RankedHit[] = [];
    let budgetReached = false, readBytes = 0, scannedFiles = 0;

    function scan(vault: ReturnType<typeof walkVault>, fallbackOnly: boolean) {
      budgetReached ||= vault.budgetReached;
      // Node already visits every file. Collect tentative hits only until the first strict hit.
      let collectFallback = fallbackOnly || (vault.engine === "node" && !budgetReached && canRelax);
      for (const rel of vault.files) {
        if (vault.expired() || readBytes >= limits.readBytes) { budgetReached = true; break; }
        scannedFiles++;
        const loaded = vault.read(rel, limits.fileBytes, limits.readBytes - readBytes);
        if (loaded.kind === "budget") { budgetReached = true; break; }
        if (loaded.kind === "skip") { readBytes += loaded.chargedBytes; continue; }
        const { raw, stat, bytesRead } = loaded.value;
        readBytes += bytesRead;
        const lower = raw.toLowerCase(), lowerPath = rel.toLowerCase();
        const contains = (term: string) => lowerPath.includes(term) || lower.includes(term);
        const strict = !fallbackOnly && terms.every(contains);
        if (!strict) {
          if (!collectFallback) continue;
          let count = 0;
          for (const term of fallbackTerms) if (contains(term) && ++count >= minimum) break;
          if (count < minimum) continue;
        }
        const note = { rel, raw, lower, lowerPath, mtimeMs: stat.mtimeMs };
        if (strict) {
          collectFallback = false;
          fallbackHits.length = 0;
          strictHits.push(rankNote(note, terms, false));
        } else {
          const hit = rankNote(note, fallbackTerms, true);
          if (hit.coverage >= minimum) fallbackHits.push(hit);
        }
      }
      vault.verify();
    }

    const vault = walkVault(ctx, scope, { ...limits, deadline }, { anyOf: [anchor] });
    let engine = vault.engine, hits = strictHits;
    scan(vault, false);
    if (!strictHits.length && canRelax && !budgetReached && !vault.expired()) {
      if (engine === "rg") {
        const files = Math.max(0, limits.files - scannedFiles);
        if (!files || readBytes >= limits.readBytes) budgetReached = true;
        else {
          const second = walkVault(ctx, scope, { ...limits, deadline, files }, { anyOf: fallbackTerms });
          engine = second.engine;
          scan(second, true);
        }
      }
      hits = fallbackHits;
    }
    const byPath = (a: RankedHit, b: RankedHit) => a.hit.path < b.hit.path ? -1 : a.hit.path > b.hit.path ? 1 : 0;
    hits.sort(args.sort === "recent"
      ? (a, b) => b.coverage - a.coverage || b.mtimeSec - a.mtimeSec || b.dateKey - a.dateKey || b.priority - a.priority || b.score - a.score || byPath(a, b)
      : (a, b) => b.coverage - a.coverage || b.priority - a.priority || b.score - a.score || b.mtimeSec - a.mtimeSec || b.dateKey - a.dateKey || byPath(a, b));
    const results = hits.slice(0, args.limit ?? 8).map(h => h.hit);
    const response: KnowledgeSearchResult = { kind: "ok", engine, scope: clean(relative(root, scope).split(sep).join("/") || ".", 256),
      query: clean(args.query, 256), totalMatched: hits.length, truncated: hits.length > results.length,
      ...(hits === fallbackHits && hits.length ? { relaxed: true } : {}), budgetReached: budgetReached || vault.expired(), results };
    return truncateResponse(response, limits.responseBytes, () => {
      response.truncated = true;
      return !!results.pop();
    });
  } catch { return failure("unavailable", "Knowledge search unavailable or unsafe scope."); }
}
