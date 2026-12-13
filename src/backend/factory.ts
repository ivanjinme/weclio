import type { Config } from "../config.js";
import type { RuntimeBotRouting } from "../runtime-routing.js";
import type { AgentBackend, AgentBackendKind } from "./types.js";
import { createGeminiApiTransport } from "./agy/gemini-profile.js";
import { StdioTransport } from "./agy/transport.js";
import { AgyBackend } from "./agy/client.js";
import { ClaudeCodeClient } from "./claude/client.js";
import { CodexAppServerClient } from "./codex/client.js";
import { PiRpcClient } from "./pi/rpc-client.js";

// Session clients only. Probes, review sandboxes and Paseo have separate contracts.
const createClient: Record<AgentBackendKind, (config: Config, runtimeRouting: RuntimeBotRouting, env: NodeJS.ProcessEnv) => AgentBackend> = {
  agy: (config, runtimeRouting, env) => new AgyBackend(() => new StdioTransport({
    runtimeRouting, env,
    binary: config.agyBinary,
    args: ["acp", "--disable-telemetry", ...(config.processPerSession ? ["--process-per-session"] : [])],
    cwd: config.defaultCwd,
  }), config.startupTimeoutMs, config.geminiFallbackApiKey
    ? () => new AgyBackend(() => createGeminiApiTransport(config, runtimeRouting, env), config.startupTimeoutMs, undefined, config) : undefined, config),
  claude: (config, runtimeRouting, env) => new ClaudeCodeClient({
    runtimeRouting, env,
    binary: config.claudeBinary, model: config.claudeModel, effort: config.claudeEffort,
    approvalMode: config.claudeApprovalMode, permissionPolicy: config.permissionPolicy, startupTimeoutMs: config.startupTimeoutMs,
  }),
  codex: (config, runtimeRouting, env) => new CodexAppServerClient({
    runtimeRouting, env,
    binary: config.codexBinary, model: config.codexModel, effort: config.codexEffort, serviceTier: config.codexServiceTier,
    approvalMode: config.codexApprovalMode, permissionPolicy: config.permissionPolicy, startupTimeoutMs: config.startupTimeoutMs,
  }),
  pi: (config, runtimeRouting, env) => new PiRpcClient({
    runtimeRouting, env,
    binary: config.piBinary, stateFile: config.stateFile, model: config.piModel, thinking: config.piThinking,
    approvalMode: config.piApprovalMode, permissionPolicy: config.permissionPolicy, startupTimeoutMs: config.startupTimeoutMs,
  }),
};

export function createSessionClient(kind: AgentBackendKind, config: Config, routing: RuntimeBotRouting,
  env: NodeJS.ProcessEnv, provider: "subscription" | "gemini_api" = "subscription"): AgentBackend {
  if (provider === "subscription") return createClient[kind](config, routing, env);
  if (kind !== "agy" || !config.geminiFallbackApiKey) throw new Error("provider_unavailable");
  return new AgyBackend(() => createGeminiApiTransport(config, routing, env), config.startupTimeoutMs, undefined, config);
}
