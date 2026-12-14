import { clean, fail } from "./environment.js";
import { type RenderOptions, persistentPath, validateRender } from "./render.js";

function systemdQuote(value: string, exec = false): string {
  // % specifiers apply to all these directives; $ expansion applies only to ExecStart.
  let escaped = clean(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (exec) escaped = escaped.replace(/\$/g, "$$$$");
  return '"' + escaped + '"';
}

function systemdWorkingDirectory(value: string): string {
  clean(value);
  // The unit parser trims trailing whitespace and treats a final backslash as a line continuation.
  if (/\s$/.test(value) || value.endsWith("\\")) {
    fail("WorkingDirectory must not end with whitespace or a backslash.");
  }
  // WorkingDirectory expands specifiers but treats quotes and backslashes literally.
  return value.replace(/%/g, "%%");
}

export function renderSystemdUnit(o: RenderOptions): string {
  validateRender(o);
  return `[Unit]
Description=${clean(o.description ?? "Wanda").replace(/%/g, "%%")}
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=3

[Service]
Type=simple
WorkingDirectory=${systemdWorkingDirectory(o.repoRoot)}
ExecStart=${[o.nodePath, "--env-file=" + o.envFile, o.distEntry].map(s => systemdQuote(s, true)).join(" ")}
Environment=${systemdQuote("PATH=" + persistentPath(o.path))}
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
}
