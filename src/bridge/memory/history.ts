import { redactSecrets } from "../../core/secrets.js";
import { cleanHistoryField } from "../../core/text-redaction.js";
import { monthName, scanHistory, type HistoryEntry, type HistoryOptions, type HistoryOrigin, type HistoryRow as Row } from "./history-archive.js";
import { readHistoryIndex, type HistoryIndex } from "./history-index.js";
import { candidates, neighbors, regexBudget, telegramField } from "./history-index-query.js";

// Stable public API. Index readers depend only on the JSONL source below this layer.
export { cleanHistoryField, redactHistory } from "../../core/text-redaction.js";
export {
  appendHistory, appendHistoryChecked, historyLocation, parseHistoryRow, scanHistory, verifyHistoryFile,
  MAX_HISTORY_BYTES, MAX_HISTORY_FILES, MAX_HISTORY_TEXT_CHARACTERS, MAX_HISTORY_TEXT_CHARS,
  type AppendHistoryResult, type AppendHistoryStatus, type HistoryEntry, type HistoryKind,
  type HistoryOptions, type HistoryOrigin, type HistoryRow,
} from "./history-archive.js";

export interface HistoryHit {
  ts: string; role: HistoryEntry["role"]; chatKey: string; threadId?: number; sessionId?: string;
  kind: HistoryEntry["kind"]; excerpt: string; contextRole?: HistoryEntry["role"]; contextExcerpt?: string;
  contextDirection?: "before" | "after"; contextOffset?: number; contextLine?: number;
  contextChatKey?: string; contextThreadId?: number;
  file?: string; line?: number; offset?: number;
  v?: 2; id?: string; origin?: HistoryOrigin; // Absent for legacy records; do not invent provenance.
}
export type HistorySearchResult = { kind: "usage" | "invalid-regex" } |
  { kind: "ok"; matches: HistoryHit[]; hasMore: boolean; budgetReached: boolean; relaxed?: boolean };
export const MAX_HISTORY_MATCHES = 8;

interface Query { month?: string; regex?: RegExp; keyword?: string }
function parseQuery(raw: string): Query | HistorySearchResult {
  let query = raw.trim(), month: string | undefined;
  if (!query) return { kind: "usage" };
  const prefix = /^(\d{4}-\d{2})(?:\s+|$)/.exec(query);
  if (prefix) {
    if (!monthName.test(prefix[1]!)) return { kind: "usage" };
    month = prefix[1]; query = query.slice(prefix[0].length).trim();
  }
  if (!query) return { kind: "usage" };
  if (!query.startsWith("/")) return { month, keyword: query.toLowerCase() };
  const match = /^\/([\s\S]*)\/(i?)$/.exec(query);
  if (!match || Array.from(match[1]!).length > 120 || !safeRegex(match[1]!)) return { kind: "invalid-regex" };
  try { return { month, regex: new RegExp(match[1]!, "iu") }; } catch { return { kind: "invalid-regex" }; }
}
// Intentionally conservative: no quantified groups, lookaround/backreferences, or repeated variable quantifiers.
// This rejects nested/ambiguous repetition rather than trying to prove arbitrary JavaScript regexes safe.
export function safeRegex(pattern: string): boolean {
  let inClass = false, variable = 0, quantifiers = 0, previous = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[++i];
      if (!inClass && next && /[1-9k]/.test(next)) return false;
      previous = "atom"; continue;
    }
    if (ch === "[" && !inClass) { inClass = true; continue; }
    if (ch === "]" && inClass) { inClass = false; previous = "atom"; continue; }
    if (inClass) continue;
    if (ch === "(" && pattern[i + 1] === "?" && pattern[i + 2] !== ":") return false;
    if (ch === "?" && pattern[i - 1] === "(" && pattern[i + 1] === ":") continue;
    if ("*+?{".includes(ch)) {
      if (previous === ")" || previous === "quantifier") return false;
      if (++quantifiers > 8) return false;
      if (ch === "{") {
        const bound = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
        if (!bound || Number(bound[1]) > 100 || (bound[2] !== undefined && (!bound[2] || Number(bound[2]) > 100))) return false;
        if (bound[2] !== undefined && ++variable > 1) return false;
        i += bound[0].length - 1;
      } else if (++variable > 1) return false;
      previous = "quantifier";
    } else previous = ch;
  }
  return true;
}
export function historyExcerpt(text: string, offset: number, length: number): string {
  const chars = Array.from(text), at = Array.from(text.slice(0, offset)).length;
  const start = Math.max(0, Math.min(at - Math.floor(length / 3), chars.length - length));
  return (start ? "…" : "") + chars.slice(start, start + length).join("") + (start + length < chars.length ? "…" : "");
}
function sameConversation(a: Row, b: Row): boolean {
  return a.sessionId ? a.sessionId === b.sessionId : !b.sessionId && a.chatKey === b.chatKey;
}

