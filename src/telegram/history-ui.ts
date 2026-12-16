import { parseChatKey } from "../bridge/chat-key.js";
import { monthName, queryHistory, redactHistory, type HistoryOptions } from "../bridge/memory/history.js";
import { expandCjkFallbackTerms, type QueryMessage } from "../bridge/memory/history-query.js";
import type { MessageKey } from "../i18n.js";
import { splitText, type FormattedChunk } from "./formatter.js";
import { escapeHtml } from "./markdown.js";

type Translator = (key: MessageKey, params?: Record<string, string | number>) => string;

function highlight(body: string, pattern: RegExp) {
  let at = 0, count = 0, html = "";
  for (const match of body.matchAll(pattern)) {
    if (!match[0]) continue;
    if (++count > 12) break;
    html += escapeHtml(body.slice(at, match.index)) + "<b>" + escapeHtml(match[0]) + "</b>";
    at = match.index + match[0].length;
  }
  return html + escapeHtml(body.slice(at));
}

function turns(hits: QueryMessage[]) {
  const seen = new Set<string>(), byId = new Map(hits.map(m => [m.anchor, m]));
  const cards: QueryMessage[][] = [];
  for (const hit of hits) {
    if (seen.has(hit.anchor)) continue;
    seen.add(hit.anchor);
    const other = hit.neighbor;
    if (!other || seen.has(other.anchor)) { cards.push([hit]); continue; }
    const pair = byId.get(other.anchor) ?? other;
    seen.add(pair.anchor);
    cards.push(hit.role === "user" ? [hit, pair] : [pair, hit]);
  }
  return cards;
}

export function historyCards(options: HistoryOptions, raw: string, t: Translator): FormattedChunk[] {
  const prefix = /^(\d{4}-\d{2})(?:\s+|$)/.exec(raw.trim());
  const month = prefix?.[1], query = raw.trim().slice(prefix?.[0].length ?? 0).trim();
  if (!query || month && !monthName.test(month)) return [{ plain: t("historyUsage") }];
  const result = queryHistory(options, { query, month, context: true });
  if (result.kind === "error") return [{ plain: t(result.error === "invalid_regex" ? "historyInvalidRegex" : "historyUsage") }];
  const cards = turns(result.messages ?? []);
  if (!cards.length) return [{ plain: t("historyEmpty") + (result.budgetReached ? "\n\n" + t("historyBudget") : "") }];

  // The query has already passed the bounded-regex validator.
  const terms = query.split(/\s+/);
  const fallback = result.relaxed && terms.length === 1 && !query.startsWith("/") ? expandCjkFallbackTerms(query) : [];
  const pattern = new RegExp(query.startsWith("/") ? query.slice(1, query.lastIndexOf("/"))
    : (fallback.length ? fallback : terms).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "giu");
  const header = t("historyHeader", { query: Array.from(redactHistory(raw)).slice(0, 80).join(""),
    count: cards.length, unit: t(cards.length === 1 ? "historyTurnOne" : "historyTurnMany") });
  const chunks: FormattedChunk[] = [];
  let plain = "", html = "", blocks = 0;
  function add(body: string, markup = escapeHtml(body)) {
    if (html && (html.length + markup.length > 3900 || blocks >= 5)) {
      chunks.push({ plain, html }); plain = html = ""; blocks = 0;
    }
    plain += (plain ? "\n\n" : "") + body;
    html += (html ? "\n\n" : "") + markup;
    blocks++;
  }
  add(header + (result.relaxed ? "\n" + t("historyRelaxed") : ""));
  for (const card of cards) {
    const first = card[0]!, id = first.threadId ?? parseChatKey(first.chatKey).threadId;
    const kind = first.kind === "async" ? t("historyKindAsync") : first.kind === "partial" ? t("historyKindPartial")
      : first.kind === "scheduled" ? t("historyKindScheduled") : "";
    add([new Date(first.ts).toLocaleString(), id ? t("topicThread", { id }) : t("mainChat"), kind].filter(Boolean).join(" · "));
    for (const row of card) {
      const label = t(row.role === "user" ? "historyAsk" : "historyAnswer");
      for (const part of splitText(row.text, 560)) {
        const quote = part.length > 160 ? "<blockquote expandable>" : "<blockquote>";
        add(label + part, quote + escapeHtml(label) + highlight(part, pattern) + "</blockquote>");
      }
    }
  }
  if (result.hasMore) add(t("historyMore"));
  if (result.budgetReached) add(t("historyBudget"));
  if (plain) chunks.push({ plain, html });
  return chunks;
}
