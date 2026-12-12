import { type CliContext } from "./context.js";
import { loadCliBrainConfig } from "./brain.js";

export async function runMemoryCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const { parseMemoryArgs, formatMemoryResult, MEMORY_USAGE } = await import("../../bridge/memory/cli.js");
  if (help) { ctx.stdout(MEMORY_USAGE); return 0; }
  let parsed;
  try { parsed = parseMemoryArgs(args); }
  catch { ctx.stderr(MEMORY_USAGE); return 1; }
  try {
    const { options } = loadCliBrainConfig(ctx, parsed.envFile);
    const { memoryRead, memoryWrite, memoryRestore } = await import("../../bridge/memory/store.js");
    let result;
    if (parsed.action === "read") result = memoryRead(options, parsed.topic);
    else if (parsed.action === "write") result = memoryWrite(options, parsed.input);
    else if (parsed.action === "topics") {
      const { listTopicMemories } = await import("../../bridge/memory/topics.js");
      const listed = listTopicMemories(options);
      result = { kind: "ok" as const, ...listed };
    } else if (parsed.action === "backups") {
      const { listMemoryBackups } = await import("../../bridge/memory/backups.js");
      result = listMemoryBackups(options, parsed.topic);
    } else {
      result = memoryRestore(options, parsed.backupId, parsed.yes);
    }
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatMemoryResult(result));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Memory configuration/read/write failed (details omitted)."); return 1; }
}
