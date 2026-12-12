import { loadBrainConfig } from "../../config.js";
import { rememberSensitive } from "../../profiles.js";
import { registerSecret } from "../../logger.js";
import { type CliContext, loadCliLaunch } from "./context.js";

export function loadCliBrainConfig(ctx: CliContext, explicitEnvFile?: string) {
  const { env } = loadCliLaunch(ctx, explicitEnvFile);
  rememberSensitive(env, ctx.secrets!);
  for (const secret of ctx.secrets!) registerSecret(secret);
  const config = loadBrainConfig(env, ctx.home, { readOnly: true });
  return { env, config, options: { ...config, allowedRoots: config.allowedCwdRoots } };
}

export async function readStdinText(ctx: CliContext, limitBytes = 256 * 1024): Promise<string> {
  if (ctx.stdinText !== undefined) {
    if (Buffer.byteLength(ctx.stdinText, "utf8") > limitBytes) throw new Error("stdin_too_large");
    return ctx.stdinText;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limitBytes) throw new Error("stdin_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}
