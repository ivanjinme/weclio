import { isValidSkillSupportingPath, MAX_SKILL_PROPOSAL_FILES, type SkillScriptWarning } from "./supporting-files.js";
import { z } from "zod";
import { type SkillLedgerEntry, type LedgerFileChange } from "./ledger.js";
import { MAX_SKILL_FILE_BYTES, SKILL_NAME_PATTERN } from "./skills.js";

export const MAX_SKILL_PROPOSALS_BYTES = 512 * 1024;
export const MAX_SKILL_PROPOSALS = 200;
export const SKILL_PROPOSAL_TTL_MS = 7 * 86400000;

export type SkillProposalAction = "create" | "update" | "delete";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);

const fileInputSchema = z.object({
  path: z.string().refine(isValidSkillSupportingPath),
  action: z.enum(["create", "update", "delete"]),
  content: z.string().optional(),
  executable: z.boolean().optional(),
}).strict();
export type SkillProposalFileInput = z.infer<typeof fileInputSchema>;
const proposalFileSchema = fileInputSchema.extend({
  baseHash: z.union([hex, z.literal("missing")]),
  baseExecutable: z.boolean().optional(),
  previousPreview: z.string().optional(),
  diffSummary: z.string().optional(),
  warnings: z.array(z.enum(["pipe_to_shell", "destructive_rm", "privilege_escalation", "dynamic_eval", "network_access", "sensitive_path", "core_config_write"])).optional(),
}).strict();
export type SkillProposalFile = z.infer<typeof proposalFileSchema>;

const proposalSchema = z.object({
  proposalId: hex,
  name: z.string().regex(SKILL_NAME_PATTERN),
  action: z.enum(["create", "update", "delete"]),
  rationale: z.string().min(1).max(1000),
  content: z.string().optional(),
  diffSummary: z.string().max(MAX_SKILL_PROPOSALS_BYTES).optional(),
  previousPreview: z.string().max(MAX_SKILL_FILE_BYTES).optional(),
  files: z.array(proposalFileSchema).min(1).max(32).optional(),
  regressionWarnings: z.array(z.enum(["content_shrink", "non_ascii_shrink"])).max(2).optional(),
  baseSkillHash: z.union([hex, z.literal("missing")]),
  status: z.enum(["pending", "approved", "rejected", "expired"]),
  digest: hex,
  createdAt: timestamp,
  expiresAt: timestamp,
}).strict();

export type SkillProposal = z.infer<typeof proposalSchema>;

export const storeSchema = z.object({
  version: z.literal(1),
  proposals: z.array(proposalSchema).max(MAX_SKILL_PROPOSALS),
}).strict();
export type Store = z.infer<typeof storeSchema>;

export interface SkillProposalInput {
  name: string;
  action: SkillProposalAction;
  rationale: string;
  content?: string;
  files?: SkillProposalFileInput[];
}

export const inputSchema = z.object({
  name: z.string().regex(SKILL_NAME_PATTERN),
  action: z.enum(["create", "update", "delete"]),
  rationale: z.string().trim().min(1).max(1000),
  content: z.string().optional(),
  files: z.array(fileInputSchema).max(MAX_SKILL_PROPOSAL_FILES).optional(),
}).strict();

export interface SkillLedgerEntryView extends SkillLedgerEntry {
  fileWarnings?: Array<{ path: string; warnings: SkillScriptWarning[] }>;
  filePreviews?: Array<LedgerFileChange & { beforePreview?: string; afterPreview?: string; diffSummary?: string }>;
  diffSummary?: string;
  beforePreview?: string;
  afterPreview?: string;
  canRollback?: boolean;
}

export type SkillProposalResult =
  | { kind: "error"; error: string; message: string; readOnly?: boolean }
  | {
      kind: "ok";
      proposal?: SkillProposal;
      proposals?: SkillProposal[];
      entry?: SkillLedgerEntryView;
      entries?: SkillLedgerEntryView[];
      readOnly?: boolean;
      deduplicated?: boolean;
    };
