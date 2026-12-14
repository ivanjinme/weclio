import { z } from "zod";
import { isPlainObject } from "../../core/values.js";
import { redact } from "../../logger.js";
import type { TypedFrame } from "../jsonl.js";
import { BackendRpcError, type AcpConfigOption, type ModelSelection, type ModelSelectionInput,
  type NativeModel, type PromptContentBlock, type SessionUpdate } from "../types.js";
import { APPROVAL_MODES, INTERNAL_MODE_COMMAND, type ApprovalMode } from "./extension.js";

const number = z.number().finite().nonnegative();
const modelSchema = z.object({ provider: z.string().min(1), id: z.string().min(1), name: z.string(), contextWindow: number.optional() });
export const stateSchema = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), model: modelSchema.optional(), thinkingLevel: z.string() });
export const levelsSchema = z.object({ levels: z.array(z.string()).max(32) });
export const statsSchema = z.object({ sessionFile: z.string().optional(), sessionId: z.string(),
  userMessages: number, assistantMessages: number, toolCalls: number, toolResults: number, totalMessages: number,
  tokens: z.object({ input: number, output: number, cacheRead: number, cacheWrite: number, total: number }), cost: number,
  contextUsage: z.object({ tokens: number.nullable(), contextWindow: number, percent: number.nullable() }).optional(),
});
export const modelsSchema = z.object({ models: z.array(modelSchema).max(4096) });
export const commandsSchema = z.object({ commands: z.array(z.object({ name: z.string(), description: z.string().optional() })).max(4096) });
export const compactSchema = z.object({ summary: z.string().optional(), tokensBefore: number.optional(), estimatedTokensAfter: number.optional() });
export type PiState = z.infer<typeof stateSchema>;
export type PiModel = z.infer<typeof modelSchema>;
export const record = (v: unknown): Record<string, unknown> => isPlainObject(v) ? v : {};

const singleLine = (value: string, max: number): string => {
  const cleaned = redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return cleaned.length > max ? cleaned.slice(0, max - 1) + "…" : cleaned;
};
const shortPath = (value: string): string => {
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return singleLine(parts.length > 2 ? parts.slice(-2).join("/") : value, 60);
};
export function formatPiToolTitle(toolName: string, args: unknown): string {
  const input = record(args);
  const str = (key: string) => typeof input[key] === "string" && input[key].trim() ? input[key] as string : undefined;
  if (toolName === "bash" || toolName === "powershell") {
    const command = str("command");
    if (command) {
      const first = command.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? command;
      const preview = singleLine(first, 64);
      if (preview) return `${toolName}: ${preview}`;
    }
  } else if (toolName === "read" || toolName === "write" || toolName === "edit") {
    const path = str("path") ?? str("file_path");
    if (path) {
      const preview = shortPath(path);
      if (preview) return `${toolName}: ${preview}`;
    }
  } else if (toolName === "grep" || toolName === "find") {
    const pattern = str("pattern") ?? str("query");
    const path = str("path");
    if (pattern) return `${toolName}: ${singleLine(pattern, 48)}${path ? " (" + shortPath(path) + ")" : ""}`;
    if (path) return `${toolName}: ${shortPath(path)}`;
  } else if (toolName === "ls") {
    const path = str("path");
    if (path) return `ls: ${shortPath(path)}`;
  } else if (toolName.startsWith("mcp__wanda_brain__")) {
    const sub = toolName.slice("mcp__wanda_brain__".length);
    const query = str("query");
    return query ? `wanda-brain: ${sub} (${singleLine(query, 40)})` : `wanda-brain: ${sub}`;
  } else if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const split = rest.indexOf("__");
    if (split > 0 && split < rest.length - 2) return `${rest.slice(0, split)}: ${rest.slice(split + 2)}`;
  }
  return toolName;
}

export function commandUpdate(commands: z.infer<typeof commandsSchema>["commands"]): SessionUpdate {
  return { sessionUpdate: "available_commands_update", availableCommands: commands
    .filter(c => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(c.name) && c.name !== INTERNAL_MODE_COMMAND)
    .map(c => ({ name: c.name, ...(c.description ? { description: redact(c.description).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 120) } : {}) })) };
}

