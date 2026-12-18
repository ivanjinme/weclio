import { z } from "zod";
import { containsHighRiskSecret } from "../../core/text-redaction.js";
import { isPlainObject } from "../../core/values.js";
import { redact } from "../../logger.js";
import { brainWriteCall, parseBrainWriteReceipt, type BrainWriteCall } from "../brain-receipt.js";
import type { TypedFrame } from "../jsonl.js";
import { BackendRpcError, type AcpConfigOption, type PromptContentBlock, type SessionUpdate } from "../types.js";
import { modelValue } from "../model-selection.js";
import { INTERNAL_POLICY_COMMAND, PI_TOOL_NAME } from "./capabilities.js";
import { APPROVAL_MODES, INTERNAL_MODE_COMMAND, type ApprovalMode } from "./extension.js";

const number = z.number().finite().nonnegative();
const modelSchema = z.object({ provider: z.string().min(1), id: z.string().min(1), name: z.string(), contextWindow: number.optional() });
export const stateSchema = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), model: modelSchema.optional(), thinkingLevel: z.string(), messageCount: number.optional() });
export const levelsSchema = z.object({ levels: z.array(z.string()).max(32) });
export const statsSchema = z.object({ sessionFile: z.string().optional(), sessionId: z.string(),
  userMessages: number, assistantMessages: number, toolCalls: number, toolResults: number, totalMessages: number,
  tokens: z.object({ input: number, output: number, cacheRead: number, cacheWrite: number, total: number }), cost: number,
  contextUsage: z.object({ tokens: number.nullable(), contextWindow: number, percent: number.nullable() }).optional(),
});
export const modelsSchema = z.object({ models: z.array(modelSchema).max(4096) });
export const policyReportSchema = z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(APPROVAL_MODES), tools: z.array(z.string().regex(PI_TOOL_NAME)).max(4096) });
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

