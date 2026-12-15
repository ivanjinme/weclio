import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { argumentsFor, flag, value } from "../../core/args.js";
import { optionalStat, writeFileAtomic, readBoundedFile } from "../../core/safe-fs.js";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { ProfileError, guardProfileDirectory, readProfileEnv } from "../../profiles.js";
import { launchPath, resolveWandaHome } from "../../env-file.js";
import { type CliContext } from "./context.js";

export const DEFAULT_ENV_TEMPLATE = `TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_USER_IDS=
BOT_LOCALE=auto
DEFAULT_CWD=~/.wanda/workspace
STATE_FILE=~/.wanda/state/state.json
AGY_BINARY=agy
# Optional: KNOWLEDGE_ROOT=  (see docs/reference.md for all options)
`;

export function setEnvValue(template: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  return pattern.test(template) ? template.replace(pattern, () => line) : template.trimEnd() + "\n" + line + "\n";
}

// Shared by profile creation and init; preserve spaces/# and refuse dotenv injection.
export function quoteEnvPath(value: string): string {
  if (/[\r\n\x00'"]/u.test(value)) throw new ProfileError("Unsupported characters in profile path.");
  return /[\s#]/u.test(value) ? `'${value}'` : value;
}

export async function askProfile(ctx: CliContext, question: string, secret = false): Promise<string> {
  if (ctx.prompt) return ctx.prompt(question);
  if (!secret) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(question); } finally { rl.close(); }
  }
  // readline's terminal mode owns raw input; its echo output goes only to a sink.
  ctx.stderr(question);
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: sink, terminal: true });
  try { return await rl.question(""); } finally { rl.close(); sink.end(); ctx.stderr(""); }
}

function writeSecretEnvFile(target: string, content: string, expectedStat: fs.Stats | null): void {
  const verify = guardProfileDirectory(dirname(target), fs, true);
  if (writeFileAtomic(target, content, { expectedStat, beforePublish: verify }).uncertain)
    throw new ProfileError("Published .env but directory sync failed. Inspect before retrying.");
}

export async function runInit(args: string[], ctx: CliContext): Promise<number> {
  let parsed;
  try { parsed = argumentsFor(args, { force: flag, "env-file": value, "non-interactive": { ...flag, short: "y" } }); }
  catch { ctx.stderr("[FAIL] Usage: wanda init [--force] [-y] [--env-file <path>]"); return 1; }
  const { force, "env-file": explicitEnv } = parsed.values;
  const nonInteractive = !ctx.isTTY || parsed.values["non-interactive"];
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

  const ask = async (key: "TELEGRAM_BOT_TOKEN" | "TELEGRAM_ALLOWED_USER_IDS") => {
    const token = key === "TELEGRAM_BOT_TOKEN";
    const raw = await askProfile(ctx, token ? "Telegram Bot Token (from @BotFather, leave blank to fill later): "
      : "Allowed Telegram User ID(s), comma-separated (leave blank to fill later): ", true);
    const value = raw.trim();
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(raw) || value && (token ? /[\s'"#]/u.test(value) : !/^[1-9]\d*(\s*,\s*[1-9]\d*)*$/.test(value)))
      throw new ProfileError("Invalid credential format (value omitted).");
    return value;
  };
  const exists = optionalStat(envFile) ?? null;
  if (exists && (!exists.isFile() || exists.nlink !== 1)) throw new ProfileError("Refusing to write to a symlink, hardlink or non-file .env path.");
  if (exists && !force) {
    if (ctx.profile) readProfileEnv(ctx.profile, { secrets: ctx.secrets });
    const existing = new TextDecoder("utf8", { fatal: true }).decode(readBoundedFile(envFile, 128 * 1024, { singleLink: true, noFollow: true, rejectBinary: true }).data);
    const parsed = parseEnv(existing);
    const missingToken = !parsed.TELEGRAM_BOT_TOKEN?.trim();
    const missingUsers = !parsed.TELEGRAM_ALLOWED_USER_IDS?.trim();
    if (nonInteractive || (!missingToken && !missingUsers)) {
      ctx.stdout(`[OK] Workspace ready: ${workspace}`);
      ctx.stdout(`[OK] State directory ready: ${stateDir}`);
      ctx.stdout(`[OK] Existing .env kept: ${envFile} (pass --force to recreate)`);
      return 0;
    }
    let updated = existing;
    if (missingToken) {
      const token = await ask("TELEGRAM_BOT_TOKEN");
      if (token) updated = setEnvValue(updated, "TELEGRAM_BOT_TOKEN", token);
    }
    if (missingUsers) {
      const userIds = await ask("TELEGRAM_ALLOWED_USER_IDS");
      if (userIds) updated = setEnvValue(updated, "TELEGRAM_ALLOWED_USER_IDS", userIds);
    }
    if (updated !== existing) {
      writeSecretEnvFile(envFile, updated, exists);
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
    const token = await ask("TELEGRAM_BOT_TOKEN");
    const userIds = await ask("TELEGRAM_ALLOWED_USER_IDS");
    if (token) content = setEnvValue(content, "TELEGRAM_BOT_TOKEN", token);
    if (userIds) content = setEnvValue(content, "TELEGRAM_ALLOWED_USER_IDS", userIds);
  }

  writeSecretEnvFile(envFile, content, exists);
  ctx.stdout(`[OK] Initialized Wanda home: ${wandaHome}`);
  ctx.stdout(`[OK] Created .env (0600): ${envFile}`);
  ctx.stdout("Next steps:");
  ctx.stdout(`  1. Edit ${envFile} to set TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS (if not already set)`);
  ctx.stdout(`  2. Run: ${nextCommand} doctor`);
  ctx.stdout(`  3. Run: ${nextCommand} install`);
  return 0;
}
