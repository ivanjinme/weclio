import type { CliContext } from "./context.js";
import { loadCliBrainConfig } from "./brain.js";
import { ReviewService } from "../../bridge/review/review.js";
import { formatProposalDetails, formatProposalSummary } from "../../bridge/review/format.js";
import { reviewPrompt } from "../../backend/review.js";

const usage = "wanda review [list|run|show <id>|approve <id>|reject <id>|reject-all] [--json] [--env-file <path>]";
export async function runReviewCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  if (help) { ctx.stdout(usage); return 0; }
  const rest: string[] = [];
  let json = false, file: string | undefined;
  const invalid = () => { ctx.stderr(usage); return 1; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" && !json) json = true;
    else if (arg === "--env-file" && !file) {
      file = args[++i]; if (!file || file.startsWith("--")) return invalid();
    } else if (arg.startsWith("--")) return invalid();
    else rest.push(arg);
  }
  const [action = "list", id = ""] = rest;
  if (["approve", "reject", "show"].includes(action) ? rest.length !== 2 || !/^[a-f0-9]{8}$/.test(id)
    : rest.length > 1 || !["list", "run", "reject-all"].includes(action)) return invalid();
  try {
    const { env, options } = loadCliBrainConfig(ctx, file);
    const review = new ReviewService(options, reviewPrompt(options, env));
    const result = action === "run" ? await review.run() : action === "show" ? review.show(id)
      : action === "approve" ? review.approve(id) : action === "reject" ? review.reject(id)
      : action === "reject-all" ? review.rejectAll() : review.list();
    ctx.stdout(json ? JSON.stringify(result) : result.kind === "error" ? "Review: " + result.error
      : result.proposal ? formatProposalDetails(result.proposal)
      : result.proposals ? result.proposals.map(formatProposalSummary).join("\n\n") || "No proposals."
      : action === "approve" ? "Approved." : "Rejected: " + result.rejected);
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Review configuration/read/write failed (details omitted)."); return 1; }
}