const downloadCommand = /^(?:command\s+)?(["']?)(?:[^\s"'|;&<>]*[/\\])?(curl|wget2?)(?:\.exe)?\1(?=$|[\s|;&<>])/i;
// Allow common options so unknown flags and mixed clusters like -sH fail closed.
const downloadOption = /^(?:--?|-[fsSLqOkIv46o]+-?|--(?:silent|show-error|fail|location|compressed|head|quiet|verbose|url|output|output-document|max-time|connect-timeout|retry))$/;

function downloadHost(command: string, args: string): string | undefined {
  if (command.length > 16_384 || /[$`\\;<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\|\|/u.test(args) ||
      /\bbearer\b|(?:token|secret|password|api[_-]?key)\s*[:=]|https?:\/\/[^/\s?#]*@/i.test(command)) return;

  // Only the first pipeline stage can supply a URL, but inspect every stage for sensitive options.
  let raw: string | undefined, piped = false, countOption = false;
  for (const word of args.match(/\||[^\s|]+/g) ?? []) {
    if (word === "|") { piped = true; countOption = false; continue; }
    const value = word.replace(/^--url=/, "");
    const arg = value.replace(/^(["'])(.*)\1$/, "$2");
    if (/["']/.test(arg) || (arg === value && (arg.includes("&") || arg.startsWith("#")))) return;
    if (arg.startsWith("-") && !downloadOption.test(arg) && !(countOption && arg === "-n")) return;
    countOption = piped && (arg === "head" || arg === "tail"); // curl -n reads netrc.
    if (!piped && !raw && /^https?:\/\//i.test(arg)) raw = arg;
  }
  // This also checks registered secrets, both before and after URL normalization.
  if (!raw || containsHighRiskSecret(command)) return;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || /^https?:\/\/\//i.test(raw)) return;
    const host = url.hostname.replace(/\.$/, "");
    // URL canonicalizes numeric, hex and octal IPv4 forms to dotted decimal. DNS labels exclude IPv6.
    if (host.length > 253 || !host.includes(".") || /\.(?:\d+|local|localhost|internal|lan|home|corp|localdomain|invalid|intranet|arpa)$/.test(host) ||
        !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || containsHighRiskSecret(host)) return;
    return singleLine(host, 48);
  } catch { return; }
}

export function formatPiToolTitle(toolName: string, args: unknown): string {
  const input = record(args);
  const str = (key: string) => typeof input[key] === "string" && input[key].trim() ? input[key] as string : undefined;
  if (toolName === "bash" || toolName === "powershell") {
    const command = str("command");
    if (command) {
      const first = command.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? command;
      const download = downloadCommand.exec(first);
      if (download) {
        const cmd = download[2]!.toLowerCase();
        const host = command.trim() === first ? downloadHost(command, first.slice(download[0].length)) : undefined;
        return `${toolName}: ${cmd}${host ? " " + host : ""}`;
      }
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
  } else if (["web_search", "search_web", "fetch_content", "get_search_content", "web_fetch", "fetch_url", "fetch"].includes(toolName)) {
    const search = toolName === "web_search" || toolName === "search_web";
    const single = str(search ? "query" : "url");
    const items = single ? [single] : input[search ? "queries" : "urls"];
    if (!Array.isArray(items) || !items.every(item => typeof item === "string")) return toolName;
    let first = items[0];
    if (!first) return toolName;
    const suffix = items.length > 1 ? ` (+${items.length - 1})` : "";
    if (!search) {
      // Extract the host before redaction replaces the entire URL.
      try {
        const url = new URL(first);
        if (url.protocol !== "http:" && url.protocol !== "https:") return toolName;
        first = url.hostname;
      } catch { return toolName; }
    }
    const preview = singleLine(first, search ? 48 : 253);
    return preview ? `${toolName}: ${preview}${suffix}` : toolName;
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
    .filter(c => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(c.name) && c.name !== INTERNAL_MODE_COMMAND && c.name !== INTERNAL_POLICY_COMMAND)
    .map(c => ({ name: c.name, ...(c.description ? { description: redact(c.description).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 120) } : {}) })) };
}

export interface PiToolCall { name: string; title: string; write?: BrainWriteCall }

function textBlock(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return;
  const block = record(content[0]);
  if (block.type === "text" && typeof block.text === "string") return block.text;
}

function writeReceipt(frame: TypedFrame, call: BrainWriteCall) {
  // Pi's MCP adapter retains CallToolResult in structuredContent. Its display copy
  // can be clipped or replaced by hooks; neither copy alone establishes success.
  const result = record(frame.result), details = record(result.details), mcp = record(result.structuredContent);
  const body = textBlock(mcp.content);
  const agrees = (flag: unknown = false) => flag === frame.isError;
  if (details.server !== "wanda-brain" || details.tool !== call.tool || "fullOutputPath" in details ||
      !agrees(result.isError) || !agrees(mcp.isError) || body !== textBlock(result.content))
    return { tool: call.tool, targetKind: call.targetKind, outcome: "uncertain" as const };
  return parseBrainWriteReceipt(call, body, frame.isError);
}

export function eventUpdate(frame: TypedFrame, tools: Map<string, PiToolCall>, brainMcp = false): SessionUpdate | undefined {
  if (frame.type === "message_update") {
    const event = record(frame.assistantMessageEvent);
    if ((event.type === "text_delta" || event.type === "thinking_delta") && typeof event.delta === "string")
      return { sessionUpdate: event.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text: event.delta } };
  } else if (frame.type === "tool_execution_start" && typeof frame.toolCallId === "string" && typeof frame.toolName === "string") {
    const title = formatPiToolTitle(frame.toolName, frame.args);
    const write = brainMcp && !tools.has(frame.toolCallId) && frame.toolName.startsWith("mcp__wanda_brain__")
      ? brainWriteCall(frame.toolName, frame.args) : undefined;
    tools.set(frame.toolCallId, { name: frame.toolName, title, write });
    return { sessionUpdate: "tool_call", toolCallId: frame.toolCallId, title, name: frame.toolName, status: "in_progress", rawInput: frame.args };
  } else if (frame.type === "tool_execution_end" && typeof frame.toolCallId === "string") {
    const tracked = tools.get(frame.toolCallId);
    const name = typeof frame.toolName === "string" ? frame.toolName : tracked?.name;
    tools.delete(frame.toolCallId);
    const receipt = brainMcp && tracked?.write && tracked.name === frame.toolName ? writeReceipt(frame, tracked.write) : undefined;
    return { sessionUpdate: "tool_call_update", toolCallId: frame.toolCallId, title: tracked?.title ?? name, name,
      status: frame.isError ? "failed" : "completed", ...(receipt ? { brainWriteReceipt: receipt } : {}) };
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
  if (new RegExp(`^/(?:${INTERNAL_MODE_COMMAND}|${INTERNAL_POLICY_COMMAND})(?:\\s|$)`).test(message.trimStart())) throw new BackendRpcError(-32602);
  if (typeof content === "string") return { message };
  const images = content.filter(b => b.type === "image").map(b => ({ type: "image", data: b.data, mimeType: b.mimeType }));
  return { message, ...(images.length ? { images } : {}) };
}
