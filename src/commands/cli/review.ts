import { type CliContext } from "./context.js";
import { loadCliBrainConfig } from "./brain.js";

export async function runReviewCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const { parseReviewArgs, executeReviewArgs, formatReviewResult, REVIEW_USAGE } = await import("../../bridge/review/cli.js");
  if (help) { ctx.stdout(REVIEW_USAGE); return 0; }
  let parsed;
  try { parsed = parseReviewArgs(args); } catch { ctx.stderr(REVIEW_USAGE); return 1; }
  try {
    const { env, options } = loadCliBrainConfig(ctx, parsed.envFile);
    const { ReviewService } = await import("../../bridge/review/review.js");
    const service = new ReviewService(options, { env });
    const result = await executeReviewArgs(service, parsed);
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatReviewResult(result));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Review configuration/read/write failed (details omitted)."); return 1; }
}
