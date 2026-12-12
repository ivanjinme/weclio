import {
  supportingPathsUnique, supportingTextSafe, scanSkillScriptWarnings, MAX_SKILL_PROPOSAL_FILES,
  MAX_SKILL_PROPOSAL_TOTAL_BYTES,
} from "./supporting-files.js";
import { scanMemory } from "../memory/memory.js";
import { canonicalReview, hash } from "../../core/canonical-hash.js";
import { hasUnsafeDisplayControl } from "../../core/display-safety.js";
import { buildSkillDiff } from "./proposal-format.js";
import { MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES, parseSkillFrontmatter } from "./skills.js";
import {
  storeSchema, SKILL_PROPOSAL_TTL_MS, type Store, type SkillProposal, type SkillProposalAction,
  type SkillProposalFile,
} from "./proposal-schema.js";

export class SkillProposalError extends Error {
  constructor(readonly code: string) { super(code); }
}
export function fail(code = "state_invalid"): never { throw new SkillProposalError(code); }

export const normalizeSkillText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

export function skillProposalHasUnsafeControl(p: Pick<SkillProposal, "rationale" | "content" | "diffSummary" | "previousPreview" | "files">): boolean {
  return (p.files ?? []).some(f => [f.path, f.content, f.diffSummary, f.previousPreview].some(s => s !== undefined && hasUnsafeDisplayControl(s))) || hasUnsafeDisplayControl(p.rationale) ||
    (p.content !== undefined && hasUnsafeDisplayControl(p.content)) ||
    (p.diffSummary !== undefined && hasUnsafeDisplayControl(p.diffSummary)) ||
    (p.previousPreview !== undefined && hasUnsafeDisplayControl(normalizeSkillText(p.previousPreview)));
}

export function skillProposalDigest(p: Omit<SkillProposal, "digest"> | SkillProposal): string {
  const { status: _status, digest: _digest, ...material } = p as SkillProposal;
  return hash(canonicalReview(material));
}

export function makeProposalId(material: { name: string; action: SkillProposalAction; baseSkillHash: string; content?: string; rationale: string; files?: SkillProposalFile[] }): string {
  return hash(canonicalReview(material));
}

/** Compare body code points, excluding frontmatter; warnings never block approval. */
export function scanSkillRegressionWarnings(before: string, after: string): NonNullable<SkillProposal["regressionWarnings"]> {
  const body = (text: string) => Array.from(normalizeSkillText(text).replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "").trim());
  const oldBody = body(before), newBody = body(after), warnings: NonNullable<SkillProposal["regressionWarnings"]> = [];
  if (oldBody.length < 120) return warnings;
  if (newBody.length < oldBody.length * 0.75) warnings.push("content_shrink");
  const nonAscii = (chars: string[]) => chars.filter(ch => ch.codePointAt(0)! > 127).length;
  const oldNonAscii = nonAscii(oldBody);
  if (oldNonAscii >= 20 && nonAscii(newBody) < oldNonAscii * 0.75) warnings.push("non_ascii_shrink");
  return warnings;
}

export function validateSkillContent(name: string, content: string, options: { allowRawLineEndings?: boolean } = {}): void {
  if (!content.trim() || !content.isWellFormed() || content.includes("\0")) fail("invalid_input");
  if (Buffer.byteLength(content, "utf8") > MAX_SKILL_BYTES) fail("invalid_input");
  const checkText = options.allowRawLineEndings ? normalizeSkillText(content) : content;
  if (hasUnsafeDisplayControl(checkText)) fail("unsafe_proposal");
  const fm = parseSkillFrontmatter(checkText);
  if (!fm.valid || fm.name !== name) fail("invalid_input");
  if (scanMemory(checkText).length) fail("unsafe_proposal");
}

export function validateSupportingContent(content: string, limit = MAX_SKILL_BYTES): void {
  if (!content.isWellFormed() || content.includes("\0") || Buffer.byteLength(content) > limit) fail("invalid_input");
  if (!supportingTextSafe(content)) fail("unsafe_proposal");
}

