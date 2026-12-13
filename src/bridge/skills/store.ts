import { fenceScanner } from "../../core/fences.js";
import { randomBytes } from "node:crypto";
import { chmodSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { acquireLock, LockError, PrivateJsonStore, writeFileAtomic } from "../../core/safe-fs.js";
import { canonicalPath, within } from "../../core/paths.js";
import { hash } from "../../core/canonical-hash.js";
import { enumerateSkillSupportingFiles, isValidSkillSupportingPath, MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES,
  MAX_SKILL_PROPOSAL_FILES, MAX_SKILL_PROPOSAL_TOTAL_BYTES, MAX_SKILL_SUPPORTING_FILES, parseSkillFrontmatter, readSupportingFile, resolveSafeSkillPath,
  SKILL_FILENAME as main, SKILL_NAME_PATTERN, supportingPathsUnique, supportingTextSafe,
  type SkillOptions } from "./skills.js";

export const SKILL_PROPOSALS_FILENAME = "skill-proposals.json", SKILL_HISTORY_FILENAME = "skill-history.json";
export const SKILL_LOCK_FILENAME = "skills.lock", SKILL_PROPOSAL_TTL_MS = 7 * 86400000;
export const MAX_SKILL_PROPOSALS = 50;
const limit = 32 * 1024 * 1024;
const short = z.string().regex(/^[a-f0-9]{8}$/), id = () => randomBytes(4).toString("hex");
const action = z.enum(["create", "update", "delete"]), name = z.string().regex(SKILL_NAME_PATTERN);
const path = z.string().refine(isValidSkillSupportingPath);
const file = z.strictObject({ path, action, content: z.string().optional(), executable: z.boolean().optional() });
const input = z.strictObject({ name, action, rationale: z.string().trim().min(1).max(1000),
  content: z.string().optional(), files: z.array(file).min(1).max(MAX_SKILL_PROPOSAL_FILES).optional() });
export type SkillProposalInput = z.infer<typeof input>;
export type SkillProposalAction = SkillProposalInput["action"];
const value = z.strictObject({ content: z.string().max(MAX_SKILL_FILE_BYTES), executable: z.boolean().optional() }).nullable();
const snapshot = z.strictObject({ files: z.record(z.union([z.literal(main), path]), value) });
type Snapshot = z.infer<typeof snapshot>;
const common = { name, rationale: z.string().max(1000), before: snapshot, after: snapshot };
const proposal = z.strictObject({ ...common, proposalId: short, action, baseHash: z.string(),
  createdAt: z.iso.datetime(), expiresAt: z.iso.datetime() });
const entry = z.strictObject({ ...common, entryId: short, kind: z.union([action, z.literal("rollback")]), recordedAt: z.iso.datetime() });
export type SkillProposal = z.infer<typeof proposal>;
export type SkillHistoryEntry = z.infer<typeof entry>;
const queue = z.strictObject({ version: z.literal(2), proposals: z.array(proposal).max(MAX_SKILL_PROPOSALS) });
const history = z.strictObject({ version: z.literal(1), entries: z.array(entry).max(50) });
export type SkillProposalResult = { kind: "error"; error: string; message: string } |
  { kind: "ok"; proposals?: SkillProposal[]; proposal?: SkillProposal; entries?: SkillHistoryEntry[];
    entry?: SkillHistoryEntry; decision?: "approved" | "rejected"; deduplicated?: boolean };

class Failure extends Error {}
function fail(code: string): never { throw new Failure(code); }
function attempt(fn: () => SkillProposalResult): SkillProposalResult {
  try { return fn(); }
  catch (e) {
    const error = e instanceof Failure ? e.message : e instanceof LockError && e.reason === "occupied" ? "busy" : "state_invalid";
    return { kind: "error", error, message: error === "applied_queue_unsaved" ?
      "Files and history saved; pending list not updated. Inspect history before retrying." : "Skill operation failed: " + error };
  }
}
export const normalizeSkillText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
export function scanSkillRegressionWarnings(before: string, after: string): ("content_shrink" | "non_ascii_shrink")[] {
  const body = (text: string) => Array.from(normalizeSkillText(text).replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "").trim());
  const oldBody = body(before), newBody = body(after), warnings: ("content_shrink" | "non_ascii_shrink")[] = [];
  if (oldBody.length < 120) return warnings;
  if (newBody.length < oldBody.length * 0.75) warnings.push("content_shrink");
  const nonAscii = (chars: string[]) => chars.filter(ch => ch.codePointAt(0)! > 127).length;
  const oldNonAscii = nonAscii(oldBody);
  if (oldNonAscii >= 20 && nonAscii(newBody) < oldNonAscii * 0.75) warnings.push("non_ascii_shrink");
  return warnings;
}

