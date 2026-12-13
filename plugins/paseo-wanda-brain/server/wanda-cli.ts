import { execFile } from "node:child_process";
import type { ResolvedProviderBinding } from "./config.js";

const allowed = new Set("PATH HOME USER LOGNAME SHELL LANG LC_ALL LC_CTYPE TZ TMPDIR TEMP TMP XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR SYSTEMROOT COMSPEC PATHEXT APPDATA LOCALAPPDATA USERPROFILE HOMEDRIVE HOMEPATH".split(" "));
export interface BrainMcpSpec { name: string; type: "stdio"; command: string; args: string[]; env: Record<string, string> }
export interface BrainContextPayload {
  profile: string; defaultCwd: string; historyArchiveEnabled: boolean; mcpEnabled: boolean;
  proxySource: string; instructions: string; mcpServer: BrainMcpSpec | null;
}
export interface HistoryAppendRequest {
  role: "user" | "assistant"; kind: "message" | "partial"; origin?: "interactive"; chatKey?: string;
  sessionId: string; cwd: string; expectedDefaultCwd?: string; text: string; idempotencyKey: string;
}
export interface HistoryAppendResponse {
  kind: "ok" | "error";
  status: "appended" | "duplicate" | "disabled" | "empty" | "failed" | "target_mismatch";
  id?: string;
}


export interface WandaCliRunner {
  fetchBrainContext(binding: ResolvedProviderBinding, cwd: string, signal?: AbortSignal): Promise<BrainContextPayload>;
  appendHistory(binding: ResolvedProviderBinding, payload: HistoryAppendRequest, signal?: AbortSignal): Promise<HistoryAppendResponse>;
}
export function buildChildEnv(binding: ResolvedProviderBinding, base: NodeJS.ProcessEnv = process.env) {
  return { ...Object.fromEntries(Object.entries(base).filter(([key]) => allowed.has(key))), WANDA_HOME: binding.wandaHome } as NodeJS.ProcessEnv;
}
export function buildSelectorArgs(binding: ResolvedProviderBinding) {
  return binding.envFile ? { prefix: [], suffix: ["--env-file", binding.envFile] } : { prefix: ["-p", binding.profile ?? "default"], suffix: [] };
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function run(binding: ResolvedProviderBinding, args: string[], signal?: AbortSignal, input?: HistoryAppendRequest) {
  const { prefix, suffix } = buildSelectorArgs(binding);
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = execFile(binding.wandaBinary, [...prefix, ...args, "--json", ...suffix], {
      env: buildChildEnv(binding), timeout: 10_000, maxBuffer: 512 * 1024, signal, killSignal: "SIGKILL", encoding: "utf8",
    }, (error, stdout) => {
      try {
        const value: unknown = JSON.parse(stdout);
        if (object(value) && (!error || (input && value.status === "target_mismatch" && typeof error.code === "number"))) return resolve(value);
      } catch { /* Do not expose raw stderr, argv or JSON. */ }
      reject(new Error("wanda_cli_failed"));
    });
    child.stdin?.on("error", () => reject(new Error("wanda_stdin_failed"))).end(input ? JSON.stringify(input) : undefined);
  });
}
export const defaultWandaCliRunner: WandaCliRunner = {
  async fetchBrainContext(binding, cwd, signal) {
    const raw = await run(binding, ["brain-context", "--cwd", cwd], signal);
    if (typeof raw.profile !== "string" || typeof raw.defaultCwd !== "string" || typeof raw.historyArchiveEnabled !== "boolean" ||
        typeof raw.mcpEnabled !== "boolean" || typeof raw.proxySource !== "string" || typeof raw.instructions !== "string")
      throw new Error("invalid_brain_context_shape");
    if (binding.profile && raw.profile !== binding.profile) throw new Error("brain_profile_mismatch");
    const m = raw.mcpServer;
    if (m != null && (!object(m) || m.type !== "stdio" || typeof m.name !== "string" || !m.name ||
        typeof m.command !== "string" || !m.command || !Array.isArray(m.args) || m.args.some(a => typeof a !== "string") ||
        !object(m.env) || Object.values(m.env).some(v => typeof v !== "string"))) throw new Error("invalid_mcp_spec");
    return { ...raw, mcpServer: m ?? null } as unknown as BrainContextPayload;
  },
  async appendHistory(binding, payload, signal) {
    const raw = await run(binding, ["history", "append", "--stdin"], signal, payload);
    if ((raw.kind !== "ok" && raw.kind !== "error") || typeof raw.status !== "string" ||
        !["appended", "duplicate", "disabled", "empty", "failed", "target_mismatch"].includes(raw.status))
      throw new Error("invalid_history_append_shape");
    return raw as unknown as HistoryAppendResponse;
  },
};
