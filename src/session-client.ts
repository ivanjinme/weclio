import type { CoreRuntimeConfig } from "./config.js";
import type { RuntimeBotRouting } from "./runtime-routing.js";
import type { AgentBackend, AgentBackendKind } from "./backend/types.js";
import { createGeminiApiTransport } from "./backend/agy/gemini-profile.js";
import { StdioTransport } from "./backend/agy/transport.js";
import { AgyBackend } from "./backend/agy/client.js";
import { ClaudeCodeClient } from "./backend/claude/client.js";
import { CodexAppServerClient } from "./backend/codex/client.js";
import { PiRpcClient } from "./backend/pi/rpc-client.js";
import { knowledgeSkillDirectories, privateAndSharedSkillPaths } from "./bridge/skills/native.js";

// Session clients only. Probes, review sandboxes and Paseo have separate contracts.
const createClient: Record<AgentBackendKind, (config: CoreRuntimeConfig, runtimeRouting: RuntimeBotRouting, env: NodeJS.ProcessEnv) => AgentBackend> = {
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
    approvalMode: config.claudeApprovalMode, startupTimeoutMs: config.startupTimeoutMs,
  }),
  codex: (config, runtimeRouting, env) => new CodexAppServerClient({
    runtimeRouting, env, resolveSkillRoots: knowledgeSkillDirectories,
    binary: config.codexBinary, model: config.codexModel, effort: config.codexEffort, serviceTier: config.codexServiceTier,
    approvalMode: config.codexApprovalMode, startupTimeoutMs: config.startupTimeoutMs,
  }),
  pi: (config, runtimeRouting, env) => new PiRpcClient({
    runtimeRouting, env, resolveSkillPaths: privateAndSharedSkillPaths,
    binary: config.piBinary, stateFile: config.stateFile, model: config.piModel, thinking: config.piThinking,
    approvalMode: config.piApprovalMode, startupTimeoutMs: config.startupTimeoutMs,
  }),
};

export function createSessionClient(kind: AgentBackendKind, config: CoreRuntimeConfig, routing: RuntimeBotRouting,
  env: NodeJS.ProcessEnv): AgentBackend {
  return createClient[kind](config, routing, env);
}