function validateProposalFiles(p: Pick<SkillProposal, "action" | "content" | "files" | "previousPreview">): void {
  if (!p.files) return;
  if (p.files.length > (p.action === "delete" ? 32 : MAX_SKILL_PROPOSAL_FILES) || !supportingPathsUnique(p.files.map(f => f.path))) fail();
  let bytes = Buffer.byteLength(p.content ?? (p.action === "delete" ? p.previousPreview ?? "" : ""));
  for (const [i, f] of p.files.entries()) {
    if (i && p.files[i - 1]!.path >= f.path) fail();
    if ((p.action === "create" && f.action !== "create") || (p.action === "delete" && f.action !== "delete")) fail();
    if (f.executable !== undefined && f.executable !== true) fail();
    if (f.executable && (f.action === "delete" || !f.path.startsWith("scripts/"))) fail();
    if (f.action === "create") {
      if (f.baseHash !== "missing" || f.baseExecutable !== undefined || f.previousPreview !== undefined || f.diffSummary !== undefined) fail();
    } else {
      if (f.baseHash === "missing" || typeof f.baseExecutable !== "boolean" || f.previousPreview === undefined || hash(f.previousPreview) !== f.baseHash) fail();
      validateSupportingContent(f.previousPreview, MAX_SKILL_FILE_BYTES);
      if (f.path.startsWith("references/") && f.baseExecutable) fail();
    }
    if (f.action === "delete") {
      if (f.content !== undefined || f.diffSummary !== undefined || f.warnings !== undefined) fail();
    } else {
      if (f.content === undefined) fail();
      validateSupportingContent(f.content);
      const warnings = f.path.startsWith("scripts/") ? scanSkillScriptWarnings(f.content) : [];
      const legacyWarnings = warnings.filter(w => w !== "sensitive_path" && w !== "core_config_write");
      if (![warnings, legacyWarnings].some(list => JSON.stringify(f.warnings ?? []) === JSON.stringify(list))) fail();
      if (f.action === "update" && (f.diffSummary !== buildSkillDiff(f.previousPreview!, f.content, f.path) ||
        (f.baseHash === hash(f.content) && f.baseExecutable === (f.executable === true)))) fail();
    }
    bytes += Buffer.byteLength(f.content ?? f.previousPreview ?? "");
  }
  if (bytes > MAX_SKILL_PROPOSAL_TOTAL_BYTES) fail("invalid_input");
}
export function checkedStore(raw: unknown): Store {
  const store = storeSchema.parse(raw === undefined ? { version: 1, proposals: [] } : raw);
  const ids = new Set<string>();
  for (const p of store.proposals) {
    if (ids.has(p.proposalId) || p.digest !== skillProposalDigest(p) ||
      Date.parse(p.expiresAt) - Date.parse(p.createdAt) !== SKILL_PROPOSAL_TTL_MS ||
      (p.action === "create" && (p.baseSkillHash !== "missing" || p.content === undefined)) ||
      (p.action === "update" && (p.baseSkillHash === "missing" || (p.content === undefined && !p.files?.length))) ||
      (p.action === "delete" && (p.baseSkillHash === "missing" || p.content !== undefined))) fail();
    const { name, action, baseSkillHash, content, rationale } = p;
    if (p.proposalId !== makeProposalId({ name, action, baseSkillHash, ...(content !== undefined ? { content } : {}), rationale, ...(p.files ? { files: p.files } : {}) }) ||
      !rationale.isWellFormed() || skillProposalHasUnsafeControl(p) || scanMemory(rationale).length ||
      (p.diffSummary !== undefined && (!p.diffSummary.isWellFormed() || scanMemory(p.diffSummary).length)) ||
      (p.previousPreview !== undefined && (!p.previousPreview.isWellFormed() || scanMemory(p.previousPreview).length)) ||
      (action === "create" && (p.diffSummary !== undefined || p.previousPreview !== undefined)) ||
      (action === "update" && ((content !== undefined ? !p.diffSummary : p.diffSummary !== undefined) || p.previousPreview !== undefined)) ||
      (action === "delete" && (p.previousPreview === undefined || p.diffSummary !== undefined || hash(p.previousPreview) !== baseSkillHash))) fail();
    if (content !== undefined) { try { validateSkillContent(name, content); } catch { fail(); } }
    try { validateProposalFiles(p); } catch { fail(); }
    ids.add(p.proposalId);
  }
  return store;
}

export const effective = (p: SkillProposal, now: number): SkillProposal =>
  p.status === "pending" && Date.parse(p.expiresAt) <= now ? { ...p, status: "expired" } : p;
