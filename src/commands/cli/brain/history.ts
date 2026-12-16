import { argumentsFor, brainFlags, flag, value } from "../../../core/args.js";
import { z } from "zod";
import type { HistoryEntry } from "../../../bridge/memory/history-db.js";
import type { HistoryQuery, HistoryQueryResult } from "../../../bridge/memory/history-query.js";

export const HISTORY_USAGE = "wanda history search <terms> [--session-id ID] [--sort recent|relevance] | scroll --session-id ID --anchor ANCHOR [--window 0..20] | sessions [--limit 1..20] | messages [--session-id ID] [--context] [--limit 1..20] [--month YYYY-MM] | append [--stdin] [--json] | index [--rebuild]\nOptions: --context --chat-key KEY --after ISO|7d --before ISO|24h --include-internal --exclude-session-id ID --include-current --json --env-file PATH";

const appendInputSchema = z.object({
  role: z.enum(["user", "assistant"]),
  kind: z.enum(["message", "partial"]).default("message"),
  origin: z.enum(["interactive", "scheduled", "memory_consolidation", "review", "background"]).default("interactive"),
  chatKey: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  cwd: z.string().trim().min(1).max(2048).optional(),
  expectedDefaultCwd: z.string().trim().min(1).max(2048).optional(),
  text: z.string().max(256 * 1024),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
}).strict();

export type ParsedHistoryAppendInput = Omit<HistoryEntry, "chatKey"> & {
  chatKey?: string;
  expectedDefaultCwd?: string;
  idempotencyKey?: string;
};

export function parseHistoryAppendPayload(raw: string): ParsedHistoryAppendInput {
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { throw new Error("invalid_payload"); }
  const parsed = appendInputSchema.safeParse(decoded);
  if (!parsed.success) throw new Error("invalid_payload");
  return parsed.data;
}

export function parseHistoryAppendArgs(args: string[]): { json: boolean; envFile?: string } {
  const { values: v } = argumentsFor(args.slice(1), { ...brainFlags, stdin: flag });
  return { json: !!v.json, envFile: v["env-file"] };
}

export function parseHistoryArgs(args: string[]): { input: HistoryQuery; json: boolean; envFile?: string } {
  const [mode, ...rest] = args;
  if (!["search", "scroll", "sessions", "messages"].includes(mode ?? "")) throw new Error("invalid_arguments");
  const { values: v, positionals: positional } = argumentsFor(rest, { ...brainFlags, "chat-key": value, query: value,
    "session-id": value, anchor: value, window: value, limit: value, month: value, after: value, before: value, sort: value,
    "exclude-session-id": value, "include-current": flag, "include-internal": flag, context: flag }, true);
  if (v.sort && v.sort !== "recent" && v.sort !== "relevance" ||
      v.context && mode !== "search" && mode !== "messages" || v.month && mode !== "messages" ||
      v["include-current"] && v["exclude-session-id"]) throw new Error("invalid_arguments");
  const json = !!v.json, envFile = v["env-file"];
  const input: HistoryQuery = {};
  if (mode === "messages") input.view = "messages";
  if (v.context) input.context = true;
  if (v["include-internal"]) input.includeInternal = true;
  if (v["include-current"]) input.excludeSessionId = null;
  if (v.sort === "recent" || v.sort === "relevance") input.sort = v.sort;
  for (const key of ["window", "limit"] as const) if (v[key]) {
    if (!/^\d+$/.test(v[key])) throw new Error("invalid_arguments");
    input[key] = Number(v[key]);
  }
  const fields = { "chat-key": "chatKey", query: "query", "session-id": "sessionId", anchor: "anchor",
    after: "after", before: "before", month: "month", "exclude-session-id": "excludeSessionId" } as const;
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) if (v[key]) input[fields[key]] = v[key];
  if (mode === "search") {
    if (input.query && positional.length) throw new Error("invalid_arguments");
    input.query ??= positional.join(" ");
    if (!input.query.trim() || input.anchor || input.window !== undefined) throw new Error("invalid_arguments");
  } else if (mode === "scroll") {
    if (positional.length) {
      if (positional.length !== 2 || input.sessionId || input.anchor) throw new Error("invalid_arguments");
      [input.sessionId, input.anchor] = positional;
    }
    if (!input.sessionId || !input.anchor || input.query || input.limit !== undefined) throw new Error("invalid_arguments");
  } else if (positional.length || input.query || (mode === "sessions" && input.sessionId) || input.anchor || input.window !== undefined) throw new Error("invalid_arguments");
  if (input.sort === "relevance" && (mode !== "search" || input.query!.trim().startsWith("/"))) throw new Error("invalid_arguments");
  return { input, json, envFile };
}
export function formatHistoryResult(result: HistoryQueryResult, query?: string): string {
  if (result.kind === "error") return "History: " + result.error + (result.budgetReached ? " (search budget reached; result incomplete)" : "");
  const lines = [`History ${result.mode} · bounded archive${result.after ? " · after " + result.after : ""}${result.before ? " · before " + result.before : ""}`];
  if (result.relaxed) lines.push(query && !/\s/u.test(query.trim())
    ? "Relaxed CJK match (no exact phrase match)" : "Relaxed OR match (no exact all-terms match)");
  for (const row of result.messages ?? []) {
    lines.push(`${row.ts} · ${row.chatKey} · ${row.origin} · ${row.role}/${row.kind}\nSession: ${row.sessionId ?? "unknown"}\nAnchor: ${row.anchor}\n${row.text}`);
    if (row.neighbor) lines.push(`Context · ${row.neighbor.role} · ${row.neighbor.anchor}\n${row.neighbor.text}`);
  }
  for (const row of result.sessions ?? []) lines.push(`${row.firstAt} → ${row.lastAt} · ${row.chatKey} · ${row.origin}\nSession: ${row.sessionId ?? row.groupId} · ${row.messageCount} observed messages\n${row.cwd ?? ""}\nFirst: ${row.first}\nLast: ${row.last}\nAnchor: ${row.latestAnchor}`);
  if (!(result.messages?.length || result.sessions?.length)) lines.push("No matching archived messages/sessions.");
  if (result.mode === "scroll") lines.push(`hasBefore=${result.hasBefore} hasAfter=${result.hasAfter}`);
  if (result.hasMore) lines.push("More results exist; narrow the query or scroll using an anchor.");
  if (result.budgetReached) lines.push("Search budget reached; results and counts are incomplete.");
  if (result.unavailable) lines.push("Some archive paths are missing or unsafe; results may be incomplete.");
  return lines.join("\n\n");
}