export function eventUpdate(frame: TypedFrame, tools: Map<string, { name: string; title: string }>): SessionUpdate | undefined {
  if (frame.type === "message_update") {
    const event = record(frame.assistantMessageEvent);
    if ((event.type === "text_delta" || event.type === "thinking_delta") && typeof event.delta === "string")
      return { sessionUpdate: event.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text: event.delta } };
  } else if (frame.type === "tool_execution_start" && typeof frame.toolCallId === "string" && typeof frame.toolName === "string") {
    const title = formatPiToolTitle(frame.toolName, frame.args);
    tools.set(frame.toolCallId, { name: frame.toolName, title });
    return { sessionUpdate: "tool_call", toolCallId: frame.toolCallId, title, name: frame.toolName, status: "in_progress", rawInput: frame.args };
  } else if (frame.type === "tool_execution_end" && typeof frame.toolCallId === "string") {
    const tracked = tools.get(frame.toolCallId);
    const name = typeof frame.toolName === "string" ? frame.toolName : tracked?.name;
    tools.delete(frame.toolCallId);
    return { sessionUpdate: "tool_call_update", toolCallId: frame.toolCallId, title: tracked?.title ?? name, name, status: frame.isError ? "failed" : "completed" };
  } else if (frame.type === "tool_execution_start" || frame.type === "tool_execution_end") {
    // Malformed identity still counts as tool activity for replay safety.
    return { sessionUpdate: "tool_call" };
  }
}

export function assistantResult(frame: TypedFrame) {
  const message = record(frame.message);
  if (message.role !== "assistant") return;
  const { input, output, cacheRead, cacheWrite } = record(message.usage);
  const values = [input, output, cacheRead, cacheWrite];
  const used = values.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)
    ? (values as number[]).reduce((a, b) => a + b, 0) : undefined;
  return { aborted: message.stopReason === "aborted",
    failure: message.stopReason === "error" ? BackendRpcError.from(-32000, typeof message.errorMessage === "string" ? message.errorMessage : "") : undefined,
    used, usage: used === undefined ? undefined : { input, output, cacheRead, cacheWrite } };
}

const modelValue = (m: NativeModel) => m.provider + "/" + m.id;

// Both fields may contain '/'. Never infer a wire identity by splitting a display value.
export function nativeModel(models: readonly NativeModel[], value: string) {
  const match = models.find(m => modelValue(m) === value);
  if (match && models.some(m => m.provider !== match.provider && modelValue(m) === value)) return;
  return match;
}

export function resolveModelSelection(current: NativeModel | undefined, available: readonly NativeModel[],
  { inheritedModel, requestedModel }: ModelSelectionInput): ModelSelection | undefined {
  const inherited = inheritedModel && nativeModel(available, inheritedModel);
  const provider = inherited ? inherited.provider : current?.provider;
  if (!provider) return;
  const models = new Map<string, string>();
  const foreign = new Set<string>();
  for (const m of available) {
    if (m.provider === provider) models.set(modelValue(m), m.id);
    else foreign.add(modelValue(m));
  }
  // Colliding labels cannot safely round-trip through saved preferences or callbacks.
  for (const value of foreign) models.delete(value);
  const qualify = (value: string) => {
    if (foreign.has(value)) return;
    if (models.has(value)) return value;
    const local = provider + "/" + value;
    if (models.has(local)) return local;
    // Keep unknown IDs distinct from cross-provider requests for error reporting.
    if (value.startsWith(provider + "/") || !value.includes("/")) return value;
  };
  if (inheritedModel && !qualify(inheritedModel)) return;
  const selectedModel = requestedModel && qualify(requestedModel);
  if (requestedModel && !selectedModel) return;
  return { provider, models, selectedModel, currentModel: current && modelValue(current), sameProvider: current?.provider === provider };
}

export function configOptions(p: { state?: PiState; models: PiModel[]; levels: string[]; approvalMode: ApprovalMode }): AcpConfigOption[] {
  return [{ id: "model", name: "Model", type: "select", currentValue: p.state?.model ? modelValue(p.state.model) : "",
    options: p.models.map(m => ({ value: modelValue(m), name: `${m.name} (${m.provider})` })) },
  { id: "thought_level", name: "Thinking level", type: "select", currentValue: p.state?.thinkingLevel ?? "off", options: p.levels.map(level => ({ value: level, name: level })) },
  { id: "mode", name: "Approval mode", type: "select", currentValue: p.approvalMode,
    options: APPROVAL_MODES.map(value => ({ value, name: value })) }];
}

export function promptContent(content: string | PromptContentBlock[]): Record<string, unknown> {
  const message = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
  // Only setConfigOption may execute this command and commit the matching local state.
  if (new RegExp(`^/${INTERNAL_MODE_COMMAND}(?:\\s|$)`).test(message.trimStart())) throw new BackendRpcError(-32602);
  if (typeof content === "string") return { message };
  const images = content.filter(b => b.type === "image").map(b => ({ type: "image", data: b.data, mimeType: b.mimeType }));
  return { message, ...(images.length ? { images } : {}) };
}
