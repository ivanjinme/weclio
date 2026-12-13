import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../../config.js";
import { log } from "../../logger.js";
import type { AgentBackendKind } from "../../backend/types.js";
import { hasUnsafeDisplayControl } from "../../core/display-safety.js";
import { acquireLock, LockError, PrivateJsonStore } from "../../core/safe-fs.js";
import { canonicalPath, within } from "../../core/paths.js";
import { queryHistory } from "../memory/history-query.js";
import { scanMemory, type MemoryOptions } from "../memory/memory.js";
import { listTopicMemories, validTopicSlug } from "../memory/topics.js";
import { memoryRead, memoryWrite, previewMemoryWrite, type MemoryReadResult } from "../memory/store.js";
import { findExpiredMemoryEntries, promptFor } from "./anti-entropy.js";

const safe = (max: number) => z.string().max(max).refine(s => s.isWellFormed() && !hasUnsafeDisplayControl(s.replaceAll("\r\n", "\n")) && !scanMemory(s).length);
const text = safe(16384).min(1);
const single = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), text }),
  z.strictObject({ op: z.literal("patch"), oldText: text, text }),
  z.strictObject({ op: z.literal("remove"), oldText: text }),
]);
const operation = z.union([single, z.strictObject({ op: z.literal("batch"), operations: z.array(single).min(1).max(32) })]);
const candidate = z.strictObject({ operation, topic: z.string().refine(validTopicSlug).optional(),
  sourceAnchors: z.array(safe(256)).max(80), rationale: safe(1000), uncertainty: safe(1000) });
const proposal = candidate.extend({ proposalId: z.string().regex(/^[a-f0-9]{8}$/), expectedVersion: z.string().regex(/^(missing|[a-f0-9]{64})$/) });
const stateSchema = z.strictObject({ version: z.literal(1), lastReviewedTs: z.iso.datetime().optional(),
  pending: z.array(proposal).max(500) }).refine(s => new Set(s.pending.map(p => p.proposalId)).size === s.pending.length);
type State = z.infer<typeof stateSchema>;
export type ReviewProposal = z.infer<typeof proposal>;
export type ReviewResult = { kind: "error"; error: string } | { kind: "ok"; proposals?: ReviewProposal[]; proposal?: ReviewProposal;
  consumed?: number; noNew?: boolean; budgetReached?: boolean; rejected?: number };
type Options = MemoryOptions & { historyArchiveEnabled?: boolean; agentBackend?: AgentBackendKind };
export type RunPrompt = (prompt: string, signal: AbortSignal) => Promise<string>;
const error = (error: string): ReviewResult => ({ kind: "error", error });
const failed = (e: unknown) => error(e instanceof LockError && e.reason === "occupied" ? "busy" : "state_invalid");
// On the first write after upgrade, retain the last interactive timestamp and still-live
// proposals. The old companion file is never rewritten or consulted once state is current.
function schemaFor(dir: string, now: Date) {
  const legacy = z.strictObject({ version: z.literal(1), files: z.record(z.string(), z.unknown()),
    context: z.array(z.object({ ts: z.string().datetime({ offset: true }) })).max(2) });
  return z.union([stateSchema, legacy.transform(old => {
    const rows = z.object({ version: z.literal(1), proposals: z.array(z.object({
      status: z.string(), expiresAt: z.string(), proposalId: z.string(), baseMemoryHash: z.string(),
    }).passthrough()) });
    const previous = new PrivateJsonStore(resolve(dir, "review-proposals.json"), rows, 8 * 1024 * 1024).read();
    const ts = old.context.at(-1)?.ts;
    return stateSchema.parse({ version: 1, lastReviewedTs: ts && new Date(ts).toISOString(),
      pending: previous?.proposals.filter(p => p.status === "pending" && Date.parse(p.expiresAt) > now.getTime())
        .map(p => ({ ...candidate.strip().parse(p), proposalId: p.proposalId.slice(0, 8), expectedVersion: p.baseMemoryHash })) ?? [] });
  })]);
}

export class ReviewService {
  private readonly dir: string;
  constructor(readonly options: Options, private readonly runPrompt?: RunPrompt, private readonly now = () => new Date()) {
    this.dir = dirname(resolve(options.stateFile));
  }

  private open() {
    const path = resolve(this.dir, "review-state.json");
    if (within(canonicalPath(this.dir), canonicalPath(this.options.defaultCwd)) ||
        [path, resolve(this.dir, "review.lock")].includes(canonicalPath(this.options.stateFile))) throw new Error();
    const store = new PrivateJsonStore<State>(path, schemaFor(this.dir, this.now()), 4 * 1024 * 1024);
    return { store, state: store.read() ?? { version: 1, pending: [] } as State };
  }

