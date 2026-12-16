#!/usr/bin/env -S node --
import * as fs from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ProfileError, resolveProfileLayout, guardProfileDirectory, requireProfile, readProfileEnv, rememberSensitive,
  redactProfileOutput,
} from "./profiles.js";
import { log, setLogStream } from "./logger.js";
import { resolveEnvFile, resolveWandaHome } from "./env-file.js";
import { decodeRuntimeRouting, loadRuntimeLaunch, type RuntimeBotRouting } from "./runtime-routing.js";
import { readWandaVersion } from "./version.js";
import { parseProxyOptions, ProxyArgumentError } from "./acp-proxy/args.js";
import type { CliContext } from "./commands/cli/context.js";

const SERVICE_COMMANDS = new Set(["doctor", "install", "uninstall", "start", "stop", "restart", "status", "logs"]);

export { resolveWandaHome };
export { resolveEnvFile, type CliContext };

function helpText(version: string): string {
  return `Wanda ${version} — local shared-brain Telegram bridge (agy, claude, codex, pi) and Paseo integration

Usage:
  wanda [-p|--profile|-b|--bot <name>] <command> [options]
  --profile=<name> and --bot=<name> are also supported.
  WANDA_PROFILE (or WANDA_BOT) selects a bot unless overridden by -p/-b (default: single Bot).

Bots (alias: profile):
  bot create <name> [-y]       Create ~/.wanda/bots/<name> (config, workspace/BOT.md, state) & shared/
  bot list [--json]            List bots, role summaries and service status (no credentials)
  bot remove <name> [-y] [--force]
                               Delete bot directory only; --force uninstalls its service first
  status|start|stop|restart|doctor --all
                               Process all bots sequentially (also gateway/service aliases)

Setup & Runtime:
  init [--env-file <path>] [--force] [--non-interactive]
                               Initialize ~/.wanda directories and .env (0600)
  run [--env-file <path>]      Run Wanda in the foreground
  acp-proxy [args...]          Run the shared-brain ACP proxy (passes args to agy)
  acp-proxy [--env-file <path>] --exec <command> [args...]
                               Wrap a trusted external stdio ACP agent; pass all remaining args unchanged
  brain-context [--cwd <path>] [--json] [--env-file <path>]
                               Emit shared-brain instructions and wanda-brain MCP config
  paseo status|sync|unlink [options]
                               Inspect or sync Wanda bots as Paseo providers (--all, --dry-run, --reload, --json)
  history search|scroll|sessions|messages|append|index [options]
                               Read or safely append archived history (--json, --env-file supported)
  memory <action> [options]     Read, write, list topics/backups, backup-read or restore (--json, --env-file supported)
  review [list|run|show <id>|approve <id>|reject <id>|reject-all]
                               Manual incremental review and pending proposals (--json, --env-file)
  skills propose|proposals|show|approve|reject|history|rollback|audit [options]
                               Skill proposals, approval, history, rollback and read-only audit (--stdin, --limit, --json, --env-file)
  mcp                          Brain stdio MCP; explicit brain environment only (no .env)
  update [--version <tag>] [--from-source] [--local <dir>] [--no-restart]
                               Update shared app; restart previously running profiles (rejects -p/--profile)

Service Management (also available as: wanda gateway <cmd> / wanda service <cmd>):
  doctor [--quiet-if-clean]     Check Node >= 24, .env, isolation, selected backend and service status
  install                      Install and start launchd (macOS) / systemd --user (Linux)
  uninstall                    Remove user service (keeps .env, state, workspace and logs)
  start                        Start an installed user service
  stop                         Stop the user service without uninstalling
  restart                      Restart the user service
  status                       Show user service status
  logs [-n|--lines <1-1000>]   Show recent redacted service logs

General:
  version, -v, --version       Show Wanda version and paths
  help, -h, --help             Show this help message`;
}

