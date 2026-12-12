import { canonicalPath, expandPath } from "../../path-utils.js";
import { redactProfileOutput } from "../../profiles.js";
import { log, setLogStream } from "../../logger.js";
import { type CliContext } from "./context.js";
import { loadCliBrainConfig } from "./brain.js";

export async function runBrainContextCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  setLogStream("stderr");
  const usage = "Usage: wanda [-p <name>] brain-context [--cwd <path>] [--env-file <path>] [--json]";
  if (help) { ctx.stdout(usage); return 0; }
  let json = false, envFile: string | undefined, sessionCwd: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) { ctx.stderr(usage); return 1; }
    seen.add(arg);
    if (arg === "--json") { json = true; continue; }
    if (arg === "--cwd" || arg === "--env-file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) { ctx.stderr(usage); return 1; }
      if (arg === "--cwd") sessionCwd = expandPath(value, ctx.home);
      else envFile = value;
      continue;
    }
    ctx.stderr(usage); return 1;
  }
  try {
    const { config, options } = loadCliBrainConfig(ctx, envFile);
    const { seedSkillManager } = await import("../../bridge/skills/skills.js");
    if (config.autoSeedSkillManager) {
      try { seedSkillManager(options); } catch { log("skill_seed_failed"); }
    }
    const { buildSessionInstructions } = await import("../../bridge/session/instructions.js");
    const { buildBrainMcp } = await import("../../backend/brain-mcp.js");
    const built = buildSessionInstructions({
      ...options,
      sessionCwd: sessionCwd ?? ctx.cwd,
      channel: "acp",
    });
    const rawMcp = buildBrainMcp(config);
    const mcpServer = rawMcp
      ? {
          name: rawMcp.name,
          type: "stdio" as const,
          command: rawMcp.command,
          args: rawMcp.args,
          env: Object.fromEntries(rawMcp.env.map(({ name, value }) => [name, value])),
        }
      : null;
    const redactedInstructions = redactProfileOutput(built.text, ctx.secrets!);
    const payload = {
      profile: ctx.profile?.name ?? "default",
      defaultCwd: canonicalPath(config.defaultCwd),
      historyArchiveEnabled: config.historyArchiveEnabled,
      mcpEnabled: config.mcpEnabled,
      proxySource: config.proxySource,
      instructions: redactedInstructions,
      mcpServer,
    };
    if (json) ctx.jsonOutput!(JSON.stringify(payload));
    else ctx.stdout(redactedInstructions);
    return 0;
  } catch { ctx.stderr("Brain context configuration/read failed (details omitted)."); return 1; }
}
