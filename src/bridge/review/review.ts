import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../../config.js";
import { log } from "../../logger.js";
import { authenticationRequired, BackendRpcError, type AgentBackendKind } from "../../backend/types.js";
import { hasUnsafeDisplayControl } from "../../core/display-safety.js";
import { acquireLock, LockError, PrivateJsonStore } from "../../core/safe-fs.js";
import { canonicalPath, within } from "../../core/paths.js";
import { queryHistory, type QueryMessage } from "../memory/history-query.js";
import { scanMemory, type MemoryOptions } from "../memory/memory.js";
import { listTopicMemories, validTopicSlug } from "../memory/topics.js";
import { memoryRead, memoryWrite, previewMemoryWrite, type MemoryReadResult } from "../memory/store.js";
import { findExpiredMemoryEntries, promptFor, reviewEvent } from "./anti-entropy.js";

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
const date = z.iso.datetime();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const proposal = candidate.extend({
  proposalId: z.string().regex(/^[a-f0-9]{8}$/), expectedVersion: z.union([z.literal("missing"), digest]),
  createdAt: date.optional(), expiresAt: date.optional(),
});
const failure = z.strictObject({
  fingerprint: digest, through: date, attempts: z.int().positive(), lastFailedAt: date, error: z.string().max(64), transient: z.boolean().optional(),
});
const stateSchema = z.strictObject({
  version: z.literal(1), lastReviewedTs: date.optional(), pending: z.array(proposal).max(500),
  rejected: z.array(z.strictObject({ fingerprint: digest, expiresAt: date })).max(500).optional(),
  failure: failure.optional(), quarantined: failure.optional(),
  auto: z.strictObject({ lastAttemptAt: date, count: z.int().nonnegative() }).optional(),
}).refine(s => new Set(s.pending.map(p => p.proposalId)).size === s.pending.length);
type State = z.infer<typeof stateSchema>;
type Candidate = z.infer<typeof candidate>;
export type ReviewProposal = z.infer<typeof proposal>;
export type ReviewResult = { kind: "error"; error: string; reason?: string } | { kind: "ok"; proposals?: ReviewProposal[]; proposal?: ReviewProposal;
  consumed?: number; noNew?: boolean; budgetReached?: boolean; rejected?: number };
export interface ReviewServiceOptions extends MemoryOptions {
  historyArchiveEnabled?: boolean;
  agentBackend?: AgentBackendKind;
  includeTopics?: boolean;
  maxPromptBytes?: number;
  maxProposals?: number;
  extraRules?: string;
  proposalTtlDays?: number;
  maxPending?: number;
  replaceStaleSameTarget?: boolean;
  excludeHistoryKinds?: ("partial" | "async")[];
  /** Automatic runs default to 3. Set explicitly to manage manual retries too. */
  maxFailureAttempts?: number;
}
export interface AutoReviewOptions {
  minEvents?: number;
  minUserMessages?: number;
  maxWaitDays?: number;
  jitterRatio?: number;
}
type AutoConfig = Pick<Config, "reviewAutoEnabled" | "historyArchiveEnabled" | "reviewAutoIntervalMinutes" | "reviewAutoMaxRunsPerDay">;
type Schedule = AutoReviewOptions & Pick<AutoConfig, "reviewAutoIntervalMinutes" | "reviewAutoMaxRunsPerDay">;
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

const DAY = 86_400_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Zod canonicalizes property order. Never retain rejected content or evidence in the ledger.
const fingerprint = ({ topic, operation }: Candidate) =>
  hash([topic ?? "", operation.op === "batch" ? operation.operations : [operation]]);

