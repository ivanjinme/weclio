import type { AgentMessage, AssistantContentBlock, AssistantMessage, TextContent, TextPhase, ThinkingContent, ToolCallContent } from "./types";

export function getUserMessageDisplayText(text: string): string {
  // 仅压缩展示，保持持久化原文和模型上下文不变。
  return text.replace(
    /<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(\n\n)?/g,
    (_block: string, name: string, separator: string | undefined, offset: number) => {
      const suffix = offset === 0 && separator ? " " : separator ?? "";
      return `/skill:${name}${suffix}`;
    },
  );
}

export function getTextSignaturePhase(textSignature: unknown): TextPhase | undefined {
  if (typeof textSignature !== "string" || !textSignature.startsWith("{")) return undefined;
  try {
    const signature = JSON.parse(textSignature) as { v?: unknown; phase?: unknown };
    if (signature.v === 1 && (signature.phase === "commentary" || signature.phase === "final_answer")) {
      return signature.phase;
    }
  } catch {
    // Legacy and malformed signatures carry no display phase.
  }
  return undefined;
}

export function getTextPhase(block: TextContent): TextPhase | undefined {
  return getTextSignaturePhase(block.textSignature) ?? block.textPhase;
}

interface DisplayOptions {
  isStreaming?: boolean;
}

export function isEmptyThinkingBlock(block: AssistantContentBlock, options: DisplayOptions = {}): block is ThinkingContent {
  return block.type === "thinking" && !block.deferred && !options.isStreaming && block.thinking.trim() === "";
}

export function getDisplayableAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): AssistantContentBlock[] {
  return (message.content ?? []).filter((block) => !isEmptyThinkingBlock(block, options));
}

function isFinalAnswerBlock(block: AssistantContentBlock): boolean {
  if (block.type === "text") return getTextPhase(block) !== "commentary";
  return block.type === "image";
}

export function splitFinalAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): { answerBlocks: AssistantContentBlock[]; processBlocks: AssistantContentBlock[] } {
  const blocks = getDisplayableAssistantBlocks(message, options);
  const lastProcessIndex = blocks.findLastIndex((block) => !isFinalAnswerBlock(block));
  if (lastProcessIndex === -1) {
    return { answerBlocks: blocks, processBlocks: [] };
  }
  return {
    answerBlocks: blocks.slice(lastProcessIndex + 1),
    processBlocks: blocks.slice(0, lastProcessIndex + 1),
  };
}

export function countToolCallBlocks(blocks: AssistantContentBlock[]): number {
  return blocks.filter((block): block is ToolCallContent => block.type === "toolCall").length;
}

/** 只投影 Chat 气泡；轨迹仍读取原始消息。 */
export function projectChatMessage(message: AgentMessage, { omitError = false, omitCommentary = false } = {}): AgentMessage | null {
  switch (message.role) {
    case "assistant": {
      const blocks = message.content ?? [];
      const content = blocks.filter((block) => block.type === "image" || (block.type === "text" && block.text.trim()
        && (!omitCommentary || getTextPhase(block) !== "commentary")));
      if (!content.length && (omitError || !getAssistantErrorMessage(message))) return null;
      return content.length === blocks.length ? message : { ...message, content };
    }
    case "user":
    case "bashExecution":
      return message;
    case "custom":
      return message.display ? message : null;
    default:
      return null;
  }
}

/**
 * Error text for a failed model call, or null for successful/aborted messages.
 *
 * Every provider funnels stream failures (usage limits, overloads, auth) into
 * an assistant message with stopReason "error" + errorMessage; content may be
 * empty (e.g. codex usage-limit errors persist `content: []`). The fallback
 * keeps the error box visible when a provider omits the message text.
 */
export function getAssistantErrorMessage(message: AssistantMessage): string | null {
  if (message.stopReason !== "error") return null;
  const raw = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  return raw.length > 0 ? raw : "Model request failed.";
}
