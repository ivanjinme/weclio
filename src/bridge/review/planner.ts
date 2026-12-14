import { z } from "zod";
import { hasUnsafeDisplayControl } from "../../core/display-safety.js";
import type { QueryMessage } from "../memory/history-query.js";
import { scanMemory } from "../memory/memory.js";
import { validTopicSlug } from "../memory/topics.js";
import { previewMemoryWrite, type MemoryReadResult } from "../memory/store.js";
import { reviewEvent } from "./anti-entropy.js";

const safe = (max: number) => z.string().max(max).refine(s => s.isWellFormed() && !hasUnsafeDisplayControl(s.replaceAll("\r\n", "\n")) && !scanMemory(s).length);
const text = safe(16384).min(1);
const single = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), text }),
  z.strictObject({ op: z.literal("patch"), oldText: text, text }),
  z.strictObject({ op: z.literal("remove"), oldText: text }),
]);
const operation = z.union([single, z.strictObject({ op: z.literal("batch"), operations: z.array(single).min(1).max(32) })]);
export const candidate = z.strictObject({ operation, topic: z.string().refine(validTopicSlug).optional(),
  sourceAnchors: z.array(safe(256)).max(80), rationale: safe(1000), uncertainty: safe(1000) });
const date = z.iso.datetime();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const proposal = candidate.extend({
  proposalId: z.string().regex(/^[a-f0-9]{8}$/), expectedVersion: z.union([z.literal("missing"), digest]),
  createdAt: date.optional(), expiresAt: date.optional(),
});
const failure = z.strictObject({
  fingerprint: digest, through: date, attempts: z.int().positive(), lastFailedAt: date, error: z.string().max(64), transient: z.boolean().optional(),
});
export const stateSchema = z.strictObject({
  version: z.literal(1), lastReviewedTs: date.optional(), pending: z.array(proposal).max(500),
  rejected: z.array(z.strictObject({ fingerprint: digest, expiresAt: date })).max(500).optional(),
  failure: failure.optional(), quarantined: failure.optional(),
  auto: z.strictObject({ lastAttemptAt: date, count: z.int().nonnegative() }).optional(),
}).refine(s => new Set(s.pending.map(p => p.proposalId)).size === s.pending.length);
export type State = z.infer<typeof stateSchema>;
export type Candidate = z.infer<typeof candidate>;
export type ReviewProposal = z.infer<typeof proposal>;
export type ReviewResult = { kind: "error"; error: string; reason?: string } | { kind: "ok"; proposals?: ReviewProposal[]; proposal?: ReviewProposal;
  consumed?: number; noNew?: boolean; budgetReached?: boolean; rejected?: number };

export function parseResponse(raw: string, events: QueryMessage[], limit: number): Candidate[] | string {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 128 * 1024) return "invalid_response";
  const body = raw.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(body);
  let parsed: unknown;
  try { parsed = JSON.parse(fence?.[1] ?? body); } catch { return "invalid_json"; }
  const output = z.strictObject({ proposals: z.array(candidate).max(limit) }).safeParse(parsed);
  if (!output.success) return "invalid_schema";
  const anchors = new Set(events.map(e => e.anchor));
  for (const p of output.data.proposals) {
    if (!p.sourceAnchors.length || p.sourceAnchors.some(a => !anchors.has(a))) return "invalid_response";
  }
  return output.data.proposals;
}

// The empty prompt already includes the array brackets. Count each serialized event
// and separator once, admitting or dropping whole timestamp groups.
export function fitEvents(events: QueryMessage[], budget: number) {
  let used = 0;
  for (const group of Map.groupBy(events, e => e.ts).values()) {
    for (const event of group) {
      budget -= Buffer.byteLength(JSON.stringify(reviewEvent(event))) + (used++ ? 1 : 0);
    }
    if (budget < 0) {
      const keep = used - group.length;
      events.length = keep || group.length; // Keep the offending group for failure fingerprinting only.
      return keep ? "trimmed" : "oversized";
    }
  }
  return "fits";
}

export function previewProposals(changes: Candidate[], targets: Map<string, MemoryReadResult>, nextId: () => string): ReviewProposal[] | string {
  const proposals: ReviewProposal[] = [];
  // A file version can be consumed only once. Check independent proposals
  // against that baseline, then preview the exact ordered batch we publish.
  for (const [topic, group] of Map.groupBy(changes, c => c.topic ?? "")) {
    const target = targets.get(topic);
    if (!target) return "invalid_target";
    const expectedVersion = target.version;
    const change = { ...group[0]! };
    if (group.length > 1) {
      const ranges: [number, number][] = [];
      const operations: z.infer<typeof single>[] = [];
      for (const { operation } of group) {
        const trial = previewMemoryWrite(target.text, { ...operation, expectedVersion });
        if (trial.kind === "error" || trial.text === target.text) return "invalid_response";
        // A batch may edit its own output. Compare baseline spans only
        // with earlier proposals, then publish this proposal's spans.
        const own: [number, number][] = [];
        for (const step of operation.op === "batch" ? operation.operations : [operation]) {
          operations.push(step);
          if (step.op === "add") continue;
          // Earlier steps can create a match or disambiguate repeated text.
          for (let start = target.text.indexOf(step.oldText); start >= 0; start = target.text.indexOf(step.oldText, start + 1)) {
            const end = start + step.oldText.length;
            if (ranges.some(([a, b]) => start < b && a < end)) return "conflict";
            own.push([start, end]);
          }
        }
        for (const span of own) ranges.push(span);
      }
      change.operation = { op: "batch", operations };
      change.sourceAnchors = [...new Set(group.flatMap(c => c.sourceAnchors))];
      for (const key of ["rationale", "uncertainty"] as const)
        change[key] = [...new Set(group.map(c => c[key]).filter(Boolean))].join("\n");
      if (!candidate.safeParse(change).success) return "invalid_response";
    }
    const preview = previewMemoryWrite(target.text, { ...change.operation, expectedVersion });
    if (preview.kind === "error" || preview.text === target.text) return "invalid_response";
    const proposalId = nextId();
    proposals.push({ ...change, proposalId, expectedVersion });
  }
  return proposals;
}