  list(): ReviewResult {
    try { return { kind: "ok", proposals: this.open().state.pending }; } catch (e) { return failed(e); }
  }
  show(id: string): ReviewResult {
    const result = this.list();
    if (result.kind === "error") return result;
    const proposal = result.proposals?.find(p => p.proposalId === id);
    return proposal ? { kind: "ok", proposal } : error("missing");
  }
  approve(id: string) { return this.decide(id, true); }
  reject(id: string) { return this.decide(id, false); }
  rejectAll(ids?: string[]) { return this.decide(undefined, false, ids); }
  private decide(id: string | undefined, approve: boolean, ids?: string[]): ReviewResult {
    let lock, applied = false;
    try {
      lock = acquireLock(resolve(this.dir, "review.lock"));
      const { store, state } = this.open();
      const selected = state.pending.filter(p => id !== undefined ? p.proposalId === id : !ids || ids.includes(p.proposalId));
      if (!selected.length && (id !== undefined || ids)) return error("missing");
      if (approve) {
        const p = selected[0]!;
        const result = memoryWrite(this.options, { ...p.operation, expectedVersion: p.expectedVersion, topic: p.topic });
        if (result.kind === "error") return error(result.error);
        applied = true;
      }
      state.pending = state.pending.filter(p => !selected.includes(p));
      if (store.write(state).uncertain) return error("approval_uncertain");
      return { kind: "ok", rejected: approve ? 0 : selected.length };
    } catch (e) { return applied ? error("approval_uncertain") : failed(e); }
    finally { lock?.release(); }
  }