function fingerprint(s: Snapshot) {
  return hash(JSON.stringify(Object.keys(s.files).sort().map(k => [k, s.files[k]?.content ?? null, !!s.files[k]?.executable])));
}
function safe(s: Snapshot) {
  const paths = Object.keys(s.files).filter(k => k !== main);
  if (!Object.hasOwn(s.files, main) || !supportingPathsUnique(paths)) fail("invalid_input");
  for (const [key, v] of Object.entries(s.files)) if (v) {
    if (!supportingTextSafe(v.content) || key.startsWith("references/") && v.executable) fail("unsafe_proposal");
  }
}

// Snapshots for updates contain only touched paths. Overlay them on the current
// tree again at approval/rollback, including any files added since the preview.
function checkTree(o: SkillOptions, skill: string, from: Snapshot, to: Snapshot) {
  const sizes = new Map<string, number>();
  if (from.files[main] && to.files[main]) {
    try {
      for (const f of enumerateSkillSupportingFiles(o, skill, false, undefined, true)) sizes.set(f.path, f.stat.size);
    } catch { fail("skill_unavailable"); }
  }
  const measure = (s: Snapshot) => {
    for (const [path, value] of Object.entries(s.files)) {
      if (value) sizes.set(path, Buffer.byteLength(value.content)); else sizes.delete(path);
    }
    const paths = [...sizes.keys()].filter(k => k !== main);
    if (!supportingPathsUnique(paths)) fail("invalid_input");
    return [Math.max(0, paths.length - MAX_SKILL_SUPPORTING_FILES),
      Math.max(0, [...sizes.values()].reduce((a, b) => a + b, 0) - MAX_SKILL_PROPOSAL_TOTAL_BYTES)];
  };
  const before = measure(from), after = measure(to);
  if (after.some(Boolean) && (after.some((n, i) => n > before[i]!) || !after.some((n, i) => n < before[i]!)))
    fail("invalid_input");
}

function capture(o: SkillOptions, skill: string, paths: string[], whole: boolean): Snapshot {
  const files: Snapshot["files"] = {};
  try {
    const resources = whole ? enumerateSkillSupportingFiles(o, skill, true, undefined, true) : [];
    for (const key of new Set([main, ...paths, ...resources.map(r => r.path)])) {
      const f = readSupportingFile(o, skill, key);
      files[key] = f ? { content: f.text, executable: f.executable } : null;
    }
  } catch { fail("skill_unavailable"); }
  safe({ files });
  return { files };
}
function prepare(o: SkillOptions, raw: unknown, now: number): SkillProposal {
  const parsed = input.safeParse(raw);
  if (!parsed.success) fail("invalid_input");
  const { name, action, content, rationale, files = [] } = parsed.data;
  if (!supportingTextSafe(rationale)) fail("unsafe_proposal");
  const paths = files.map(f => f.path);
  if (!supportingPathsUnique(paths) || action === "delete" && (content !== undefined || parsed.data.files) ||
    action === "create" && !content) fail("invalid_input");
  const before = capture(o, name, paths, action !== "update"), after = structuredClone(before);
  if (action === "create" ? Object.values(before.files).some(Boolean) : !before.files[main])
    fail(action === "create" ? "already_exists" : "missing");
  if (action === "delete") for (const key of Object.keys(after.files)) after.files[key] = null;
  if (content !== undefined) {
    const normalized = normalizeSkillText(content), fm = parseSkillFrontmatter(normalized);
    if (Buffer.byteLength(normalized) > MAX_SKILL_BYTES || !fm.valid || fm.name !== name) fail("invalid_input");
    after.files[main] = { content: normalized, executable: false };
  }
  for (const f of files) {
    const prev = before.files[f.path];
    if (f.action === "create" ? prev : !prev) fail("conflict");
    if (f.action === "delete") {
      if (f.content !== undefined || f.executable !== undefined) fail("invalid_input");
      after.files[f.path] = null;
    } else {
      if (f.content === undefined || Buffer.byteLength(f.content) > MAX_SKILL_BYTES ||
          f.executable && !f.path.startsWith("scripts/")) fail("invalid_input");
      after.files[f.path] = { content: f.content, executable: f.executable === true };
    }
  }
  safe(after); checkTree(o, name, before, after);
  const baseHash = fingerprint(before);
  if (baseHash === fingerprint(after)) fail("no_change");
  return { name, action, rationale, proposalId: id(), before, after, baseHash,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + SKILL_PROPOSAL_TTL_MS).toISOString() };
}

