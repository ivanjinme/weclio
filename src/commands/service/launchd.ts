import { clean } from "./environment.js";
import { type RenderOptions, persistentPath, validateRender } from "./render.js";

function xml(value: string): string {
  return clean(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}
export function renderLaunchdPlist(o: RenderOptions): string {
  validateRender(o);
  const entry = (key: string, value: string) => `  <key>${key}</key><string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entry("Label", o.label)}
  <key>ProgramArguments</key>
  <array>
${[o.nodePath, "--env-file=" + o.envFile, o.distEntry].map(s => `    <string>${xml(s)}</string>`).join("\n")}
  </array>
${entry("WorkingDirectory", o.repoRoot)}
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(persistentPath(o.path))}</string></dict>
${entry("StandardOutPath", o.logFile)}
${entry("StandardErrorPath", o.logFile)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>15</integer>
</dict>
</plist>
`;
}