const versionCommands = new Set(["version", "-v", "--version"]);
const brainCommands = new Set(["skills", "memory", "history", "review", "brain-context", "run", "acp-proxy"]);
const allCommands = new Set(["status", "doctor", "start", "stop", "restart", "paseo"]);

function helpRequested(options: string[]): boolean {
  return options.includes("--help") || options.includes("-h");
}

function applyRuntimeDefault(ctx: CliContext, route: RuntimeBotRouting | undefined, command: string, options: string[], proxy?: ReturnType<typeof parseProxyOptions>): void {
  if (command !== "acp-proxy" && helpRequested(options)) return;
  const version = versionCommands.has(command);
  const service = SERVICE_COMMANDS.has(command) || command === "paseo" || command === "init";
  if (!version && !service && !brainCommands.has(command)) return;
  if (allCommands.has(command) && options.includes("--all")) return;
  if (proxy && (!proxy.acp || proxy.envFile || ctx.env.AGY_BOT_ENV_FILE?.trim())) return;
  const selector = options.find(arg => arg === "--env-file" || arg.startsWith("--env-file="));
  if (selector) {
    if (!version) return;
    const file = selector === "--env-file" ? options[options.indexOf(selector) + 1] : selector.slice("--env-file=".length);
    if (!file || file.startsWith("--")) throw new ProfileError("Missing --env-file path.");
    ctx.env.WANDA_ENV_FILE = file;
  }
  if (ctx.env.WANDA_ENV_FILE?.trim()) {
    const file = resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd);
    // init may create this file; service recovery and inspection must work after its deletion.
    if (brainCommands.has(command) && !fs.existsSync(file)) throw new ProfileError("Selected WANDA_ENV_FILE is missing.");
    ctx.env.WANDA_ENV_FILE = file;
    return;
  }
  delete ctx.env.WANDA_ENV_FILE;
  if (!route) return;
  if (route.kind === "unresolved") {
    if (version) { ctx.unbound = true; return; }
    throw new ProfileError("Runtime Bot is unbound. Specify -p <name> or --env-file <path> explicitly.");
  }
  if (service && route.kind !== "profile")
    throw new ProfileError("No service is bound to this env file. Specify -p <name> explicitly.");
  const launch = loadRuntimeLaunch(route, ctx.env, ctx.home);
  rememberSensitive(launch.env, ctx.secrets!);
  ctx.runtimeLaunch = launch;
  if (route.wandaHome) ctx.env.WANDA_HOME = route.wandaHome;
  if (route.kind === "profile")
    ctx.profile = resolveProfileLayout(route.wandaHome, route.profile, ctx.serviceDependencies?.platform, ctx.home);
}