/** Legacy Telegram syntax/order/context and archive-disabled local reads remain unchanged. */
export function searchHistory(options: HistoryOptions, rawQuery: string): HistorySearchResult {
  const query = parseQuery(rawQuery);
  if ("kind" in query) return query;
  const run = (view?: HistoryIndex): HistorySearchResult => {
    const scan = view ? undefined : scanHistory(options, query.month);
    const result: Extract<HistorySearchResult, { kind: "ok" }> = {
      kind: "ok", matches: [], hasMore: false, budgetReached: scan?.budgetReached ?? false,
    };
    const terms = query.regex ? [] : [...new Set(query.keyword!.split(/\s+/u).filter(Boolean))];
    type Match = { row: Row; index: number; at: number; matched: number };
    const strict: Match[] = [], partial: Match[] = [];
    const withinBudget = regexBudget();
    const collect = (requireAll: boolean) => {
      let index = -1;
      for (const row of view ? candidates(view, terms, undefined, query.regex, requireAll) : scan!.rows) {
        index++;
        if (!row) continue;
        if (!view && query.regex && !withinBudget(row.text)) { result.budgetReached = true; break; }
        const text = view ? redactSecrets(row.text) : row.text;
        let at = -1, matched = 0;
        if (query.regex) at = query.regex.exec(text)?.index ?? -1;
        else {
          const lower = text.toLowerCase();
          for (const term of terms) {
            const pos = lower.indexOf(term);
            if (pos < 0) continue;
            matched++;
            if (at < 0 || pos < at) at = pos;
          }
        }
        if (at < 0) continue;
        const hit = { row, index, at, matched };
        if (matched === terms.length) {
          strict.push(hit);
          if (strict.length > MAX_HISTORY_MATCHES) break;
        } else if ((!view || !requireAll) && !strict.length) {
          partial.push(hit);
          partial.sort((a, b) => b.matched - a.matched || a.index - b.index);
          if (partial.length > MAX_HISTORY_MATCHES + 1) partial.pop();
        }
      }
    };
    collect(true);
    if (view && terms.length >= 2 && !strict.length) collect(false);
    const hits = strict.length ? strict : partial;
    if (view?.budgetReached) result.budgetReached = true;
    if (!strict.length && partial.length) result.relaxed = true;
    result.hasMore = hits.length > MAX_HISTORY_MATCHES;
    result.matches = hits.slice(0, MAX_HISTORY_MATCHES).map(({ index, row, at }) => {
      const neighbor = (step: number): Row | undefined => {
        if (view) {
          for (const other of neighbors(view, row, step < 0, true)) return other.role !== row.role ? other : undefined;
          return;
        }
        for (let cursor = index + step; cursor >= 0 && cursor < scan!.rows.length; cursor += step) {
          const other = scan!.rows[cursor];
          if (!other || other.file !== row.file) return;
          if (sameConversation(row, other)) return other.role !== row.role ? other : undefined;
        }
      };
      const preferred = row.role === "user" ? -1 : 1;
      const preferredNeighbor = neighbor(preferred);
      const context = preferredNeighbor ?? neighbor(-preferred);
      const contextDirection = context
        ? ((preferredNeighbor ? preferred : -preferred) < 0 ? "after" as const : "before" as const)
        : undefined;
      return { ts: row.ts, role: row.role, chatKey: telegramField(row.chatKey), threadId: row.threadId,
        sessionId: row.sessionId ? telegramField(row.sessionId) : undefined, kind: row.kind,
        excerpt: historyExcerpt(cleanHistoryField(row.text), at, 200),
        ...(row.v === 2 ? { v: 2 as const, id: telegramField(row.id!), origin: row.origin } : {}),
        ...(context ? {
          contextRole: context.role,
          contextExcerpt: historyExcerpt(cleanHistoryField(context.text), 0, 100),
          contextDirection,
          contextOffset: context.offset,
          ...(context.line ? { contextLine: context.line } : {}),
          contextChatKey: telegramField(context.chatKey),
          ...(context.threadId !== undefined ? { contextThreadId: context.threadId } : {}),
        } : {}),
        file: row.file, ...(row.line ? { line: row.line } : {}), offset: row.offset };
    });
    return result;
  };
  return readHistoryIndex(options, run, query.month) ?? run();
}
