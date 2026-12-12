import { BPA_PLUGIN_ID, BRAIN_PLUGIN_ID, type ParsedPaseoArgs, type PaseoCommandResult } from "./model.js";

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

export function parsePaseoArgs(args: string[]): ParsedPaseoArgs {
  const action = args[0];
  if (action !== "status" && action !== "sync" && action !== "unlink") throw new Error("usage");
  const parsed: ParsedPaseoArgs = {
    action,
    all: false,
    dryRun: false,
    json: false,
    mode: "auto",
    installPlugin: false,
    reload: false,
  };
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) throw new Error("usage");
    seen.add(arg);
    if (arg === "--all") { parsed.all = true; continue; }
    if (arg === "--json") { parsed.json = true; continue; }
    if (arg === "--dry-run" && action !== "status") { parsed.dryRun = true; continue; }
    if (arg === "--install-plugin" && action === "sync") { parsed.installPlugin = true; continue; }
    if (arg === "--reload" && action !== "status") { parsed.reload = true; continue; }
    const nextValue = () => {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("usage");
      return value;
    };
    if (arg === "--paseo-home") { parsed.paseoHome = nextValue(); continue; }
    if (arg === "--mode" && action === "sync") {
      const value = nextValue();
      if (value !== "auto" && value !== "plugin" && value !== "acp") throw new Error("usage");
      parsed.mode = value;
      continue;
    }
    if (arg === "--provider-id" && action !== "status") { parsed.providerId = nextValue(); continue; }
    if (arg === "--label" && action === "sync") { parsed.label = nextValue(); continue; }
    throw new Error("usage");
  }
  if (parsed.all && (parsed.providerId || parsed.label)) throw new Error("usage");
  return parsed;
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
