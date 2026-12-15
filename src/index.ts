import { pathToFileURL } from "node:url";
import { main } from "./app.js";
import { extractSafeErrorCode, log } from "./logger.js";

export { main, checkAgyVersion, parseSupportedVersion, runGuardedRuntime, runBotLifecycle,
  type BotLifecycleDeps, type GuardedRuntimeOptions, type RuntimeHooks } from "./app.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().then(code => { process.exitCode = code; }).catch(error => {
    log("startup_failed", { code: extractSafeErrorCode(error) });
    process.exitCode = 1;
  });
}