  async run({ signal, onProgress }: {
    signal?: AbortSignal;
    onProgress?: (info: { stage: "analyzing"; events: number; expired: number }) => void;
  } = {}): Promise<ReviewResult> {
    if (this.options.historyArchiveEnabled === false) return error("disabled");
    let lock, memoryLock;
    try {
      lock = acquireLock(resolve(this.dir, "review.lock"));
      const { state, store } = this.open(), today = this.now().toISOString().slice(0, 10);
      const history = queryHistory(this.options, {}, { since: state.lastReviewedTs });
      if (history.kind === "error" || history.unavailable) return error("history_invalid");
      const events = history.messages!;
      const core = memoryRead(this.options);
      if (core.kind === "error" || core.truncated || core.warnings?.length) return error("memory_invalid");
      const targets = new Map<string, MemoryReadResult>([["", core]]);
      let remaining = 32 * 1024;
      for (const { topic } of listTopicMemories(this.options).topics) {
        const value = memoryRead(this.options, topic);
        if (value.kind === "ok" && value.exists && !value.truncated && !value.warnings?.length && value.bytes <= remaining) {
          targets.set(topic, value); remaining -= value.bytes;
        }
      }
      const expired = [...targets].flatMap(([topic, value]) => findExpiredMemoryEntries(value.text, today, !!topic)
        .map(oldText => ({ topic, oldText })));
      const timeout = AbortSignal.timeout(120000), stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      if (stop.aborted) return error("cancelled");
      const changes: z.infer<typeof candidate>[] = [];
      if (events.length) {
        if (!this.runPrompt) return error("model_failed");
        const topics = Object.fromEntries([...targets].filter(([key]) => key).map(([key, value]) => [key, value.text]));
        let prompt = promptFor(events, core.text, today, topics, expired.map(e => e.oldText));
        while (Buffer.byteLength(prompt) > 128 * 1024 && events.length) {
          const ts = events.at(-1)!.ts;
          while (events.at(-1)?.ts === ts) events.pop();
          prompt = promptFor(events, core.text, today, topics, expired.map(e => e.oldText));
          history.hasMore = true;
        }
        if (!events.length) return error("history_budget");
        try {
          onProgress?.({ stage: "analyzing", events: events.length, expired: expired.length });
          const raw = await this.runPrompt(prompt, stop);
          if (Buffer.byteLength(raw) > 128 * 1024) return error("invalid_response");
          const output = z.strictObject({ proposals: z.array(candidate).max(8) }).parse(JSON.parse(raw));
          for (const p of output.proposals) {
            if (!p.sourceAnchors.length || p.sourceAnchors.some(a => !events.some(e => e.anchor === a))) return error("invalid_response");
            changes.push(p);
          }
        } catch { return error(stop.aborted ? "cancelled" : "model_failed"); }
      }
      if (stop.aborted) return error("cancelled");
      const proposals: ReviewProposal[] = [];
      for (const { topic, oldText } of expired) {
        const covered = [...changes, ...state.pending.filter(p => p.expectedVersion === targets.get(topic)?.version)]
          .some(p => (p.topic ?? "") === topic &&
          (p.operation.op === "batch" ? p.operation.operations : [p.operation]).some(op => op.op !== "add" && op.oldText.includes(oldText.trimEnd())));
        if (!covered && changes.length < 8) changes.push({ operation: { op: "remove", oldText }, topic: topic || undefined,
          rationale: "Expired · until", uncertainty: "", sourceAnchors: [] });
      }
      // A file version can be consumed only once. Check independent proposals
      // against that baseline, then preview the exact ordered batch we publish.
      for (const [topic, group] of Map.groupBy(changes, c => c.topic ?? "")) {
        const target = targets.get(topic);
        if (!target) return error("invalid_target");
        const expectedVersion = target.version;
        const change = { ...group[0]! };
        if (group.length > 1) {
          const ranges: [number, number][] = [];
          const operations: z.infer<typeof single>[] = [];
          for (const { operation } of group) {
            const trial = previewMemoryWrite(target.text, { ...operation, expectedVersion });
            if (trial.kind === "error" || trial.text === target.text) return error("invalid_response");
            // A batch may edit its own output. Compare baseline spans only
            // with earlier proposals, then publish this proposal's spans.
            const own: [number, number][] = [];
            for (const step of operation.op === "batch" ? operation.operations : [operation]) {
              operations.push(step);
              if (step.op === "add") continue;
              // Earlier steps can create a match or disambiguate repeated text.
              for (let start = target.text.indexOf(step.oldText); start >= 0; start = target.text.indexOf(step.oldText, start + 1)) {
                const end = start + step.oldText.length;
                if (ranges.some(([a, b]) => start < b && a < end)) return error("conflict");
                own.push([start, end]);
              }
            }
            for (const span of own) ranges.push(span);
          }
          change.operation = { op: "batch", operations };
          change.sourceAnchors = [...new Set(group.flatMap(c => c.sourceAnchors))];
          for (const key of ["rationale", "uncertainty"] as const)
            change[key] = [...new Set(group.map(c => c[key]).filter(Boolean))].join("\n");
          if (!candidate.safeParse(change).success) return error("invalid_response");
        }
        const preview = previewMemoryWrite(target.text, { ...change.operation, expectedVersion });
        if (preview.kind === "error" || preview.text === target.text) return error("invalid_response");
        const proposalId = randomBytes(4).toString("hex");
        proposals.push({ ...change, proposalId, expectedVersion });
      }
      if (!events.length && !proposals.length) return { kind: "ok", noNew: true, proposals: [] };
      // Do not hold the writer lock across model I/O. Revalidate the model's
      // entire input snapshot (even a no-op response can consume history).
      memoryLock = acquireLock(resolve(this.dir, "memory.lock"));
      for (const [topic, original] of targets) {
        const current = memoryRead(this.options, topic || undefined);
        if (current.kind !== "ok" || current.version !== original.version) return error("conflict");
      }
      state.lastReviewedTs = events.at(-1)?.ts ?? state.lastReviewedTs;
      state.pending.push(...proposals);
      lock.verify();
      if (store.write(state).uncertain) return error("state_invalid");
      return { kind: "ok", consumed: events.length, proposals, budgetReached: history.hasMore };
    } catch (e) { return failed(e); }
    finally { memoryLock?.release(); lock?.release(); }
  }
}

export function autoReview(config: Pick<Config, "reviewAutoEnabled" | "historyArchiveEnabled" | "reviewAutoIntervalMinutes" | "reviewAutoMaxRunsPerDay">,
  service: Pick<ReviewService, "run">, deliver: (result: ReviewResult, signal: AbortSignal) => Promise<void>, busy: () => boolean) {
  const controller = new AbortController(), { signal } = controller;
  let timer: NodeJS.Timeout | undefined, job: Promise<void> | undefined, day = "", count = 0;
  const tick = () => {
    if (signal.aborted || !timer || job || busy()) return;
    const today = new Date().toISOString().slice(0, 10);
    if (day !== today) { day = today; count = 0; }
    if (count >= config.reviewAutoMaxRunsPerDay) return;
    job = service.run({ signal }).then(async result => {
      if (signal.aborted || (result.kind === "ok" ? result.noNew : result.error === "busy")) return;
      if (result.kind === "error" || result.consumed) count++;
      if (result.kind === "error") log("review_run_failed");
      else if (result.proposals?.length) await deliver(result, signal);
    }).catch(() => log("review_run_failed")).finally(() => { job = undefined; });
  };
  return {
    start() {
      if (!timer && config.reviewAutoEnabled && config.historyArchiveEnabled)
        timer = setInterval(tick, config.reviewAutoIntervalMinutes * 60000).unref();
    },
    async stop() { clearInterval(timer); controller.abort(); await job; },
  };
}
