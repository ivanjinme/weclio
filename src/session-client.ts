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
  agy: (config, runtimeRouting, env) => {
    const { agyBinary, processPerSession, defaultCwd, stateFile, knowledgeRoot, startupTimeoutMs, geminiFallbackApiKey,
      geminiFallbackModel, geminiFallbackEffort, cancelTimeoutMs, stallRecoveryEnabled, stallTimeoutMs, stallMaxRetries } = config;
    const recovery = { cancelTimeoutMs, stallRecoveryEnabled, stallTimeoutMs, stallMaxRetries };
    const createApi = geminiFallbackApiKey ? () => new AgyBackend(() => createGeminiApiTransport({
      agyBinary, processPerSession, defaultCwd, stateFile, knowledgeRoot, geminiFallbackApiKey,
    }, runtimeRouting, env), startupTimeoutMs, undefined, recovery) : undefined;
    return new AgyBackend(() => new StdioTransport({
      runtimeRouting, env, binary: agyBinary, cwd: defaultCwd,
      args: ["acp", "--disable-telemetry", ...(processPerSession ? ["--process-per-session"] : [])],
    }), startupTimeoutMs, createApi, { ...recovery, geminiFallbackModel, geminiFallbackEffort });
  },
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
