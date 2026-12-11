import type { AssistantMessage, ToolResultMessage } from "./types.ts";

export type ChatProcessCategory = "analysis" | "read" | "readImage" | "search" | "write" | "edit" | "commands" | "code"
  | "webSearch" | "webFetch" | "subagents" | "plan" | "questions" | "tools";

export interface ChatProcessStep {
  id: string;
  category: ChatProcessCategory;
  detail?: string;
  status?: "running" | "failed" | "stopped";
}

export function chatToolCategory(name: string): ChatProcessCategory {
  if (name === "read") return "read";
  if (name === "read_image") return "readImage";
  if (["find", "grep", "glob", "ls"].includes(name) || name.endsWith("_inspect") || name.endsWith("inspect")) return "search";
  if (name === "write") return "write";
  if (["edit", "apply_patch", "str_replace_editor"].includes(name)) return "edit";
  if (["bash", "powershell", "pwsh", "exec_command", "write_stdin"].includes(name) || name.startsWith("terminal_")) return "commands";
  if (["codemode", "run_code", "cua_run_code"].includes(name)) return "code";
  if (name === "web_search") return "webSearch";
  if (name === "web_fetch") return "webFetch";
  if (name === "subagent" || name.startsWith("subagent_")) return "subagents";
  if (["todo_write", "create_goal", "update_goal", "get_goal"].includes(name)) return "plan";
  if (["ask_user_question", "request_user_input"].includes(name)) return "questions";
  return "tools";
}

function fileName(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/\/+$/, "").split("/").at(-1) || filePath;
}

function shortLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return;
  const clean = value.trim().replace(/\s+/g, " ");
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean || undefined;
}

function toolStep(id: string, name: string, args: Record<string, unknown> = {}): ChatProcessStep {
  const category = chatToolCategory(name);
  const target = args.path ?? args.file_path;
  // 摘要不读取命令正文、代码、工具输出或完整文件路径。
  const detail = ["read", "readImage", "search", "write", "edit"].includes(category) && typeof target === "string"
    ? shortLabel(fileName(target)) : category === "tools" ? shortLabel(name) : shortLabel(args.description);
  return { id: `tool:${id}`, category, ...(detail ? { detail } : {}) };
}

export function chatAssistantProcess(message: AssistantMessage, index: number, results?: ReadonlyMap<string, ToolResultMessage>) {
  const analysis = message.content.some((block) => block.type === "thinking" && (block.deferred || block.thinking.trim()))
    ? { id: `analysis:${index}`, category: "analysis" as const } : undefined;
  const tools: ChatProcessStep[] = [];
  const roots = new Set<string>();
  for (const block of message.content) {
    if (block.type !== "toolCall" || roots.has(block.toolCallId)) continue;
    roots.add(block.toolCallId);
    const root = toolStep(block.toolCallId, block.toolName, block.input);
    const result = results?.get(block.toolCallId);
    if (result?.isError) root.status = "failed";
    else if (!result && message.stopReason === "aborted") root.status = "stopped";
    // 程序调用内部的子调用保留在轨迹里；对话过程组只列根调用，与 DSH 的成员规则一致。
    tools.push(root);
  }
  return { analysis, tools };
}

export function uniqueChatProcessSteps(steps: readonly ChatProcessStep[]): ChatProcessStep[] {
  const seen = new Set<string>();
  return steps.filter(({ id }) => !seen.has(id) && seen.add(id));
}

export function liveChatProcess(
  steps: readonly ChatProcessStep[],
  draft: AssistantMessage | null,
  draftIndex: number,
  tools: readonly { id: string; name: string }[],
  pendingResultIds?: ReadonlySet<string>,
) {
  const draftParts = draft ? chatAssistantProcess(draft, draftIndex) : undefined;
  const known = uniqueChatProcessSteps([...steps, ...(draftParts?.analysis ? [draftParts.analysis] : []), ...(draftParts?.tools ?? [])]);
  const toolById = new Map(tools.map((tool) => [`tool:${tool.id}`, tool]));
  const activeAnalysis = tools.length === 0 && draft?.content.at(-1)?.type === "thinking" ? draftParts?.analysis : undefined;
  const liveSteps = known.map((step): ChatProcessStep => {
    if (step.category === "analysis") return step === activeAnalysis ? { ...step, status: "running" } : step;
    const awaitingResult = pendingResultIds?.has(step.id.slice("tool:".length)) === true;
    if (!toolById.delete(step.id) || step.status) {
      return awaitingResult ? { ...step, status: "running" } : step;
    }
    return { ...step, status: "running" };
  });
  for (const tool of toolById.values()) liveSteps.push({ ...toolStep(tool.id, tool.name), status: "running" });
  const fallback = draftParts?.tools.findLast((step) => step.status === undefined);
  const current = liveSteps.findLast((step) => step.status === "running" && step.category !== "analysis") ?? fallback;
  const currentIndex = current === undefined ? -1 : liveSteps.findIndex((step) => step.id === current.id);
  if (currentIndex >= 0 && liveSteps[currentIndex]?.status === undefined) {
    liveSteps[currentIndex] = { ...liveSteps[currentIndex], status: "running" };
  }
  const live = current ? { category: current.category, detail: current.detail }
    : { category: "analysis" as const, detail: undefined };
  return { steps: liveSteps, live };
}
