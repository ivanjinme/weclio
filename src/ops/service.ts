import { pathToFileURL } from "node:url";
import { runService } from "../commands/service.js";

export * from "../commands/service.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runService(process.argv.slice(2)).then(result => {
    console.log(result.output); process.exitCode = result.exitCode;
  }).catch(() => { console.error("[FAIL] Operation failed (details suppressed)."); process.exitCode = 1; });
}