function parseResponse(raw: string, events: QueryMessage[], limit: number): Candidate[] | string {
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
function fitEvents(events: QueryMessage[], budget: number) {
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

function previewProposals(changes: Candidate[], targets: Map<string, MemoryReadResult>): ReviewProposal[] | string {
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
    const proposalId = randomBytes(4).toString("hex");
    proposals.push({ ...change, proposalId, expectedVersion });
  }
  return proposals;
}

export class ReviewService {
  private readonly dir: string;
  readonly options: ReviewServiceOptions;
  constructor(options: ReviewServiceOptions, private readonly runPrompt?: RunPrompt, private readonly now = () => new Date()) {
    const { defaultCwd, allowedRoots, stateFile, agentBackend, historyArchiveEnabled, wandaHome, sharedContextEnabled,
      rosterEnabled, knowledgeRoot, knowledgeInbox, knowledgeSkills, includeTopics, maxPromptBytes, maxProposals, extraRules,
      proposalTtlDays, maxPending, replaceStaleSameTarget, excludeHistoryKinds, maxFailureAttempts } = options;
    this.options = { defaultCwd, allowedRoots, stateFile, agentBackend, historyArchiveEnabled, wandaHome, sharedContextEnabled,
      rosterEnabled, knowledgeRoot, knowledgeInbox, knowledgeSkills, includeTopics, maxPromptBytes, maxProposals, extraRules,
      proposalTtlDays, maxPending, replaceStaleSameTarget, excludeHistoryKinds, maxFailureAttempts };
    this.dir = dirname(resolve(options.stateFile));
    for (const [value, max] of [[options.maxPending, 500], [options.maxProposals, 8], [options.maxPromptBytes, 128 * 1024],
      [options.maxFailureAttempts, Number.MAX_SAFE_INTEGER]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) throw new RangeError("invalid_review_limit");
    }
    if (options.proposalTtlDays !== undefined && !(options.proposalTtlDays > 0 && options.proposalTtlDays <= 36500))
      throw new RangeError("invalid_review_ttl");
  }

  private open() {
    const path = resolve(this.dir, "review-state.json");
    if (within(canonicalPath(this.dir), canonicalPath(this.options.defaultCwd)) ||
        [path, resolve(this.dir, "review.lock")].includes(canonicalPath(this.options.stateFile))) throw new Error();
    const store = new PrivateJsonStore<State>(path, schemaFor(this.dir, this.now()), 4 * 1024 * 1024);
    const state = store.read() ?? { version: 1, pending: [] } as State;
    return { store, state };
  }

  private filter(state: State, validOnly = false) {
    const now = this.now().getTime(), versions = new Map<string, string | undefined>();
    const pending = state.pending.filter(p => {
      if (p.expiresAt && Date.parse(p.expiresAt) <= now) return false;
      if (!validOnly && !this.options.replaceStaleSameTarget) return true;
      const key = p.topic ?? "";
      if (!versions.has(key)) {
        const current = memoryRead(this.options, p.topic);
        versions.set(key, current.kind === "ok" ? current.version : undefined);
      }
      // A temporary read failure is not evidence of a stale version.
      const version = versions.get(key);
      return version === undefined ? !validOnly : version === p.expectedVersion;
    });
    const rejected = state.rejected?.filter(r => Date.parse(r.expiresAt) > now);
    const dirty = pending.length !== state.pending.length || rejected?.length !== state.rejected?.length;
    return { pending, rejected, dirty };
  }

  // Only callers holding review.lock may persist maintenance, including on early returns.
  private openLocked() {
    const { store, state } = this.open();
    const { pending, rejected, dirty } = this.filter(state);
    if (dirty) {
      state.pending = pending;
      state.rejected = rejected;
      if (store.write(state).uncertain) throw new Error("state_invalid");
    }
    return { store, state };
  }

  list(): ReviewResult {
    let lock;
    try {
      const { state } = this.open();
      const { pending, dirty } = this.filter(state);
      if (!dirty) return { kind: "ok", proposals: pending };
      // Keep lists available during model I/O. Never write back an unlocked snapshot.
      try { lock = acquireLock(resolve(this.dir, "review.lock")); }
      catch (e) {
        if (e instanceof LockError && e.reason === "occupied") return { kind: "ok", proposals: pending };
        throw e;
      }
      return { kind: "ok", proposals: this.openLocked().state.pending };
    } catch (e) { return failed(e); }
    finally { lock?.release(); }
  }
  listValid(): ReviewResult {
    const result = this.list();
    if (result.kind === "error") return result;
    return { kind: "ok", proposals: this.filter({ version: 1, pending: result.proposals! }, true).pending };
  }
  show(id: string): ReviewResult {
    const result = this.list();
    if (result.kind === "error") return result;
    const proposal = result.proposals?.find(p => p.proposalId === id);
    return proposal ? { kind: "ok", proposal } : error("missing");
  }
  approve(id: string) { return id ? this.decide(id, true) : error("missing"); }
  reject(id: string) { return id ? this.decide(id, false) : error("missing"); }
  rejectAll(ids?: string[]) { return this.decide(undefined, false, ids); }
  private decide(id: string | undefined, approve: boolean, ids?: string[]): ReviewResult {
    let lock, applied = false;
    try {
      lock = acquireLock(resolve(this.dir, "review.lock"));
      const { store, state } = this.openLocked();
      const selected = state.pending.filter(p => id !== undefined ? p.proposalId === id : !ids || ids.includes(p.proposalId));
      if (!selected.length && (id !== undefined || ids)) return error("missing");
      if (approve) {
        const p = selected[0]!;
        const result = memoryWrite(this.options, { ...p.operation, expectedVersion: p.expectedVersion, topic: p.topic });
        if (result.kind === "error") return error(result.error);
        applied = true;
        if (this.options.replaceStaleSameTarget)
          state.pending = state.pending.filter(other => other.topic !== p.topic || other.expectedVersion !== p.expectedVersion);
      } else if (selected.length) {
        const expiresAt = new Date(this.now().getTime() + 30 * DAY).toISOString();
        const hashes = new Set(selected.map(fingerprint));
        state.rejected = [...(state.rejected ?? []).filter(r => !hashes.has(r.fingerprint)),
          ...Array.from(hashes, fingerprint => ({ fingerprint, expiresAt }))].slice(-500);
      }
      state.pending = state.pending.filter(p => !selected.includes(p));
      if (store.write(state).uncertain) return error("approval_uncertain");
      return { kind: "ok", rejected: approve ? 0 : selected.length };
    } catch (e) { return applied ? error("approval_uncertain") : failed(e); }
    finally { lock?.release(); }
  }

  async run({ signal, onProgress, auto }: {
    signal?: AbortSignal;
    onProgress?: (info: { stage: "analyzing"; events: number; expired: number }) => void;
    auto?: Schedule;
  } = {}): Promise<ReviewResult> {
    if (this.options.historyArchiveEnabled === false) return error("disabled");
    let lock: ReturnType<typeof acquireLock> | undefined, memoryLock;
    try {
      const held = acquireLock(resolve(this.dir, "review.lock"));
      lock = held;
      const { state, store } = this.openLocked(), now = this.now(), today = now.toISOString().slice(0, 10);
      const save = () => {
        held.verify();
        if (store.write(state).uncertain) throw new Error("state_invalid");
      };
      const managed = !!auto || this.options.maxFailureAttempts !== undefined;
      const limit = this.options.maxPending ?? 500;
      if (state.pending.length >= limit) return error("pending_full");
      const count = state.auto?.lastAttemptAt.startsWith(today) ? state.auto.count : 0;
      if (auto) {
        const interval = auto.reviewAutoIntervalMinutes * 60000;
        const attempts = state.failure?.transient ? state.failure.attempts : 0;
        const delay = Math.max(interval, Math.min(DAY, interval * 2 ** Math.max(0, attempts - 1)));
        if (count >= auto.reviewAutoMaxRunsPerDay || (state.auto && now.getTime() - Date.parse(state.auto.lastAttemptAt) < delay))
          return { kind: "ok", noNew: true };
      }

      // Quarantine moves only the unattended scan boundary. A manual retry can still
      // inspect the failed window until a successful later run commits a newer cursor.
      const since = managed && state.quarantined && state.quarantined.through > (state.lastReviewedTs ?? "")
        ? state.quarantined.through : state.lastReviewedTs;
      const history = queryHistory(this.options, {}, {
        since, excludeKinds: this.options.excludeHistoryKinds,
        minEvents: auto?.minEvents, minUserMessages: auto?.minUserMessages,
        waitBefore: auto?.maxWaitDays === undefined ? undefined : new Date(now.getTime() - auto.maxWaitDays * DAY).toISOString(),
      });
      if (history.kind === "error" || history.unavailable) return error("history_invalid");
      const events = history.messages!;
      const core = memoryRead(this.options);
      if (core.kind === "error" || core.truncated || core.warnings?.length) return error("memory_invalid");
      const targets = new Map<string, MemoryReadResult>([["", core]]);
      let remaining = 32 * 1024;
      for (const { topic } of this.options.includeTopics === false ? [] : listTopicMemories(this.options).topics) {
        const value = memoryRead(this.options, topic);
        if (value.kind === "ok" && value.exists && !value.truncated && !value.warnings?.length && value.bytes <= remaining) {
          targets.set(topic, value); remaining -= value.bytes;
        }
      }
      const expired = [...targets].flatMap(([topic, value]) => findExpiredMemoryEntries(value.text, today, !!topic)
        .map(oldText => ({ topic, oldText })));
      const timeout = AbortSignal.timeout(120000), stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      if (stop.aborted) return error("cancelled");
      const maxProposals = Math.min(this.options.maxProposals ?? 8, limit - state.pending.length);
      const rejected = new Set(state.rejected?.map(r => r.fingerprint));
      const allowed = (p: Candidate) => !rejected.has(fingerprint(p));
      let changes: Candidate[] = [];
      const previous = managed ? state.failure : undefined;
      const failWindow = (code: string, transient = false): ReviewResult => {
        const through = history.oversizedGroupTs ?? events.at(-1)?.ts;
        if (!managed || !through) return error(code);
        const fingerprint = hash(history.oversizedGroupTs ?? events.map(e => [e.anchor, e.ts, e.role, e.text]));
        const attempts = previous?.fingerprint === fingerprint && !!previous.transient === transient ? previous.attempts + 1 : 1;
        const record = { fingerprint, attempts, through, error: code, transient, lastFailedAt: this.now().toISOString() };
        if (!transient && attempts >= (this.options.maxFailureAttempts ?? 3)) {
          state.quarantined = record;
          delete state.failure;
          save();
          return { kind: "error", error: "window_quarantined", reason: code };
        }
        state.failure = record;
        save();
        return error(code);
      };
      if (history.oversizedGroupTs) return managed ? failWindow("history_budget") : error("history_invalid");
      if (events.length) {
        if (!this.runPrompt) return error("model_failed");
        // A growing archive must not reset the retry counter by changing the window tail.
        if (previous && events[0]!.ts <= previous.through) {
          while (events.at(-1)!.ts > previous.through) { events.pop(); history.hasMore = true; }
        }
        const topics = Object.fromEntries([...targets].filter(([key]) => key).map(([key, value]) => [key, value.text]));
        const entries = expired.map(e => e.oldText);
        const build = (rows: QueryMessage[]) => promptFor(rows, core.text, today, topics, entries, maxProposals, this.options.extraRules);
        const budget = this.options.maxPromptBytes ?? 128 * 1024;
        const available = budget - Buffer.byteLength(build([]));
        if (available <= 0) return error("history_budget"); // Configuration, not an offending window.
        const fit = fitEvents(events, available);
        if (fit === "oversized") return failWindow("history_budget");
        if (fit === "trimmed") history.hasMore = true;
        const prompt = build(events);
        if (auto) {
          // Reserve before dispatch, even if the process crashes or foreground work preempts us.
          state.auto = { lastAttemptAt: now.toISOString(), count: count + 1 };
          save();
        }
        let raw: string;
        try {
          onProgress?.({ stage: "analyzing", events: events.length, expired: expired.length });
          raw = await this.runPrompt(prompt, stop);
        } catch (e) {
          if (signal?.aborted) return error("cancelled");
          if (e instanceof Error && e.message === "review_output_too_large") return failWindow("invalid_response");
          if (timeout.aborted || e instanceof Error && e.name === "TimeoutError") return failWindow("timeout", true);
          if (e instanceof BackendRpcError && e.authenticationRequired || e instanceof Error && authenticationRequired(e.message))
            return failWindow("authentication_required", true);
          return failWindow("model_failed", true);
        }
        if (stop.aborted) return signal?.aborted ? error("cancelled") : failWindow("timeout", true);
        const parsed = parseResponse(raw, events, maxProposals);
        if (typeof parsed === "string") {
          // Preserve the legacy manual failure for non-JSON model output.
          if (!managed && parsed === "invalid_json" && !/[{\[`]/.test(raw))
            return { kind: "error", error: "model_failed", reason: parsed };
          return failWindow(parsed);
        }
        changes = parsed.filter(allowed);
      }
      for (const { topic, oldText } of expired) {
        if (changes.length >= maxProposals) break;
        const covered = [...changes, ...state.pending.filter(p => p.expectedVersion === targets.get(topic)?.version)]
          .some(p => (p.topic ?? "") === topic &&
          (p.operation.op === "batch" ? p.operation.operations : [p.operation]).some(op => op.op !== "add" && op.oldText.includes(oldText.trimEnd())));
        const removal: Candidate = { operation: { op: "remove", oldText }, topic: topic || undefined,
          rationale: "Expired · until", uncertainty: "", sourceAnchors: [] };
        if (!covered && allowed(removal)) changes.push(removal);
      }
      const preview = previewProposals(changes, targets);
      if (typeof preview === "string") return failWindow(preview);
      const proposals = preview.filter(allowed);
      if (!events.length && !proposals.length) return { kind: "ok", noNew: true, proposals: [] };
      // Do not hold the writer lock across model I/O. Revalidate the model's
      // entire input snapshot (even a no-op response can consume history).
      memoryLock = acquireLock(resolve(this.dir, "memory.lock"));
      for (const [topic, original] of targets) {
        const current = memoryRead(this.options, topic || undefined);
        if (current.kind !== "ok" || current.version !== original.version) return error("conflict");
      }
      state.lastReviewedTs = events.at(-1)?.ts ?? state.lastReviewedTs;
      if (events.length) delete state.failure;
      if (this.options.proposalTtlDays) {
        const created = this.now();
        const expiresAt = new Date(created.getTime() + this.options.proposalTtlDays * DAY).toISOString();
        for (const p of proposals) { p.createdAt = created.toISOString(); p.expiresAt = expiresAt; }
      }
      state.pending.push(...proposals);
      save();
      return { kind: "ok", consumed: events.length, proposals, budgetReached: history.hasMore };
    } catch (e) { return failed(e); }
    finally { memoryLock?.release(); lock?.release(); }
  }
}

export function autoReview(config: AutoConfig, service: Pick<ReviewService, "run">,
  deliver: (result: ReviewResult, signal: AbortSignal) => Promise<void>, busy: () => boolean, options: AutoReviewOptions = {}) {
  const { minEvents, minUserMessages, maxWaitDays, jitterRatio = 0 } = options;
  if ([minEvents, minUserMessages].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
      (maxWaitDays !== undefined && !(maxWaitDays > 0 && maxWaitDays <= 36500)) || !(jitterRatio >= 0 && jitterRatio <= 1))
    throw new RangeError("invalid_auto_review_options");
  const auto: Schedule = { minEvents, minUserMessages, maxWaitDays, reviewAutoIntervalMinutes: config.reviewAutoIntervalMinutes,
    reviewAutoMaxRunsPerDay: config.reviewAutoMaxRunsPerDay };
  let timer: NodeJS.Timeout | undefined, job: Promise<void> | undefined, active: AbortController | undefined;
  let stopped = false, day = "", count = 0;
  const tick = () => {
    if (stopped || job || busy()) return;
    // Preserve the in-process limit for existing run-only adapters. ReviewService
    // reserves against durable state under review.lock instead.
    const today = new Date().toISOString().slice(0, 10);
    if (day !== today) { day = today; count = 0; }
    if (count >= config.reviewAutoMaxRunsPerDay) return;
    active = new AbortController();
    const { signal } = active;
    job = service.run({ signal, auto }).then(async result => {
      if (signal.aborted || (result.kind === "ok" ? result.noNew : result.error === "busy")) return;
      if (!(service instanceof ReviewService) && (result.kind === "error" || result.consumed)) count++;
      if (result.kind === "error") log(result.error === "window_quarantined" ? "review_window_quarantined" : "review_run_failed");
      else if (result.proposals?.length) await deliver(result, signal);
    }).catch(() => log("review_run_failed")).finally(() => { active = undefined; job = undefined; });
  };
  return {
    start() {
      if (!stopped && !timer && config.reviewAutoEnabled && config.historyArchiveEnabled) {
        // Positive skew preserves the configured minimum interval and spreads restarts.
        const interval = config.reviewAutoIntervalMinutes * 60000;
        timer = setInterval(tick, interval + Math.floor(Math.random() * jitterRatio * interval)).unref();
      }
    },
    abortActive() { active?.abort(); },
    async stop() { stopped = true; clearInterval(timer); active?.abort(); await job; },
  };
}
