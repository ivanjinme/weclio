import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { ProfileError } from "../../profiles.js";
import type { CliContext } from "./context.js";

export const DEFAULT_ENV_TEMPLATE = `TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_USER_IDS=
BOT_LOCALE=auto
DEFAULT_CWD=~/.wanda/workspace
STATE_FILE=~/.wanda/state/state.json
AGY_BINARY=agy
# Optional: KNOWLEDGE_ROOT=  (see .env.example or docs/reference.md for all options)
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
