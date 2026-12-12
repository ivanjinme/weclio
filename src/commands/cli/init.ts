import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { ProfileError, guardProfileDirectory, readProfileEnv } from "../../profiles.js";
import { launchPath, resolveWandaHome } from "../../env-file.js";
import { type CliContext } from "./context.js";
import { DEFAULT_ENV_TEMPLATE, setEnvValue, quoteEnvPath, askProfile } from "./setup.js";

function writeSecretEnvFile(target: string, content: string, force: boolean): void {
  const verify = guardProfileDirectory(dirname(target), fs, true);
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new ProfileError("Refusing to write to a symlink, hardlink or non-file .env path.");
    if (!force) throw new Error(`.env already exists at ${target} (use --force to overwrite).`);
  }
  verify();
  const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | (force ? 0 : fs.constants.O_EXCL), 0o600);
  try {
    verify();
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new ProfileError("Unsafe .env file.");
    fs.ftruncateSync(fd, 0);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export async function runInit(args: string[], ctx: CliContext): Promise<number> {
  let explicitEnv: string | undefined;
  let force = false;
  let nonInteractive = !ctx.isTTY;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--force") { force = true; continue; }
    if (arg === "--non-interactive" || arg === "-y") { nonInteractive = true; continue; }
    if (arg === "--env-file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) { ctx.stderr("[FAIL] Missing --env-file path."); return 1; }
      explicitEnv = value;
      continue;
    }
    ctx.stderr(`[FAIL] Unknown option for init: ${arg}`);
    return 1;
  }
  const nextCommand = ctx.profile && ctx.profile.name !== "default" ? `wanda -p ${ctx.profile.name}` : "wanda";
  const wandaHome = resolveWandaHome(ctx.env, ctx.home);
  const workspace = ctx.profile?.workspace ?? resolve(wandaHome, "workspace");
  const stateDir = ctx.profile ? dirname(ctx.profile.stateFile) : resolve(wandaHome, "state");
  const selectedEnv = explicitEnv ?? ctx.env.WANDA_ENV_FILE?.trim();
  const envFile = ctx.profile?.envFile ?? (selectedEnv ? launchPath(selectedEnv, ctx.cwd, ctx.home) : resolve(wandaHome, ".env"));
  if (ctx.profile) {
    guardProfileDirectory(ctx.profile.profileDir, fs, true);
    guardProfileDirectory(workspace, fs, true);
    guardProfileDirectory(stateDir, fs, true);
  }

  fs.mkdirSync(wandaHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const exists = fs.existsSync(envFile);
  if (exists && !force) {
    if (ctx.profile) readProfileEnv(ctx.profile, { secrets: ctx.secrets });
    const existing = fs.readFileSync(envFile, "utf8");
    const parsed = parseEnv(existing);
    const missingToken = !parsed.TELEGRAM_BOT_TOKEN?.trim();
    const missingUsers = !parsed.TELEGRAM_ALLOWED_USER_IDS?.trim();
    if (nonInteractive || (!missingToken && !missingUsers)) {
      ctx.stdout(`[OK] Workspace ready: ${workspace}`);
      ctx.stdout(`[OK] State directory ready: ${stateDir}`);
      ctx.stdout(`[OK] Existing .env kept: ${envFile} (pass --force to recreate)`);
      return 0;
    }
    const ask = (question: string) => askProfile(ctx, question, true);
    let updated = existing;
    if (missingToken) {
      const token = (await ask("Telegram Bot Token (from @BotFather, leave blank to fill later): ")).trim();
      if (token) updated = setEnvValue(updated, "TELEGRAM_BOT_TOKEN", token);
    }
    if (missingUsers) {
      const userIds = (await ask("Allowed Telegram User ID(s), comma-separated (leave blank to fill later): ")).trim();
      if (userIds) updated = setEnvValue(updated, "TELEGRAM_ALLOWED_USER_IDS", userIds);
    }
    if (updated !== existing) {
      writeSecretEnvFile(envFile, updated, true);
      ctx.stdout(`[OK] Updated .env (0600): ${envFile}`);
    } else {
      ctx.stdout(`[OK] Existing .env kept: ${envFile}`);
    }
    ctx.stdout("Next steps:");
    ctx.stdout(`  1. Run: ${nextCommand} doctor`);
    ctx.stdout(`  2. Run: ${nextCommand} install`);
    return 0;
  }

  let content = DEFAULT_ENV_TEMPLATE;
  if (ctx.profile || wandaHome !== resolve(ctx.home, ".wanda")) {
    content = setEnvValue(content, "DEFAULT_CWD", quoteEnvPath(workspace));
    content = setEnvValue(content, "STATE_FILE", quoteEnvPath(resolve(stateDir, "state.json")));
  }

  if (!nonInteractive) {
    const ask = (question: string) => askProfile(ctx, question, true);
    const token = (await ask("Telegram Bot Token (from @BotFather, leave blank to fill later): ")).trim();
    const userIds = (await ask("Allowed Telegram User ID(s), comma-separated (leave blank to fill later): ")).trim();
    if (token) content = setEnvValue(content, "TELEGRAM_BOT_TOKEN", token);
    if (userIds) content = setEnvValue(content, "TELEGRAM_ALLOWED_USER_IDS", userIds);
  }

  writeSecretEnvFile(envFile, content, force);
  ctx.stdout(`[OK] Initialized Wanda home: ${wandaHome}`);
  ctx.stdout(`[OK] Created .env (0600): ${envFile}`);
  ctx.stdout("Next steps:");
  ctx.stdout(`  1. Edit ${envFile} to set TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS (if not already set)`);
  ctx.stdout(`  2. Run: ${nextCommand} doctor`);
  ctx.stdout(`  3. Run: ${nextCommand} install`);
  return 0;
}
