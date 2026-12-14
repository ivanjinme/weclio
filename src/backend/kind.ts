export const AGENT_BACKENDS = ["agy", "pi", "codex", "claude"] as const;
export type AgentBackendKind = typeof AGENT_BACKENDS[number];
export const DEFAULT_BACKEND = "agy" satisfies AgentBackendKind;
export function isAgentBackendKind(value: unknown): value is AgentBackendKind {
  return AGENT_BACKENDS.some(kind => kind === value);
}
