import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { getTextSignaturePhase } from "./message-display";
import type { TextContent, TextPhase } from "./types";

export interface AgentEventLike {
  type: string;
  [key: string]: unknown;
}

type PiAssistantMessageEvent = Extract<JsonAgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"];
type PiTextEvent = Extract<PiAssistantMessageEvent, { type: "text_start" | "text_delta" | "text_end" }>;

export interface ClientMessageUpdateEvent {
  type: "message_update";
  assistantMessageEvent:
    | (PiTextEvent & { textPhase?: TextPhase })
    | Exclude<PiAssistantMessageEvent, PiTextEvent>;
}

function getPartialTextPhase(partial: unknown, contentIndex: unknown): TextPhase | undefined {
  const content = (partial as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content) || typeof contentIndex !== "number") return undefined;
  const block = content[contentIndex] as Partial<TextContent> | null | undefined;
  return block?.type === "text" ? getTextSignaturePhase(block.textSignature) : undefined;
}

const OMITTED_EVENT_TYPES = new Set([
  "turn_start",
  "turn_end",
  "tool_execution_update",
]);

/** Project Pi 0.84 agent events onto the fields consumed by the browser. */
export function toClientAgentEvent(
  event: AgentEventLike,
): AgentEventLike | ClientMessageUpdateEvent | null {
  if (OMITTED_EVENT_TYPES.has(event.type)) return null;
  // 子调用属于父工具的结果，不参与聊天卡片的顶层运行状态。
  if ((event.type === "tool_execution_start" || event.type === "tool_execution_end") && event.parentToolCallId) return null;

  if (event.type === "message_update") {
    const assistantMessageEvent = event.assistantMessageEvent;
    if (
      typeof assistantMessageEvent !== "object"
      || assistantMessageEvent === null
      || Array.isArray(assistantMessageEvent)
    ) return null;

    const { partial, textPhase: _textPhase, ...deltaEvent } = assistantMessageEvent as Record<string, unknown>;
    void _textPhase;
    if (deltaEvent.type === "text_start" || deltaEvent.type === "text_delta" || deltaEvent.type === "text_end") {
      // 按事件索引读取该块；不要透传累积快照或签名中的供应商 ID。
      const textPhase = getPartialTextPhase(partial, deltaEvent.contentIndex);
      if (textPhase) deltaEvent.textPhase = textPhase;
    }
    return {
      type: "message_update",
      assistantMessageEvent: deltaEvent,
    } as ClientMessageUpdateEvent;
  }

  if (event.type === "agent_end") return { type: "agent_end" };
  return event;
}

export function isEventIncludedInSnapshot(
  event: AgentEventLike,
  snapshot: unknown,
): boolean {
  return snapshot !== undefined
    && (event.type === "message_start" || event.type === "message_update")
    && event.message === snapshot;
}
