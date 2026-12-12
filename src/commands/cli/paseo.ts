import { ProfileError } from "../../profiles.js";
import { resolveWandaHome } from "../../env-file.js";
import { type CliContext, profileDeps } from "./context.js";

export async function runPaseoCli(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const { parsePaseoArgs, runPaseoCommand, formatPaseoResult, PASEO_USAGE } = await import("../paseo.js");
  if (!args.length || help) {
    ctx.stdout(PASEO_USAGE);
    return 0;
  }
  let parsed;
  try { parsed = parsePaseoArgs(args); }
  catch { ctx.stderr(PASEO_USAGE); return 1; }
  try {
    const result = runPaseoCommand(parsed, {
      home: ctx.home,
      appRoot: ctx.appRoot,
      env: ctx.env,
      platform: profileDeps(ctx).platform,
      wandaHome: resolveWandaHome(ctx.env, ctx.home),
      selectedProfile: ctx.profile,
      wandaBinary: ctx.wandaBinary,
      execPaseo: ctx.execPaseo,
    });
    if (parsed.json) ctx.jsonOutput!(JSON.stringify(result));
    else ctx.stdout(formatPaseoResult(result));
    return result.exitCode;
  } catch (error) {
    if (error instanceof ProfileError) {
      ctx.stderr(`[FAIL] ${error.message}`);
      return 1;
    }
    ctx.stderr("[FAIL] Paseo configuration sync failed (details omitted).");
    return 1;
  }
}
