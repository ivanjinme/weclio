import { t, type Locale } from "../../i18n.js";
import type { ReviewProposal } from "./review.js";

const labels = { add: "reviewAdd", patch: "reviewPatch", remove: "reviewRemove", batch: "reviewBatch" } as const;

export function proposalLabel(p: ReviewProposal, locale: Locale) {
  const target = p.topic ? "memory/" + p.topic + ".md" : "MEMORY.md";
  const label = target + " · " + t(locale, labels[p.operation.op]);
  return { target, label, title: `${label} (#${p.proposalId})` };
}

export function formatProposalSummary(p: ReviewProposal) {
  return proposalLabel(p, "en").title + "\n" + p.rationale;
}

function lines(prefix: string, text: string) {
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").map(line => prefix + line).join("\n");
}

export function proposalParts(p: ReviewProposal, locale: Locale) {
  const { operation, rationale, uncertainty, sourceAnchors } = p;
  const ops = operation.op === "batch" ? operation.operations : [operation];
  const diff = ops.map((op, i) => [
    operation.op === "batch" && `${i + 1}. ${t(locale, labels[op.op])}`,
    "oldText" in op && lines("- ", op.oldText),
    "text" in op && lines("+ ", op.text),
  ].filter(Boolean).join("\n")).join("\n\n");
  const reason = [rationale, uncertainty.trim() && t(locale, "reviewUncertainty", { text: uncertainty })].filter(Boolean).join("\n");
  const count = sourceAnchors.length;
  const sources = t(locale, count === 0 ? "reviewExpiry" : count === 1 ? "reviewSource" : "reviewSources", { count });
  return { ...proposalLabel(p, locale), reason, diff, sources };
}

export function formatProposalDetails(p: ReviewProposal, locale: Locale = "en") {
  const { title, reason, diff, sources } = proposalParts(p, locale);
  const count = p.sourceAnchors.length;
  return [title, reason, diff, count ? t(locale, "reviewArchiveSources", { count }) : sources].filter(Boolean).join("\n\n");
}