export async function runCli(argv: string[], overrides: Partial<CliContext> = {}): Promise<number> {
  const appRoot = overrides.appRoot ?? fileURLToPath(new URL("..", import.meta.url));
  const ctx: CliContext = {
    appRoot,
    home: homedir(),
    cwd: process.cwd(),
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    stdout: text => console.log(text),
    stderr: text => console.error(text),
    ...overrides,
  };
  ctx.env = { ...ctx.env };
  const route = decodeRuntimeRouting(ctx.env.WANDA_RUNTIME_ROUTE);
  delete ctx.env.WANDA_RUNTIME_ROUTE;
  if (ctx.env.WANDA_HOME?.trim()) ctx.env.WANDA_HOME = resolveWandaHome(ctx.env, ctx.home, ctx.cwd);
  ctx.secrets = new Set<string>();
  rememberSensitive(ctx.env, ctx.secrets);
  const stdout = ctx.stdout, stderr = ctx.stderr;
  ctx.jsonOutput = stdout;
  ctx.stdout = text => stdout(redactProfileOutput(text, ctx.secrets!));
  ctx.stderr = text => stderr(redactProfileOutput(text, ctx.secrets!));
  try {
    let explicit: string | undefined;
    argv = [...argv];
    while (argv[0] === "-p" || argv[0] === "--profile" || argv[0]?.startsWith("--profile=") ||
      argv[0] === "-b" || argv[0] === "--bot" || argv[0]?.startsWith("--bot=")) {
      const flag = argv.shift()!;
      if (explicit !== undefined) throw new ProfileError("Duplicate profile selector.");
      explicit = flag.startsWith("--profile=") ? flag.slice("--profile=".length)
        : flag.startsWith("--bot=") ? flag.slice("--bot=".length) : argv.shift();
      if (!explicit || explicit.startsWith("-")) throw new ProfileError("Missing profile name.");
    }
    if (argv[0] === "mcp" || argv[0] === "acp-proxy" || argv[0] === "brain-context") setLogStream("stderr");
    if (argv[0] === "mcp") {
      if (explicit !== undefined) throw new ProfileError("wanda mcp rejects -p/--profile; configure brain environment explicitly (no .env).");
      // WANDA_PROFILE/WANDA_BOT must never cause MCP to discover bots or load a dotenv file.
      delete ctx.env.WANDA_PROFILE;
      delete ctx.env.WANDA_BOT;
    } else if (argv[0] === "profile" || argv[0] === "bot") {
      if (explicit !== undefined) throw new ProfileError("Profile lifecycle commands do not accept -p/--profile.");
    } else if (argv[0] === "update") {
      if (explicit !== undefined) throw new ProfileError("update operates on the shared runtime and all previously running profiles; it cannot accept -p/--profile.");
      // An ambient selector must neither scope the update nor load that profile's dotenv.
      delete ctx.env.WANDA_PROFILE;
      delete ctx.env.WANDA_BOT;
    } else {
      const selected = explicit || ctx.env.WANDA_PROFILE?.trim() || ctx.env.WANDA_BOT?.trim();
      const proxy = argv[0] === "acp-proxy" ? parseProxyOptions(argv.slice(1)) : undefined;
      const endOfOptions = argv.indexOf("--");
      // Never expose adapter arguments to global option checks.
      const options = proxy ? [] : endOfOptions < 0 ? argv : argv.slice(0, endOfOptions);
      const command = (argv[0] === "gateway" || argv[0] === "service" ? argv[1] : argv[0]) ?? "";
      if (selected) {
        if (proxy?.envFile || options.some(arg => arg === "--env-file" || arg.startsWith("--env-file=")))
          throw new ProfileError("Profile selection cannot be combined with --env-file.");
        if (SERVICE_COMMANDS.has(command) && options.includes("--all"))
          throw new ProfileError("Profile selection cannot be combined with service --all.");
        if (command === "paseo" && options.includes("--all"))
          throw new ProfileError("Profile selection cannot be combined with paseo --all.");
        ctx.profile = resolveProfileLayout(resolveWandaHome(ctx.env, ctx.home), selected, ctx.serviceDependencies?.platform, ctx.home);
        if (selected !== "default") requireProfile(ctx.profile);
        else if (fs.existsSync(ctx.profile.profileDir)) guardProfileDirectory(ctx.profile.profileDir);
        try { if (command !== "run") readProfileEnv(ctx.profile, { secrets: ctx.secrets }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        ctx.env.WANDA_ENV_FILE = ctx.profile.envFile;
        ctx.env.WANDA_PROFILE = selected;
      } else applyRuntimeDefault(ctx, route, command, options, proxy);
    }
    return await executeCli(argv, ctx);
  } catch (error) {
    ctx.stderr("[FAIL] " + (error instanceof ProfileError || error instanceof ProxyArgumentError ? error.message : "Profile operation failed (details suppressed to protect credentials)."));
    return 1;
  }
}

async function executeCli(argv: string[], ctx: CliContext): Promise<number> {
  const version = readWandaVersion(ctx.appRoot);
  const [rawCommand, ...rest] = argv;
  const actualCommand = rawCommand === "gateway" || rawCommand === "service" ? rest[0] : rawCommand;
  // Only Wanda-owned options are subject to this gate. After -- they are literal
  // arguments; acp-proxy owns its parsing and forwards backend options unchanged.
  const endOfOptions = argv.indexOf("--");
  const options = endOfOptions < 0 ? argv : argv.slice(0, endOfOptions);
  if (rawCommand !== "acp-proxy" && options.includes("--quiet-if-clean") && actualCommand !== "doctor" && !(rawCommand === "skills" && rest[0] === "audit")) {
    ctx.stderr("[FAIL] --quiet-if-clean is only supported for doctor or skills audit."); return 1;
  }
  const help = rawCommand !== "acp-proxy" && helpRequested(options);
  if (!rawCommand || rawCommand === "help" || rawCommand === "-h" || rawCommand === "--help" ||
    (help && (SERVICE_COMMANDS.has(actualCommand ?? "") || rawCommand === "run" || rawCommand === "init" || versionCommands.has(rawCommand)))) {
    ctx.stdout(helpText(version));
    return 0;
  }
  if (versionCommands.has(rawCommand)) {
    const wandaHome = resolveWandaHome(ctx.env, ctx.home);
    ctx.stdout(`wanda ${version}`);
    ctx.stdout(`app: ${resolve(ctx.appRoot)}`);
    if (ctx.unbound) { ctx.stdout("runtime: unbound (unresolved)"); return 0; }
    if (!ctx.runtimeLaunch || ctx.profile) ctx.stdout(`home: ${wandaHome}`);
    if (ctx.profile) ctx.stdout(`profile: ${ctx.profile.name}`);
    ctx.stdout(`env: ${ctx.runtimeLaunch?.source?.envFile ?? resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd)}`);
    return 0;
  }

  let command = rawCommand;
  let args = rest;
  if (command === "gateway" || command === "service") {
    if (!args.length || !SERVICE_COMMANDS.has(args[0]!)) {
      ctx.stderr(`[FAIL] Expected service command after "${command}": doctor, install, uninstall, start, stop, restart, status or logs.`);
      return 1;
    }
    [command, ...args] = args as [string, ...string[]];
  }

  if (SERVICE_COMMANDS.has(command)) {
    const { runServiceCommand } = await import("./commands/cli/service.js");
    return runServiceCommand(command, args, ctx, options.includes("--all"));
  }
  switch (command) {
    case "profile":
    case "bot": return (await import("./commands/cli/profiles.js")).runProfiles(args, ctx);
    case "init":
      try { return await (await import("./commands/cli/init.js")).runInit(args, ctx); }
      catch (error) { ctx.stderr(`[FAIL] ${error instanceof ProfileError ? error.message : "Initialization failed (details suppressed)."}`); return 1; }
    case "update": return (await import("./commands/cli/update.js")).runUpdate(args, ctx);
    case "paseo": return (await import("./commands/cli/paseo.js")).runPaseoCli(args, ctx, help);
    case "brain-context": return (await import("./commands/cli/brain.js")).runBrainContextCommand(args, ctx, help);
    case "history": return (await import("./commands/cli/brain.js")).runHistoryCommand(args, ctx, help);
    case "memory": return (await import("./commands/cli/brain.js")).runMemoryCommand(args, ctx, help);
    case "review": return (await import("./commands/cli/brain.js")).runReviewCommand(args, ctx, help);
    case "skills": return (await import("./commands/cli/brain.js")).runSkillsCommand(args, ctx, help);
    case "mcp": return (await import("./commands/cli/run.js")).runMcpCommand(args, ctx);
    case "run": return (await import("./commands/cli/run.js")).runForegroundCommand(args, ctx);
    case "acp-proxy": return (await import("./commands/cli/run.js")).runAcpProxyCommand(args, ctx);
  }
  ctx.stderr(`[FAIL] Unknown command: ${rawCommand}. Run "wanda help" for usage.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  void runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }).catch(() => {
    log("startup_failed");
    process.exitCode = 1;
  });
}
