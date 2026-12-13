import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { type Config } from "../../config.js";
import { checkBuiltinSkillManager, collectSkillDependencies, inspectSharedSkillsRoot, MAX_SKILL_DEPS } from "../../bridge/skills/skills.js";
import { loadSharedUserProfile } from "../../bridge/shared-context.js";
import { KNOWLEDGE_RG_PATHS, validateInboxPrefixChain } from "../../bridge/knowledge/fs.js";
import { backendCli } from "../../backend/registry.js";
import { DEFAULT_BACKEND, isAgentBackendKind } from "../../backend/types.js";
import { validateGeminiApiProfile } from "../../backend/agy/gemini-profile.js";
import { extractSafeSemver, isSemverStrictlyLess, MIN_PASEO_VERSION, parseSemverAtLeast, readWandaVersionInfo } from "../../version.js";
import {
  type Options, clean, type CommandResult, type TelegramProbeOutcome, type Dependencies, isExecutableFile,
  findExecutableCommand, commandSearchDirs, transientCallerDirs, probeTelegramApi, execute, type NodeResolution,
  resolvePersistentNode, statusSummary,
} from "./environment.js";

function cliInstallHint(bin: string, mac: boolean): string {
  switch (bin) {
    case "rg": return mac ? " (install: brew install ripgrep)" : " (install: apt install ripgrep)";
    case "uv": return mac ? " (install: brew install uv)" : " (install: https://docs.astral.sh/uv/)";
    case "ffmpeg": return mac ? " (install: brew install ffmpeg)" : " (install: apt install ffmpeg)";
    case "gh": return mac ? " (install: brew install gh)" : " (install: apt install gh)";
    case "jq": return mac ? " (install: brew install jq)" : " (install: apt install jq)";
    default: return "";
  }
}

interface DoctorContext {
  o: Options;
  deps: Dependencies;
  mac: boolean;
  parsed?: NodeJS.ProcessEnv;
  envFile: string;
  distEntry: string;
  target: string;
  output: string[];
  statusCommand: [string, string[]];
  config(): Config;
  isFile(path: string): boolean;
  call(binary: string, argv: string[]): CommandResult;
  plan(binary: string, argv: string[]): void;
  report(level: "OK" | "WARN" | "FAIL", message: string): void;
  inspectGuard(config: Pick<Config, "stateFile">): void;
}

