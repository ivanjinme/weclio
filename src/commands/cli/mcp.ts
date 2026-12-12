import { setLogStream } from "../../logger.js";
import { type CliContext } from "./context.js";

export async function runMcpCommand(args: string[], ctx: CliContext): Promise<number> {
  setLogStream("stderr");
  if (args.length) { ctx.stderr("wanda mcp accepts no arguments; configure brain environment explicitly."); return 1; }
  const startMcp = ctx.startMcp ?? (await import("../../mcp/entry.js")).startMcp;
  try { await startMcp(ctx.env); return 0; }
  catch { ctx.stderr("wanda_mcp_failed"); return 1; }
}
