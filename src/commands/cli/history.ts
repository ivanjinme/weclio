import { canonicalPath } from "../../path-utils.js";
import { setLogStream } from "../../logger.js";
import { type CliContext } from "./context.js";
import { loadCliBrainConfig, readStdinText } from "./brain.js";

export async function runHistoryCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const {
    parseHistoryArgs, parseHistoryAppendArgs, parseHistoryAppendPayload,
    formatHistoryResult, HISTORY_USAGE,
  } = await import("../../bridge/memory/history-cli.js");
  if (help) { ctx.stdout(HISTORY_USAGE); return 0; }
  if (args[0] === "index") {
    try {
      const rest = args.slice(1), force = rest.includes("--rebuild");
      if (force) rest.splice(rest.indexOf("--rebuild"), 1);
      if (rest.length && (rest.length !== 2 || rest[0] !== "--env-file" || !rest[1] || rest[1].startsWith("--"))) throw new Error();
      const { options } = loadCliBrainConfig(ctx, rest[1]);
      const { syncHistoryIndex } = await import("../../bridge/memory/history-index.js");
      if (!syncHistoryIndex(options, force)) throw new Error();
      ctx.stdout("History index updated.");
      return 0;
    } catch { ctx.stderr("History index maintenance unavailable (details omitted)."); return 1; }
  }
  if (args[0] === "append") {
    setLogStream("stderr");
    let appendArgs;
    try { appendArgs = parseHistoryAppendArgs(args); }
    catch { ctx.stderr(HISTORY_USAGE); return 1; }
    try {
      const raw = await readStdinText(ctx, 512 * 1024);
      const payload = parseHistoryAppendPayload(raw);
      const { config, options } = loadCliBrainConfig(ctx, appendArgs.envFile);
      if (payload.expectedDefaultCwd && canonicalPath(config.defaultCwd) !== payload.expectedDefaultCwd) {
        const out = { kind: "error", status: "target_mismatch" };
        if (appendArgs.json) ctx.jsonOutput!(JSON.stringify(out));
        else ctx.stderr("History append skipped: target brain directory mismatch.");
        return 1;
      }
      const { appendHistoryChecked } = await import("../../bridge/memory/history.js");
      const result = appendHistoryChecked(options, {
        role: payload.role,
        kind: payload.kind,
        origin: payload.origin,
        chatKey: payload.chatKey ?? config.proxySource,
        sessionId: payload.sessionId,
        cwd: payload.cwd,
        text: payload.text,
        idempotencyKey: payload.idempotencyKey,
      });
      const out = { kind: result.status === "failed" ? "error" : "ok", ...result };
      if (appendArgs.json) ctx.jsonOutput!(JSON.stringify(out));
      else ctx.stdout(`History append: ${result.status}`);
      return result.status === "failed" ? 1 : 0;
    } catch { ctx.stderr("History append failed (details omitted)."); return 1; }
  }
  let parsed;
  try { parsed = parseHistoryArgs(args); }
  catch { ctx.stderr(HISTORY_USAGE); return 1; }
  try {
    const { options } = loadCliBrainConfig(ctx, parsed.envFile);
    const { queryHistory } = await import("../../bridge/memory/history-query.js");
    const result = queryHistory(options, parsed.input);
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatHistoryResult(result));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("History configuration/read failed (details omitted)."); return 1; }
}