// Legacy proposals are imported only if their original file baselines still match. Never rebase an old approval.
function upgrade(o: SkillOptions, raw: unknown, now: number) {
  const old = z.object({ version: z.literal(1), proposals: z.array(z.object({
    name, action, proposalId: z.string(), status: z.string(), createdAt: z.string(), expiresAt: z.string(),
    rationale: z.string(), content: z.string().optional(), baseSkillHash: z.string(),
    files: z.array(file.extend({ baseHash: z.string(), baseExecutable: z.boolean().optional() }).strip()).optional(),
  })) }).parse(raw);
  const proposals: SkillProposal[] = [];
  for (const p of old.proposals) {
    if (p.status !== "pending" || Date.parse(p.expiresAt) <= now) continue;
    try {
      const files = p.action === "delete" ? undefined : p.files?.map(({ baseHash, baseExecutable, ...f }) => f);
      const next = prepare(o, { name: p.name, action: p.action, rationale: p.rationale, content: p.content, files }, Date.parse(p.createdAt));
      const matches = (key: string, h: string) => (next.before.files[key] ? hash(next.before.files[key]!.content) : "missing") === h;
      if (!matches(main, p.baseSkillHash) || p.files?.some(f => !matches(f.path, f.baseHash) ||
          !!f.baseExecutable !== !!next.before.files[f.path]?.executable)) continue;
      if (p.action === "delete" && Object.keys(next.before.files).length !== 1 + (p.files?.length ?? 0)) continue;
      proposals.push({ ...next, proposalId: p.proposalId.slice(0, 8) });
    } catch (e) { if (!(e instanceof Failure)) throw e; }
  }
  return queue.parse({ version: 2, proposals: proposals.slice(-50) });
}
function oldHistory(dir: string) {
  const change = z.object({ beforeHash: z.string(), afterHash: z.string(), beforeExecutable: z.boolean().optional(), afterExecutable: z.boolean().optional() });
  const legacy = z.object({ version: z.literal(1), blobs: z.record(z.string(), z.string()), entries: z.array(change.extend({
    entryId: z.string(), name, kind: entry.shape.kind, recordedAt: z.string(), rationale: z.string(), files: z.array(change.extend({ path })).optional(),
  })) });
  const old = new PrivateJsonStore(resolve(dir, "skill-ledger.json"), legacy, limit).read();
  if (!old) return { version: 1 as const, entries: [] };
  const get = (key: string, executable = false) => {
    if (key === "missing") return null;
    const content = old.blobs[key];
    if (content === undefined || hash(content) !== key) fail("state_invalid");
    return { content, executable };
  };
  return history.parse({ version: 1, entries: old.entries.slice(-50).map(e => {
    const before: Snapshot = { files: { [main]: get(e.beforeHash) } }, after: Snapshot = { files: { [main]: get(e.afterHash) } };
    for (const f of e.files ?? []) {
      before.files[f.path] = get(f.beforeHash, f.beforeExecutable);
      after.files[f.path] = get(f.afterHash, f.afterExecutable);
    }
    return { name: e.name, rationale: e.rationale, kind: e.kind, entryId: e.entryId.slice(0, 8), recordedAt: e.recordedAt, before, after };
  }) });
}

