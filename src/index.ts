import { pathToFileURL } from "node:url";
import { main } from "./app.js";
import { log } from "./logger.js";

export { main, checkAgyVersion, parseSupportedVersion, runGuardedRuntime, runBotLifecycle,
  type BotLifecycleDeps, type GuardedRuntimeOptions, type RuntimeHooks } from "./app.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().then(code => { process.exitCode = code; }).catch(() => { log("startup_failed"); process.exitCode = 1; });
}
