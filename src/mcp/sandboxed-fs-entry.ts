import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const keys = ["WANDA_FS_POLICY", "STATE_FILE", "DEFAULT_CWD"];
export function sandboxedFsEnvironment(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => keys.includes(key)));
}
async function start() {
  const env = sandboxedFsEnvironment(process.env);
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
  const { setLogStream } = await import("../logger.js");
  setLogStream("stderr");
  const { normalizeCapabilityPolicy } = await import("../policy/capability-policy.js");
  const filesystem = normalizeCapabilityPolicy({ filesystem: JSON.parse(env.WANDA_FS_POLICY ?? "") })?.filesystem;
  if (!filesystem?.allowedRoots.length) throw new Error("invalid_policy");
  const { runSandboxedFsMcp } = await import("./sandboxed-fs-server.js");
  await runSandboxedFsMcp(process.stdin, process.stdout, { ...filesystem, stateFile: env.STATE_FILE, defaultCwd: env.DEFAULT_CWD });
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void start().catch(() => { process.stderr.write("wanda_fs_failed\n"); process.exitCode = 1; });
}