function publish(o: SkillOptions, name: string, from: Snapshot, to: Snapshot, save: () => void) {
  safe(from); safe(to);
  const paths = Object.keys(from.files), whole = !from.files[main] || !to.files[main];
  if (paths.length !== Object.keys(to.files).length || paths.some(k => !Object.hasOwn(to.files, k))) fail("state_invalid");
  if (fingerprint(capture(o, name, paths, whole)) !== fingerprint(from)) fail("conflict");
  checkTree(o, name, from, to);
  const done: string[] = [];
  const set = (k: string, source: Snapshot, target: Snapshot) => {
    const path = resolveSafeSkillPath(o, name, k), f = readSupportingFile(o, name, k);
    const prev = source.files[k], next = target.files[k];
    if ((prev?.content !== f?.text) || !!prev?.executable !== !!f?.executable) fail("conflict");
    if (next) writeFileAtomic(path, next.content, { expectedStat: f?.stat ?? null, maxBytes: MAX_SKILL_FILE_BYTES,
      beforePublish: tmp => { if (next.executable) chmodSync(tmp, 0o700); } });
    else if (f) unlinkSync(path);
  };
  try {
    for (const key of paths) {
      if (JSON.stringify(from.files[key]) === JSON.stringify(to.files[key])) continue;
      set(key, from, to); done.push(key);
    }
    save();
  } catch (e) {
    // Only undo our own writes, never replace a later manual edit.
    for (const key of done.reverse()) set(key, to, from);
    throw e;
  }
  if (!done.some(key => !to.files[key])) return;
  const dir = dirname(resolveSafeSkillPath(o, name));
  for (const key of done) if (!to.files[key]) {
    for (let p = dirname(resolve(dir, key)); within(p, dir); p = dirname(p)) {
      try { rmdirSync(p); } catch { break; }
    }
  }
}

