import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { expandPath } from "../../path-utils.js";
import {
  BOTS_DIR_NAME, ProfileError, validateProfileName, resolveProfileLayout, resolveSharedDir,
  guardProfileDirectory, inspectServiceEnvBinding, legacyProfileExists, requireProfile, readProfileEnv,
  profileServiceInstalled, rememberSensitive, redactProfileOutput, type ProfileLayout,
} from "../../profiles.js";
import { SHARED_USER_FILENAME, readBotSummary, renderBotTemplate, renderSharedUserTemplate, resolveBotWorkspace } from "../../bridge/shared-context.js";
import { resolveWandaHome } from "../../env-file.js";
import { acquireInstanceLock, inspectInstanceLock, type InstanceLock } from "../../runtime/instance-lock.js";
import { type CliContext, profileDeps } from "./context.js";
import { DEFAULT_ENV_TEMPLATE, setEnvValue, quoteEnvPath, askProfile } from "./setup.js";
import { profilesFor, profileService } from "./service.js";

function profileTemplate(ctx: CliContext, profile: ProfileLayout): string {
  let text = DEFAULT_ENV_TEMPLATE;
  const home = resolveWandaHome(ctx.env, ctx.home);
  const short = (path: string) => home === resolve(ctx.home, ".wanda") ? "~/.wanda/" + path.slice(home.length + 1) : path;
  text = setEnvValue(text, "DEFAULT_CWD", quoteEnvPath(short(profile.workspace)));
  text = setEnvValue(text, "STATE_FILE", quoteEnvPath(short(profile.stateFile)));
  text = setEnvValue(text, "TELEGRAM_BOT_TOKEN", "");
  return setEnvValue(text, "TELEGRAM_ALLOWED_USER_IDS", "");
}
function writeExclusiveTextFile(target: string, content: string, verifyParent: () => void, mode = 0o600): boolean {
  verifyParent();
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    verifyParent();
    const a = fs.fstatSync(fd), b = fs.lstatSync(target);
    if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.ino !== b.ino || a.dev !== b.dev)
      throw new ProfileError("Target file changed while creating.");
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    verifyParent();
    return true;
  } finally { fs.closeSync(fd); }
}
export async function runProfiles(args: string[], ctx: CliContext): Promise<number> {
  const [action, ...rest] = args;
  const wandaHome = resolveWandaHome(ctx.env, ctx.home), deps = profileDeps(ctx);
  if (action === "list") {
    if (rest.length && !(rest.length === 1 && rest[0] === "--json")) throw new ProfileError("Usage: wanda bot list [--json]");
    const found = profilesFor(ctx), rows = [];
    for (const profile of found.profiles) {
      let envStatus = "readable";
      try { readProfileEnv(profile); } catch {
        envStatus = "unreadable";
        try { fs.lstatSync(profile.envFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") envStatus = "missing"; }
      }
      const installed = profileServiceInstalled(profile);
      const status = installed ? await profileService("status", [], ctx, profile) : undefined;
      const workspace = resolveBotWorkspace(profile, ctx.home, ctx.appRoot);
      const summary = readBotSummary(workspace, { allowedRoots: [wandaHome, ctx.home, workspace], stateFile: profile.stateFile });
      rows.push({ name: profile.name, envFile: profile.envFile, envStatus, installed,
        status: !installed ? "not installed" : status?.exitCode === 0 ? "running" : "stopped",
        ...(summary ? { summary } : {}) });
    }
    if (rest[0] === "--json") {
      // Redact string values before serialization; never corrupt JSON booleans or escapes.
      const safe = JSON.stringify({ profiles: rows, warnings: found.warnings }, (_key, value: unknown) =>
        typeof value === "string" ? redactProfileOutput(value, ctx.secrets!) : value);
      // The outer text sink is intentionally bypassed for this already-sanitized JSON.
      ctx.jsonOutput!(safe);
    }
    else {
      for (const warning of found.warnings) ctx.stdout(warning);
      for (const row of rows) ctx.stdout(`${row.name}\t${row.envFile}\t.env: ${row.envStatus}\t${row.status}${row.summary ? `\t${row.summary}` : ""}`);
      if (!rows.length) ctx.stdout("No bots initialized. Run wanda init or wanda bot create <name>.");
    }
    return 0;
  }
  if (action !== "create" && action !== "remove") throw new ProfileError("Usage: wanda bot create|list|remove");
  const [name, ...flags] = rest;
  if (!name) throw new ProfileError("Missing profile name.");
  validateProfileName(name);
  const allowed = action === "create" ? ["--non-interactive", "-y"] : ["--yes", "-y", "--force"];
  if (flags.some(flag => !allowed.includes(flag)) || new Set(flags).size !== flags.length) throw new ProfileError("Unknown or duplicate profile option.");
  const profile = resolveProfileLayout(wandaHome, name, deps.platform, ctx.home);
  if (action === "create") {
    // Fail before prompts or writes if any existing ancestor/leaf, legacy bot, service binding or shared path is unsafe or occupied.
    if (legacyProfileExists(wandaHome, name)) {
      throw new ProfileError(
        `Legacy bot exists under profiles/${name}; migrate or remove it before creating bots/${name} to avoid service label conflicts.`,
      );
    }
    if (inspectServiceEnvBinding(profile) !== "missing") {
      throw new ProfileError(`Existing user service for ${name} is already installed; uninstall or migrate it before creating bots/${name}.`);
    }
    const sharedDir = resolveSharedDir(wandaHome);
    const sharedSkillsDir = resolve(sharedDir, "skills");
    const sharedUserPath = resolve(sharedDir, SHARED_USER_FILENAME);
    for (const checkPath of [sharedDir, sharedSkillsDir]) {
      try {
        const s = fs.lstatSync(checkPath);
        if (s.isSymbolicLink() || !s.isDirectory()) throw new ProfileError("Unsafe shared directory (must be a regular directory, not a symlink or file).");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    try {
      const us = fs.lstatSync(sharedUserPath);
      if (us.isSymbolicLink() || !us.isFile() || us.nlink !== 1) throw new ProfileError("Unsafe shared USER.md path (must be a regular unlinked file).");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    guardProfileDirectory(wandaHome, fs, true);
    const parent = resolve(wandaHome, BOTS_DIR_NAME);
    const verifyParent = guardProfileDirectory(parent, fs, true);
    try { fs.lstatSync(profile.profileDir); throw new ProfileError("Profile already exists; refusing to overwrite."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let content = profileTemplate(ctx, profile);
    if (ctx.isTTY && !flags.includes("--non-interactive") && !flags.includes("-y")) {
      for (const [key, question] of [["TELEGRAM_BOT_TOKEN", "Telegram Bot Token (hidden; leave blank to fill later): "],
        ["TELEGRAM_ALLOWED_USER_IDS", "Allowed Telegram User IDs (hidden; leave blank to fill later): "]] as const) {
        const value = (await askProfile(ctx, question, true)).trim();
        rememberSensitive({ [key]: value }, ctx.secrets!);
        if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value) || value && (key === "TELEGRAM_ALLOWED_USER_IDS" ? !/^[1-9]\d*(\s*,\s*[1-9]\d*)*$/.test(value) : /[\s'"#]/u.test(value)))
          throw new ProfileError("Invalid credential format (value omitted).");
        content = setEnvValue(content, key, value);
      }
    }
    // Prepare shared base before creating the bot leaf so any shared path failure never leaves a half-created bot behind.
    const verifyShared = guardProfileDirectory(sharedDir, fs, true);
    guardProfileDirectory(sharedSkillsDir, fs, true);
    writeExclusiveTextFile(sharedUserPath, renderSharedUserTemplate(), verifyShared, 0o600);
    verifyParent();
    fs.mkdirSync(profile.profileDir, { mode: 0o700 }); // exclusive: never reuse an existing leaf
    const verify = guardProfileDirectory(profile.profileDir);
    for (const directory of [profile.workspace, dirname(profile.stateFile)]) { verify(); fs.mkdirSync(directory, { mode: 0o700 }); }
    verify();
    const fd = fs.openSync(profile.envFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const verifyFile = () => {
        verify();
        const a = fs.fstatSync(fd), b = fs.lstatSync(profile.envFile);
        if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.ino !== b.ino || a.dev !== b.dev)
          throw new ProfileError("Profile .env changed while creating.");
      };
      verifyFile(); fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, content); fs.fsyncSync(fd); verifyFile();
    } finally { fs.closeSync(fd); }
    const verifyWorkspace = guardProfileDirectory(profile.workspace);
    writeExclusiveTextFile(resolve(profile.workspace, "BOT.md"), renderBotTemplate(name), verifyWorkspace, 0o600);
    ctx.stdout(`[OK] Created bot: ${name}\n  Role & boundaries: ${resolve(profile.workspace, "BOT.md")}\n  Shared user profile: ${sharedUserPath}\n  wanda -p ${name} doctor\n  wanda -p ${name} install`);
    return 0;
  }
  const verify = requireProfile(profile);
  // realpath equality + ancestor lstat ensure deletion cannot escape the physical bots root.
  if (fs.realpathSync(profile.profileDir) !== resolve(fs.realpathSync(resolve(wandaHome, BOTS_DIR_NAME)), name))
    throw new ProfileError("Unsafe profile removal path.");
  let removalEnv: NodeJS.ProcessEnv | undefined;
  try { removalEnv = readProfileEnv(profile, { secrets: ctx.secrets }); } catch { /* Removal does not need readable credentials. */ }
  const installed = profileServiceInstalled(profile);
  if (installed) {
    const binding = inspectServiceEnvBinding(profile);
    if (binding !== "matches") {
      throw new ProfileError(`Installed user service for ${name} does not clearly belong to bots/${name}; refusing to uninstall an unrelated, unknown, or legacy service.`);
    }
    if (!flags.includes("--force")) throw new ProfileError(`User service installed; run wanda -p ${name} uninstall first or use --force.`);
  }
  if (!flags.includes("--yes") && !flags.includes("-y")) {
    if (!ctx.isTTY) throw new ProfileError("Non-interactive profile removal requires --yes or -y.");
    if (await askProfile(ctx, `Type ${name} to confirm removal: `) !== name) throw new ProfileError("Profile removal cancelled.");
  }
  verify();
  if (profileServiceInstalled(profile)) {
    const binding = inspectServiceEnvBinding(profile);
    if (binding !== "matches") {
      throw new ProfileError(`Installed user service for ${name} does not clearly belong to bots/${name}; refusing to uninstall an unrelated, unknown, or legacy service.`);
    }
    if (!flags.includes("--force")) throw new ProfileError("Service installation changed; uninstall first or use --force.");
    const result = await profileService("uninstall", [], ctx, profile);
    ctx.stdout(result.output);
    if (result.exitCode) return result.exitCode;
  }
  verify();
  // Custom state may live outside the profile: inspect only, never mkdir/acquire there.
  const customState = removalEnv?.STATE_FILE?.trim();
  if (customState) {
    const paths = customState.startsWith("~") ? [expandPath(customState, ctx.home)]
      : [resolve(ctx.appRoot, customState), resolve(ctx.cwd, customState)];
    for (const path of new Set(paths)) if (path !== profile.stateFile) {
      const status = inspectInstanceLock(path);
      if (status === "occupied" || status === "unknown") throw new ProfileError("Custom profile state is running or its instance lock is unsafe; data retained.");
    }
  }
  // Hold the same exclusion as foreground/daemon startup across the deletion window.
  const status = inspectInstanceLock(profile.stateFile);
  if (status === "occupied" || status === "unknown") throw new ProfileError("Profile is running or its instance lock is unsafe; data retained.");
  let removalLock: InstanceLock;
  try { removalLock = acquireInstanceLock(profile.stateFile); }
  catch { throw new ProfileError("Profile instance lock unavailable; data retained."); }
  try {
    verify(); removalLock.verify();
    fs.rmSync(profile.profileDir, { recursive: true }); // Child symlinks are removed, never followed.
  } finally { removalLock.release(); }
  ctx.stdout(`[OK] Removed profile: ${name} (external directories retained)`);
  return 0;
}
