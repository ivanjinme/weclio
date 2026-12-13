import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizeChildEnv, type Config } from "../config.js";
import { backendRequirements, parseSemverAtLeast } from "../version.js";
import { claudeEnvironment } from "./claude/environment.js";
import type { AgentBackendKind } from "./types.js";

const requirements = backendRequirements();
const loose = /\b(\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/;
function cli(kind: AgentBackendKind, pattern = loose) {
  const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(requirements[kind] ?? "")?.[1];
  if (!minimum) throw new Error("invalid_backend_requirement");
  const parse = (output: string) => {
    const version = pattern.exec(output.trim())?.[1];
    if (!version || !version.split("-")[0]!.split(".").map(Number).every(Number.isSafeInteger) ||
        !parseSemverAtLeast(version, minimum)) throw new Error(kind + "_version_unsupported");
    return version;
  };
  return {
    minimum, parse,
    doctorDryRun: `Check: ${kind} --version (${kind === "agy" ? "" : ">= " + minimum + "; "}deferred in doctor dry-run)`,
    binary: (config?: Config, env?: NodeJS.ProcessEnv) =>
      config?.[`${kind}Binary`] ?? (env?.[kind.toUpperCase() + "_BINARY"]?.trim() || kind),
    async checkVersion(binary: string, probe?: (binary: string) => Promise<string>) {
      try {
        if (probe) return parse(await probe(binary));
        const env = kind === "claude" ? claudeEnvironment(process.env) : sanitizeChildEnv();
        return parse((await promisify(execFile)(binary, ["--version"], { timeout: 10000, maxBuffer: 65536, env })).stdout);
      } catch { throw new Error(`${kind} version check failed; ${kind} >= ${minimum} required`); }
    },
  };
}
export const backendCli = {
  agy: cli("agy"), pi: cli("pi"),
  claude: cli("claude", /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/),
  codex: cli("codex", /^(?:codex-cli\s+)?(\d+\.\d+\.\d+)$/),
};

// A pending probe is shared too. Failed checks are retryable after an operator fixes the CLI.
const taskVersions = new Map<string, Promise<string>>();
export function checkTaskBackendVersion(kind: AgentBackendKind, binary: string): Promise<string> {
  const key = JSON.stringify([kind, binary]);
  const cached = taskVersions.get(key);
  if (cached) return cached;
  const probe = backendCli[kind].checkVersion(binary).catch(error => {
    taskVersions.delete(key);
    throw error;
  });
  taskVersions.set(key, probe);
  return probe;
}

export { quotaUsage, parseUsage, type QuotaProbe, type QuotaQuery, type UsageResult, type UsageFailureCode } from "./agy/usage.js";
