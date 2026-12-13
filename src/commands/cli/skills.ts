import { type CliContext } from "./context.js";
import { loadCliBrainConfig } from "./brain.js";

export async function runSkillsCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const { parseSkillsArgs, executeSkillsArgs, formatSkillsCliResult, SKILLS_USAGE } = await import("../../bridge/skills/cli.js");
  if (help) { ctx.stdout(SKILLS_USAGE); return 0; }
  let parsed;
  try { parsed = parseSkillsArgs(args); } catch { ctx.stderr(SKILLS_USAGE); return 1; }
  try {
    const { env, options } = loadCliBrainConfig(ctx, parsed.envFile);
    if (parsed.action === "audit") {
      const { auditBotSkills, formatSkillAuditReport } = await import("../../bridge/skills/audit.js");
      const report = auditBotSkills(options, parsed);
      ctx.stdout(parsed.json ? JSON.stringify(report) : formatSkillAuditReport(report, env.BOT_LOCALE === "zh" ? "zh" : "en", parsed));
      return 0;
    }
    const { SkillProposalService } = await import("../../bridge/skills/store.js");
    const service = new SkillProposalService(options);
    const result = executeSkillsArgs(service, parsed);
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatSkillsCliResult(result, env.BOT_LOCALE === "zh" ? "zh" : "en"));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Skills configuration/read/write failed (details omitted)."); return 1; }
}