export class SkillProposalService {
  private dir: string;
  constructor(readonly options: SkillOptions, private deps: { now?: () => Date } = {}) {
    this.dir = resolve(dirname(options.stateFile));
  }
  private now() { return (this.deps.now?.() ?? new Date()).getTime(); }
  private check() {
    const original = canonicalPath(this.options.stateFile);
    if (within(canonicalPath(this.dir), canonicalPath(this.options.defaultCwd)) ||
      [SKILL_LOCK_FILENAME, SKILL_PROPOSALS_FILENAME, SKILL_HISTORY_FILENAME, "skill-ledger.json"]
        .some(f => canonicalPath(resolve(this.dir, f)) === original)) fail("state_invalid");
  }
  private locked(fn: () => SkillProposalResult) {
    return attempt(() => {
      this.check();
      const lock = acquireLock(resolve(this.dir, SKILL_LOCK_FILENAME));
      try { return fn(); } finally { lock.release(); }
    });
  }
  private pending() {
    this.check();
    const now = this.now();
    const store = new PrivateJsonStore(resolve(this.dir, SKILL_PROPOSALS_FILENAME), {
      parse: (v: unknown) => (v as { version?: number })?.version === 1 ? upgrade(this.options, v, now) : queue.parse(v)
    }, limit);
    const proposals = (store.read()?.proposals ?? []).filter(p => Date.parse(p.expiresAt) > now);
    if (new Set(proposals.map(p => p.proposalId)).size !== proposals.length) fail("state_invalid");
    return { proposals, save: () => store.write({ version: 2, proposals }) };
  }
  private ledger() {
    this.check();
    const store = new PrivateJsonStore(resolve(this.dir, SKILL_HISTORY_FILENAME), history, limit);
    const { entries } = store.read() ?? oldHistory(this.dir);
    if (new Set(entries.map(e => e.entryId)).size !== entries.length) fail("state_invalid");
    return { entries, save: (e: SkillHistoryEntry) => {
      while (entries.some(prev => prev.entryId === e.entryId)) e.entryId = id();
      store.write({ version: 1, entries: [...entries, e].slice(-50) });
    } };
  }
  list() { return attempt(() => ({ kind: "ok", proposals: this.pending().proposals.reverse() })); }
  show(id: string) {
    return attempt(() => ({ kind: "ok", proposal: this.pending().proposals.find(p => p.proposalId === id) ?? fail("missing") }));
  }
  propose(raw: unknown) {
    return this.locked(() => {
      const p = prepare(this.options, raw, this.now()), { proposals, save } = this.pending();
      const existing = proposals.find(q => q.name === p.name && q.baseHash === p.baseHash && fingerprint(q.after) === fingerprint(p.after));
      if (existing) return { kind: "ok", proposal: existing, deduplicated: true };
      if (proposals.length >= MAX_SKILL_PROPOSALS) fail("state_budget");
      while (proposals.some(q => q.proposalId === p.proposalId)) p.proposalId = id();
      proposals.push(p); save();
      return { kind: "ok", proposal: p };
    });
  }
  approve(id: string) { return this.decide(id, true); }
  reject(id: string) { return this.decide(id, false); }
  private decide(key: string, apply: boolean) {
    return this.locked(() => {
      const { proposals, save } = this.pending(), i = proposals.findIndex(p => p.proposalId === key);
      const p = proposals[i] ?? fail("missing");
      if (apply) {
        if (fingerprint(p.before) !== p.baseHash || !supportingTextSafe(p.rationale)) fail("state_invalid");
        const ledger = this.ledger();
        publish(this.options, p.name, p.before, p.after, () => ledger.save({ entryId: id(), name: p.name, kind: p.action,
          rationale: p.rationale, before: p.before, after: p.after, recordedAt: new Date(this.now()).toISOString() }));
      }
      proposals.splice(i, 1);
      try { save(); }
      catch { fail(apply ? "applied_queue_unsaved" : "state_invalid"); }
      return { kind: "ok", proposal: p, decision: apply ? "approved" : "rejected" };
    });
  }
  history(skill?: string, count = 50) {
    return attempt(() => {
      if (skill && !SKILL_NAME_PATTERN.test(skill)) fail("invalid_name");
      return { kind: "ok", entries: this.ledger().entries.reverse().filter(e => !skill || e.name === skill).slice(0, count) };
    });
  }
  showHistory(key: string) {
    return attempt(() => ({ kind: "ok", entry: this.ledger().entries.find(e => e.entryId === key) ?? fail("missing") }));
  }
  rollback(key: string) {
    return this.locked(() => {
      const ledger = this.ledger(), old = ledger.entries.find(e => e.entryId === key) ?? fail("missing");
      const entry: SkillHistoryEntry = { ...old, entryId: id(), kind: "rollback", recordedAt: new Date(this.now()).toISOString(),
        before: old.after, after: old.before, rationale: "Rollback " + key };
      publish(this.options, entry.name, entry.before, entry.after, () => ledger.save(entry));
      return { kind: "ok", entry };
    });
  }
}

export const MAX_SKILL_PROPOSALS_PER_TURN = 5;

/** Extract and strip `[[skill-proposal: <8-hex-id>]]` lines outside fenced code blocks. */
export function extractSkillProposalDirectives(text: string): { text: string; proposalIds: string[]; truncated: number } {
  const proposalIds: string[] = [];
  const seen = new Set<string>();
  const lines: Array<{ raw: string; blank: boolean; removed?: boolean }> = [];
  const fenced = fenceScanner();
  let truncated = 0, removed = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, "");
    if (fenced(line)) { lines.push({ raw, blank: false }); continue; }
    const match = /^\[\[skill-proposal:\s*([a-f0-9]{8})\s*\]\]$/i.exec(line.trim());
    if (match) {
      const id = match[1]!.toLowerCase();
      if (!seen.has(id)) {
        seen.add(id);
        if (proposalIds.length < MAX_SKILL_PROPOSALS_PER_TURN) proposalIds.push(id);
        else truncated++;
      }
      lines.push({ raw: "", blank: true, removed: true }); removed = true;
    } else lines.push({ raw, blank: !line.trim() });
  }
  if (!removed) return { text, proposalIds, truncated };
  let clean = "";
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.blank) { clean += lines[i++]!.raw; continue; }
    let end = i;
    while (end < lines.length && lines[end]!.blank) end++;
    const run = lines.slice(i, end);
    clean += run.some(l => l.removed)
      ? (i > 0 && end < lines.length ? run.find(l => !l.removed)?.raw ?? "" : "")
      : run.map(l => l.raw).join("");
    i = end;
  }
  return { text: clean, proposalIds, truncated };
}
