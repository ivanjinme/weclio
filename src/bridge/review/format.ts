import type { Locale } from "../../i18n.js";
import type { ReviewProposal } from "./review.js";

export function formatProposalSummary(p: ReviewProposal) {
  return `${p.proposalId} · ${p.topic ? "memory/" + p.topic + ".md" : "MEMORY.md"} · ${p.operation.op}\n${p.rationale}`;
}
export function formatProposalDetails(p: ReviewProposal, locale: Locale = "en") {
  const ops = p.operation.op === "batch" ? p.operation.operations : [p.operation];
  return [formatProposalSummary(p), p.uncertainty && (locale === "zh" ? "不确定性：" : "Uncertainty: ") + p.uncertainty,
    ...ops.map(op => [op.op, "oldText" in op && "- " + JSON.stringify(op.oldText),
      "text" in op && "+ " + JSON.stringify(op.text)].filter(Boolean).join("\n")),
    p.sourceAnchors.length && (locale === "zh" ? "来源：" : "Sources: ") + p.sourceAnchors.join(", ")].filter(Boolean).join("\n\n");
}