export async function runDoctor(context: DoctorContext): Promise<void> {
  const { o, deps, mac, parsed, envFile, distEntry, target, output, statusCommand,
    config, isFile, call, plan, report, inspectGuard } = context;
  const versionInfo = readWandaVersionInfo(deps.repoRoot, deps.fs);
  report("OK", `Wanda version: ${versionInfo.version}`);
  if (versionInfo.manifestInvalid) report("WARN", "versions.json is invalid or missing current in versions list");
  let resolvedNode: NodeResolution | undefined;
  try {
    resolvedNode = resolvePersistentNode(o.node, deps);
    report(resolvedNode.supported ? "OK" : "FAIL",
      resolvedNode.version ? `Node.js ${resolvedNode.version} (>= 24) executable/version check` : "Node.js >= 24 executable/version check");
    report(resolvedNode.persistent ? "OK" : "WARN", "Node path persistence" + (resolvedNode.persistent ? "" : "; use --node /path/to/persistent/node before install"));
  } catch { report("FAIL", "Node executable check failed"); }
  report(isFile(distEntry) ? "OK" : "FAIL", "Build artifact dist/index.js (run pnpm build or wanda update if missing)");
  report(parsed ? "OK" : "FAIL", ".env readable");
  if (parsed) report((deps.fs.statSync(envFile).mode & 0o077) ? "WARN" : "OK", ".env permissions; recommended chmod 600");
  let c: Config | undefined;
  try { c = config(); report("OK", "Configuration and STATE_FILE / DEFAULT_CWD isolation"); }
  catch { report("FAIL", "Configuration or STATE_FILE / DEFAULT_CWD isolation invalid (values suppressed)"); }
  const rawBackend = c ? c.agentBackend : parsed?.AGENT_BACKEND;
  const engine = isAgentBackendKind(rawBackend) ? rawBackend : DEFAULT_BACKEND;
  if (engine !== "agy") {
    report("OK", parsed?.GEMINI_FALLBACK_API_KEY?.trim()
      ? `Gemini API fallback: ignored on ${engine} backend`
      : `Gemini API fallback: not applicable on ${engine} backend`);
  } else if (parsed?.GEMINI_FALLBACK_API_KEY?.trim()) {
    report("OK", "Gemini API fallback: configured");
    try {
      if (!c) throw new Error();
      validateGeminiApiProfile(c, deps.fs);
      report("OK", "Gemini API profile isolation and path safety (no symlinks)");
    } catch { report("FAIL", "Gemini API profile isolation or path safety invalid (values suppressed)"); }
  } else report("OK", "Gemini API fallback: not configured (optional)");
  if (parsed?.KNOWLEDGE_ROOT?.trim()) {
    let valid = false;
    try { valid = !!c && deps.fs.statSync(c.knowledgeRoot ?? c.defaultCwd).isDirectory(); } catch { /* Missing is FAIL, never mkdir. */ }
    report(valid ? "OK" : "FAIL", "KNOWLEDGE_ROOT exists, is a directory and passes isolation checks");
    if (parsed?.KNOWLEDGE_INBOX?.trim()) {
      const inboxStatus = c?.knowledgeRoot && c.knowledgeInbox
        ? validateInboxPrefixChain(c.knowledgeRoot, c.knowledgeInbox, c.stateFile, deps.fs)
        : c && !c.knowledgeRoot ? "missing" : "invalid";
      if (c && !c.knowledgeRoot) {
        report("OK", "KNOWLEDGE_INBOX ignored in same-directory mode (KNOWLEDGE_ROOT equals DEFAULT_CWD)");
      } else {
        report(inboxStatus === "invalid" ? "FAIL" : "OK",
          inboxStatus === "exists" ? "KNOWLEDGE_INBOX exists and is a safe directory"
            : inboxStatus === "missing" ? "KNOWLEDGE_INBOX valid (will be created on first capture)"
              : "KNOWLEDGE_INBOX prefix chain is invalid or contains a symlink/non-directory");
      }
    }
  }
  if (c) {
    inspectGuard(c);
    for (const name of c.knowledgeSkills ?? []) {
      let present = false;
      try { present = deps.fs.statSync(resolve(c.knowledgeRoot ?? c.defaultCwd, ".agents/skills", name, "SKILL.md")).isFile(); } catch { /* Sync lag is advisory only. */ }
      if (!present) report("WARN", `KNOWLEDGE_SKILLS specified skill missing on disk: ${name}`);
    }
    if (!deps.fs.existsSync(c.defaultCwd)) report("WARN", "DEFAULT_CWD will be created when the bot starts");
    if (deps.fs.existsSync(c.stateFile)) report((deps.fs.statSync(c.stateFile).mode & 0o077) ? "WARN" : "OK", "state.json permissions; recommended chmod 600");
    else report("OK", "state.json not yet created");
    for (const name of ["skill-proposals.json", "skill-history.json", "skill-ledger.json"]) {
      const path = resolve(dirname(c.stateFile), name);
      if (deps.fs.existsSync(path)) report((deps.fs.statSync(path).mode & 0o077) ? "WARN" : "OK", name + " permissions; recommended chmod 600");
    }
    const usingNativeFs = deps.fs.existsSync === fs.existsSync && deps.fs.lstatSync === fs.lstatSync &&
      deps.fs.openSync === fs.openSync && deps.fs.realpathSync === fs.realpathSync &&
      deps.fs.fstatSync === fs.fstatSync && deps.fs.readFileSync === fs.readFileSync &&
      deps.fs.readdirSync === fs.readdirSync && deps.fs.readSync === fs.readSync &&
      deps.fs.closeSync === fs.closeSync && deps.fs.statSync === fs.statSync &&
      deps.fs.accessSync === fs.accessSync;
    const inspectSkillManager = deps.checkSkillManager ?? (usingNativeFs ? checkBuiltinSkillManager : undefined);
    if (inspectSkillManager && c.autoSeedSkillManager !== false && deps.fs.existsSync(c.defaultCwd)) {
      const skillStatus = inspectSkillManager({ defaultCwd: c.defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile: c.stateFile });
      if (skillStatus.kind === "outdated") report("WARN", "skill-manager/SKILL.md matches an older built-in template; review or remove it to re-seed updated rules on restart");
      else if (skillStatus.kind === "unsafe") report("WARN", "skill-manager/SKILL.md could not be safely inspected");
    }
    if (usingNativeFs && c.sharedContextEnabled !== false) {
      const sharedOpts = {
        defaultCwd: c.defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile: c.stateFile,
        wandaHome: c.wandaHome, sharedContextEnabled: c.sharedContextEnabled,
      };
      const userProfile = loadSharedUserProfile(sharedOpts);
      if (userProfile.kind === "skipped") {
        report("WARN", "shared/USER.md could not be safely loaded (check permissions, symlinks, size <= 64 KiB, sensitive path, and ALLOWED_CWD_ROOTS)");
      } else if (userProfile.kind === "ok" && userProfile.truncated) {
        report("WARN", "shared/USER.md exceeds 8 KiB and will be truncated at session start");
      }
      const sharedSkills = inspectSharedSkillsRoot(sharedOpts);
      if (sharedSkills.kind === "outside_allowed_roots") {
        report("WARN", "shared/skills exists but is outside ALLOWED_CWD_ROOTS (add ~/.wanda/shared to ALLOWED_CWD_ROOTS or set SHARED_CONTEXT_ENABLED=false)");
      } else if (sharedSkills.kind === "unsafe") {
        report("WARN", "shared/skills exists but failed safety checks (check symlinks, directory type and sensitive path boundaries)");
      }
    }
  }
  const persistentNodePath = resolvedNode?.persistent ? resolvedNode.path : undefined;
  const searchDirs = commandSearchDirs(deps, persistentNodePath);
  const transientDirs = transientCallerDirs(deps);
  const rgStdPaths = deps.rgStandardPaths ?? KNOWLEDGE_RG_PATHS;
  const rgStandard = rgStdPaths.find(p => isExecutableFile(p, deps.fs));
  const rgAny = rgStandard ?? findExecutableCommand("rg", searchDirs, deps.fs);
  const rgTransientOnly = !rgAny && Boolean(findExecutableCommand("rg", transientDirs, deps.fs));
  const knowledgeBound = Boolean(c?.knowledgeRoot || parsed?.KNOWLEDGE_ROOT?.trim());
  if (rgStandard) {
    report("OK", "ripgrep (rg) executable available (fast knowledge search & skills)");
  } else if (rgAny) {
    report(knowledgeBound ? "WARN" : "OK", knowledgeBound
      ? "ripgrep (rg) available in service PATH, but not in /opt/homebrew/bin, /usr/local/bin or /usr/bin; knowledge MCP tools will fall back to Node scanner"
      : "ripgrep (rg) executable available in service PATH");
  } else if (rgTransientOnly) {
    report("WARN", `ripgrep (rg) found only in transient PATH; background service will not see it${cliInstallHint("rg", mac)}`);
  } else {
    report("WARN", `ripgrep (rg) not found; knowledge search falls back to slower Node scanner and rg-based skills may fail${cliInstallHint("rg", mac)}`);
  }
  if (c) {
    const usingNativeFs = deps.fs.existsSync === fs.existsSync && deps.fs.lstatSync === fs.lstatSync &&
      deps.fs.openSync === fs.openSync && deps.fs.realpathSync === fs.realpathSync &&
      deps.fs.fstatSync === fs.fstatSync && deps.fs.readFileSync === fs.readFileSync &&
      deps.fs.readdirSync === fs.readdirSync && deps.fs.readSync === fs.readSync &&
      deps.fs.closeSync === fs.closeSync && deps.fs.statSync === fs.statSync &&
      deps.fs.accessSync === fs.accessSync;
    const inspectSkillDeps = deps.collectSkillDependencies ?? (usingNativeFs ? collectSkillDependencies : undefined);
    if (inspectSkillDeps && (deps.fs.existsSync(c.defaultCwd) || (c.knowledgeRoot && deps.fs.existsSync(c.knowledgeRoot)))) {
      const inv = inspectSkillDeps({
        defaultCwd: c.defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile: c.stateFile,
        knowledgeRoot: c.knowledgeRoot, knowledgeSkills: c.knowledgeSkills,
        wandaHome: c.wandaHome, sharedContextEnabled: c.sharedContextEnabled,
      });
      if (inv.invalidSkills.length > 0) {
        report("WARN", `Skill frontmatter has invalid CLI dependency name(s) in: ${inv.invalidSkills.join(", ")} (ignored)`);
      }
      if (inv.truncatedDepsSkills.length > 0) {
        report("WARN", `Skill CLI dependency list exceeded cap (${MAX_SKILL_DEPS}) in: ${inv.truncatedDepsSkills.join(", ")}; remaining dependencies were not checked`);
      }
      if (inv.bins.length > 0) {
        const hasBin = (bin: string) => bin === "rg" ? Boolean(rgAny) : Boolean(findExecutableCommand(bin, searchDirs, deps.fs));
        const missingBins = inv.bins.filter(entry => !hasBin(entry.bin));
        if (missingBins.length === 0) {
          report("OK", `Skill CLI dependencies (${inv.bins.length} checked across ${inv.skillCount} skill${inv.skillCount === 1 ? "" : "s"})`);
        } else {
          for (const entry of missingBins) {
            const transientOnly = Boolean(findExecutableCommand(entry.bin, transientDirs, deps.fs));
            report("WARN", transientOnly
              ? `Skill CLI dependency available only in transient PATH (background service will not see it): ${entry.bin} (required by: ${entry.skills.join(", ")})${cliInstallHint(entry.bin, mac)}`
              : `Missing skill CLI dependency: ${entry.bin} (required by: ${entry.skills.join(", ")})${cliInstallHint(entry.bin, mac)}`);
          }
        }
      }
      if (inv.truncatedList) {
        report("WARN", "Skill list truncated at discovery cap; some skill CLI dependencies may not have been checked");
      }
    }
  }
  const cli = backendCli[engine], { minimum } = cli;
  const binary = cli.binary(c, parsed);
  if (o.dryRun) output.push(cli.doctorDryRun);
  else {
    let probeStdout: string | undefined;
    try {
      const parsedVersion = await cli.checkVersion(binary, async binary => {
        clean(binary);
        const executable = binary.includes("/") ? resolve(deps.repoRoot, binary) : binary;
        const result = call(executable, ["--version"]);
        if (result.code !== 0) throw new Error();
        probeStdout = result.stdout;
        return result.stdout;
      });
      const displayVersion = extractSafeSemver(parsedVersion);
      report("OK", displayVersion ? `${engine} executable/version ${displayVersion} (>= ${minimum})` : `${engine} executable/version >= ${minimum}`);
    } catch {
      const detected = probeStdout ? extractSafeSemver(probeStdout) : undefined;
      const showDetected = detected && isSemverStrictlyLess(detected, minimum);
      report("FAIL", showDetected ? `${engine} unavailable or version < ${minimum} (found ${detected})` : `${engine} unavailable or version < ${minimum}`);
    }
  }
  const paseoBin = findExecutableCommand("paseo", searchDirs, deps.fs);
  if (paseoBin) {
    if (o.dryRun) output.push(`Check: paseo --version (>= ${MIN_PASEO_VERSION}; optional, deferred in doctor dry-run)`);
    else {
      const paseoResult = call(paseoBin, ["--version"]);
      const paseoVersion = paseoResult.code === 0 ? parseSemverAtLeast(paseoResult.stdout, MIN_PASEO_VERSION) : undefined;
      const paseoDetected = !paseoVersion && paseoResult.code === 0 ? extractSafeSemver(paseoResult.stdout) : undefined;
      const showPaseoDetected = paseoDetected && isSemverStrictlyLess(paseoDetected, MIN_PASEO_VERSION);
      report(
        paseoVersion ? "OK" : "WARN",
        paseoVersion
          ? `paseo executable/version ${paseoVersion} (>= ${MIN_PASEO_VERSION}, optional)`
          : showPaseoDetected
            ? `paseo version ${paseoDetected} < ${MIN_PASEO_VERSION} (optional; required for Paseo plugin integration)`
            : `paseo unavailable or version < ${MIN_PASEO_VERSION} (optional; required for Paseo plugin integration)`,
      );
    }
  }
  if (o.dryRun) {
    output.push("Check: Telegram API (api.telegram.org) connectivity (deferred in doctor dry-run)");
  } else {
    const checkTelegram = deps.checkTelegramReachable ?? (deps.run === execute ? () => probeTelegramApi() : undefined);
    if (checkTelegram) {
      let outcome: TelegramProbeOutcome = "unreachable";
      try { outcome = await checkTelegram(); } catch { outcome = "unreachable"; }
      report(
        outcome === "reachable" ? "OK" : "WARN",
        outcome === "reachable"
          ? "Telegram API (api.telegram.org) reachable"
          : outcome === "http_error"
            ? "Telegram API (api.telegram.org) returned an unexpected HTTP status; check your network environment"
            : "Telegram API (api.telegram.org) unreachable; check your network environment",
      );
    }
  }
  report(isFile(target) ? "OK" : "WARN", "User service configuration " + (isFile(target) ? "exists" : "not installed"));
  if (o.dryRun) plan(...statusCommand);
  else {
    const result = call(...statusCommand);
    report(result.code === 0 ? "OK" : "WARN", "User service " + statusSummary(deps.platform, result));
  }
}
