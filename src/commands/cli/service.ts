import {
  runService, createDependencies, parseArgs as parseServiceArgs, probeTelegramApi, type Dependencies,
  type ServiceResult, type TelegramProbeOutcome,
} from "../service.js";
import {
  ProfileError, discoverProfiles, checkCrossProfileConflicts, readProfileEnv, profileServiceInstalled,
  type ProfileLayout,
} from "../../profiles.js";
import { resolveWandaHome } from "../../env-file.js";
import { type CliContext, profileDeps } from "./context.js";

function normalizeLogFlags(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    out.push(args[i] === "-n" ? "--lines" : args[i]!);
  }
  return out;
}

function serviceDeps(ctx: CliContext, profile = ctx.profile): Dependencies {
  return createDependencies({ ...ctx.serviceDependencies, repoRoot: ctx.appRoot, home: ctx.home, cwd: ctx.cwd, env: ctx.env, profile });
}
export function profilesFor(ctx: CliContext) {
  const found = discoverProfiles(resolveWandaHome(ctx.env, ctx.home), profileDeps(ctx));
  // Read every safe .env before emitting any profile names/paths or per-service output.
  for (const profile of found.profiles) {
    try { readProfileEnv(profile, { secrets: ctx.secrets }); } catch { /* Doctor/list report unreadable configuration. */ }
  }
  return found;
}
export async function profileService(command: string, args: string[], ctx: CliContext, profile: ProfileLayout): Promise<ServiceResult> {
  try { return await runService([command, ...args], serviceDeps(ctx, profile)); }
  catch { return { exitCode: 1, output: "[FAIL] Profile service operation failed (details suppressed)." }; }
}
async function runAll(command: string, args: string[], ctx: CliContext): Promise<number> {
  // Buffer the entire report, including discovery warnings and cross-profile checks.
  parseServiceArgs([command, ...args.filter(arg => arg !== "--all")]);
  if (!args.includes("--quiet-if-clean")) return runAllReport(command, args, ctx);
  const output: string[] = []; let hasWarnings = false;
  const code = await runAllReport(command, args.filter(arg => arg !== "--quiet-if-clean"), { ...ctx, stdout: text => output.push(text) }, () => { hasWarnings = true; });
  const report = output.join("\n");
  if (code === 0 && !hasWarnings && !/\[(?:WARN|FAIL)\]/.test(report)) ctx.jsonOutput!("[[NO_NOTIFY]]");
  else ctx.stdout(report);
  return code;
}
async function runAllReport(command: string, args: string[], ctx: CliContext, warning?: () => void): Promise<number> {
  if (!["status", "start", "stop", "restart", "doctor"].includes(command)) throw new ProfileError("--all is not supported for this command; operate on each profile individually.");
  if (args.filter(arg => arg === "--all").length !== 1 || args.some(arg => ["--env-file", "--label", "--log-file"].includes(arg)))
    throw new ProfileError("--all cannot be combined with target overrides or duplicate --all.");
  const flags = args.filter(arg => arg !== "--all");
  parseServiceArgs([command, ...flags]);
  const found = profilesFor(ctx);
  if (found.warnings.length) warning?.();
  for (const message of found.warnings) ctx.stdout(message);
  if (!found.profiles.length) {
    ctx.stdout("No bots initialized. Run wanda init or wanda bot create <name>.");
    return command === "doctor" ? 1 : 0;
  }
  let sharedCtx = ctx;
  if (command === "doctor" && !flags.includes("--dry-run")) {
    // Share one Telegram API probe across all profiles in a single `doctor --all` run so silent drops
    // cannot multiply timeouts across profiles and trip the Cron preflight deadline.
    const baseCheck = ctx.serviceDependencies?.checkTelegramReachable
      ?? (!ctx.serviceDependencies?.run ? () => probeTelegramApi() : undefined);
    if (baseCheck) {
      let cached: Promise<TelegramProbeOutcome> | undefined;
      const checkTelegramReachable = () => (cached ??= Promise.resolve().then(baseCheck).catch(() => "unreachable" as const));
      sharedCtx = { ...ctx, serviceDependencies: { ...ctx.serviceDependencies, checkTelegramReachable } };
    }
  }
  let failed = 0, skipped = 0;
  for (const profile of found.profiles) {
    ctx.stdout(`=== profile: ${profile.name} ===`);
    try {
      if (["start", "stop", "restart"].includes(command) && !profileServiceInstalled(profile)) {
        ctx.stdout("[SKIP] User service not installed"); skipped++; continue;
      }
      const result = await profileService(command, flags, sharedCtx, profile);
      if (result.hasWarnings) warning?.();
      ctx.stdout(result.output);
      if (result.exitCode) failed++;
    } catch {
      ctx.stdout("[FAIL] Cannot inspect profile service (details suppressed)."); failed++;
    }
  }
  let conflicts = 0;
  if (command === "doctor") {
    ctx.stdout("=== cross-profile checks ===");
    const result = checkCrossProfileConflicts(found.profiles, profileDeps(ctx));
    ctx.stdout(result.output); conflicts = result.exitCode;
  }
  ctx.stdout(`Summary: ${found.profiles.length} profiles, ${failed} failed, ${skipped} skipped; cross-profile failures: ${conflicts}`);
  return failed || conflicts ? 1 : 0;
}


export async function runServiceCommand(command: string, args: string[], ctx: CliContext, all: boolean): Promise<number> {
  if (all) return runAll(command, args, ctx);
  const normalized = command === "logs" ? normalizeLogFlags(args) : args;
  const result = await runService([command, ...normalized], serviceDeps(ctx));
  // A fixed protocol marker is not user data and must stay byte-exact after redaction.
  if (command === "doctor" && args.includes("--quiet-if-clean") && result.exitCode === 0 && !result.hasWarnings && result.output === "[[NO_NOTIFY]]") ctx.jsonOutput!("[[NO_NOTIFY]]");
  else ctx.stdout(result.output);
  return result.exitCode;
}
