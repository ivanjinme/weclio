import { parseArgs } from "node:util";
import { BPA_PLUGIN_ID, BRAIN_PLUGIN_ID, runPaseoCommand, type ParsedPaseoArgs, type PaseoCommandResult } from "../paseo-sync.js";
import { ProfileError } from "../../profiles.js";
import { resolveWandaHome } from "../../env-file.js";
import { type CliContext, profileDeps } from "./context.js";

export const PASEO_USAGE = `Usage:
  wanda [-p <name>] paseo status [--all] [--json] [--paseo-home <dir>]
  wanda [-p <name>] paseo sync [--all] [--dry-run] [--mode auto|plugin|acp] [--provider-id <id>] [--label <text>] [--install-plugin] [--reload] [--json] [--paseo-home <dir>]
  wanda [-p <name>] paseo unlink [--all] [--dry-run] [--provider-id <id>] [--reload] [--json] [--paseo-home <dir>]

Options:
  --all               Operate on all discovered Wanda bots (default + ~/.wanda/bots/*)
  --dry-run           Show planned changes without modifying Paseo or Wanda config files
  --mode <mode>       For agy bots: auto (default: use better-paseo-antigravity when enabled, else generic ACP), plugin, or acp
  --provider-id <id>  Override target Paseo provider ID (single-bot only)
  --label <text>      Override Paseo display label (single-bot only)
  --install-plugin    Install bundled paseo-wanda-brain plugin when Pi, Claude or Codex bots need it (requires pluginsEnabled: true in Paseo)
  --reload            Reload affected Paseo plugin(s) and Paseo config after writing
  --paseo-home <dir>  Override Paseo home directory (default: PASEO_HOME or ~/.paseo)
  --json              Output machine-readable JSON`;


export function parsePaseoArgs([action, ...args]: string[]): ParsedPaseoArgs {
  if (action !== "sync" && action !== "unlink" && action !== "status") throw new Error("usage");
  const flag = { type: "boolean" } as const, str = { type: "string" } as const;
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    all: flag, json: flag, "paseo-home": str, "dry-run": flag, reload: flag, "provider-id": str, mode: str, label: str, "install-plugin": flag,
  } });
  const mode = v.mode ?? "auto";
  if (tokens.length !== Object.keys(v).length || Object.values(v).includes("") ||
      action === "status" && (v["dry-run"] || v.reload || v["provider-id"]) ||
      action !== "sync" && (v.mode || v.label || v["install-plugin"]) ||
      v.all && (v.label || v["provider-id"]) || !["auto","acp","plugin"].includes(mode)) throw new Error("usage");
  return { action, mode: mode as ParsedPaseoArgs["mode"], all: !!v.all, json: !!v.json, dryRun: !!v["dry-run"],
    reload: !!v.reload, installPlugin: !!v["install-plugin"], label: v.label, providerId: v["provider-id"], paseoHome: v["paseo-home"] };
}
export function formatPaseoResult(result: PaseoCommandResult): string {
  const lines: string[] = [];
  if (result.kind === "error") {
    lines.push(`[FAIL] ${result.error ?? "Paseo operation failed."}`);
  } else if (result.action === "status") {
    lines.push(`Paseo Home: ${result.paseoHome}`);
    lines.push(
      `Plugins: enabled=${result.pluginsEnabled ? "yes" : "no"} · ${BPA_PLUGIN_ID}=${result.bpaPluginEnabled ? "on" : "off"} · ${BRAIN_PLUGIN_ID}=${result.brainPluginEnabled ? "on" : "off"}`,
    );
    if (!result.bots?.length) lines.push("No Wanda bots discovered.");
    else {
      for (const bot of result.bots) {
        const target = bot.configuredProviderId ?? bot.expectedProviderId;
        lines.push(`- ${bot.profile} (${bot.backend}) -> ${target} [${bot.status}]${bot.note ? ` — ${bot.note}` : ""}`);
      }
    }
  } else {
    lines.push(`Paseo ${result.action}${result.dryRun ? " (dry-run)" : ""}: ${result.configPath}`);
    for (const change of result.changes ?? []) {
      const extra = change.reason ? ` (${change.reason})` : (change.label ? ` — ${change.label}` : "");
      lines.push(`- [${change.action}] ${change.profile} (${change.backend}/${change.mode}) -> ${change.providerId}${extra}`);
    }
  }
  for (const warning of result.warnings) lines.push(warning);
  if (result.nextSteps.length) {
    lines.push("Next:");
    for (const step of result.nextSteps) lines.push(`  ${step}`);
  }
  return lines.join("\n");
}

export async function runPaseoCli(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  if (!args.length || help) {
    ctx.stdout(PASEO_USAGE);
    return 0;
  }
  let parsed;
  try { parsed = parsePaseoArgs(args); }
  catch { ctx.stderr(PASEO_USAGE); return 1; }
  try {
    const result = runPaseoCommand(parsed, {
      home: ctx.home,
      appRoot: ctx.appRoot,
      env: ctx.env,
      platform: profileDeps(ctx).platform,
      wandaHome: resolveWandaHome(ctx.env, ctx.home),
      selectedProfile: ctx.profile,
      wandaBinary: ctx.wandaBinary,
      execPaseo: ctx.execPaseo,
    });
    if (parsed.json) ctx.jsonOutput!(JSON.stringify(result));
    else ctx.stdout(formatPaseoResult(result));
    return result.exitCode;
  } catch (error) {
    if (error instanceof ProfileError) {
      ctx.stderr(`[FAIL] ${error.message}`);
      return 1;
    }
    ctx.stderr("[FAIL] Paseo configuration sync failed (details omitted).");
    return 1;
  }
}
