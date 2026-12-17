// Shared authorization facts only. Each adapter authenticates its own wire identity.
export const BRAIN_TOOLS = {
  session_search: { readOnly: true, requires: "history" },
  memory_read: { readOnly: true, requires: "memory" },
  memory_list: { readOnly: true, requires: "memory" },
  memory_write: { readOnly: false, requires: "memory" },
  knowledge_search: { readOnly: true, requires: "knowledge" },
  knowledge_overview: { readOnly: true, requires: "knowledge" },
  knowledge_links: { readOnly: true, requires: "knowledge" },
  knowledge_health: { readOnly: true, requires: "knowledge" },
  knowledge_capture: { readOnly: false, requires: "knowledge" },
} as const;

export type BrainToolName = keyof typeof BRAIN_TOOLS;
export function isBrainTool(name: unknown): name is BrainToolName {
  return typeof name === "string" && Object.hasOwn(BRAIN_TOOLS, name);
}

export function brainToolEnabled(name: BrainToolName, config?: {
  mcpEnabled?: boolean; historyArchiveEnabled?: boolean; knowledgeRoot?: string;
}): boolean {
  if (config?.mcpEnabled === false) return false;
  switch (BRAIN_TOOLS[name].requires) {
    case "memory": return true;
    case "history": return config?.historyArchiveEnabled !== false;
    case "knowledge": return !!config?.knowledgeRoot;
  }
}
