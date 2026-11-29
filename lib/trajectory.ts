import type {
  AssistantMessage as PiAssistantMessage,
  ThinkingContent as PiThinkingContent,
  ToolResultMessage as PiToolResultMessage,
  Usage as PiUsage,
} from "@earendil-works/pi-ai";
import type { StreamingState } from "./streaming-message";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, SystemMessage, ToolResultMessage } from "./types";

export type TrajectoryKind = "user" | "assistant" | "tool" | "other";

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "totalTokens"] as const;
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

type TrajectoryUsage = {
  tokens?: Partial<Record<(typeof TOKEN_FIELDS)[number], number>>;
  cost?: Partial<Record<(typeof COST_FIELDS)[number], number>>;
  costFromProvider?: boolean;
};

export type TrajectoryToolSchema = NonNullable<SystemMessage["toolsAdded"]>[number];
type TrajectorySchemaSource = { assistantIndex: number; toolName: string };

export interface TrajectoryRow {
  id: string;
  kind: TrajectoryKind;
  label: string;
  input?: string;
  output?: string;
  thinking?: string;
  deferredThinking?: { entryId: string; blockIndices: number[] };
  schemaSource?: TrajectorySchemaSource;
  usage?: TrajectoryUsage;
  model?: string;
  timestamp?: number;
  durationMs?: number;
  status?: "running" | "success" | "error" | "aborted" | "missing";
  children?: TrajectoryRow[];
}

export interface TrajectoryTurn {
  id: string;
  rows: TrajectoryRow[];
}

export interface BuildTrajectoryOptions {
  messages: readonly AgentMessage[];
  entryIds: readonly string[];
  streamState: Readonly<StreamingState>;
  runningToolCallIds?: ReadonlySet<string>;
}

// 当前 DTO 没有声明这些 Pi 字段，但 SSE 和历史读取都保留它们。
type RecordedAssistant = AssistantMessage & Pick<PiAssistantMessage, "durationMs" | "responseId">;
type RecordedToolResult = ToolResultMessage & Pick<PiToolResultMessage, "durationMs" | "nestedCalls" | "usage">;
type RecordedContentBlock = AssistantContentBlock & Partial<Pick<PiThinkingContent, "redacted">>;
type RecordedUsage = Partial<Omit<PiUsage, "cost">> & { cost?: Partial<PiUsage["cost"]> };

type MessageInputs = Pick<BuildTrajectoryOptions, "messages" | "entryIds">;
type CallPosition = { turn: number; row: number; child: number };
interface HistoryProjection extends MessageInputs {
  ids: string[];
  turns: TrajectoryTurn[];
  unpairedCalls: ReadonlyMap<string, CallPosition>;
  lastAssistant?: AssistantMessage;
}

interface TrajectoryProjection {
  history: HistoryProjection;
  runningToolCallIds?: ReadonlySet<string>;
  runningTurns: TrajectoryTurn[];
  draft?: { message: RecordedAssistant; id: string; row: TrajectoryRow };
  nextId: number;
  turns: TrajectoryTurn[];
}

function nonempty(text: string | undefined): string | undefined {
  return text?.trim() ? text : undefined;
}

function joinText(parts: (string | undefined)[]): string | undefined {
  return parts.filter((text) => nonempty(text) !== undefined).join("\n") || undefined;
}

function textContent(content: string | readonly AssistantContentBlock[]): string | undefined {
  // 只投影文本，不展开附件数据、URL、签名或工具的非公开详情。
  return typeof content === "string"
    ? nonempty(content)
    : joinText(content.map((block) => block?.type === "text" ? block.text : undefined));
}

function measuredDuration(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function recordedTimestamp(value: number | undefined): number | undefined {
  return Number.isFinite(value) ? value : undefined;
}

function assistantStatus(message: AssistantMessage, live: boolean): TrajectoryRow["status"] {
  if (message.stopReason === "aborted") return "aborted";
  if (message.stopReason === "error" || nonempty(message.errorMessage)) return "error";
  if (live) return "running";
  if (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse") return "success";
  return undefined;
}

function sameLiveAssistant(draft: RecordedAssistant, settled: RecordedAssistant): boolean {
  if (draft === settled) return true;
  if (draft.provider !== settled.provider || draft.model !== settled.model) return false;
  if (draft.responseId && settled.responseId) return draft.responseId === settled.responseId;
  // message_end 仍保留草稿起始戳；历史快照不能用这个比较。
  const timestamp = recordedTimestamp(draft.timestamp);
  return timestamp !== undefined && timestamp === settled.timestamp;
}

function recordedNumbers<K extends string>(fields: readonly K[], source: Partial<Record<K, number>> | undefined) {
  if (!source) return undefined;
  const numbers: Partial<Record<K, number>> = {};
  for (const field of fields) {
    const value = source[field];
    if (value !== undefined && Number.isFinite(value) && value >= 0) numbers[field] = value;
  }
  return Object.keys(numbers).length ? numbers : undefined;
}

function recordedUsage(usage: RecordedUsage | undefined): TrajectoryUsage | undefined {
  const tokens = recordedNumbers(TOKEN_FIELDS, usage);
  const cost = recordedNumbers(COST_FIELDS, usage?.cost);
  const costFromProvider = usage?.cost?.totalFromProvider;
  if (!tokens && !cost) return undefined;

  const recorded: TrajectoryUsage = {};
  if (tokens) recorded.tokens = tokens;
  if (cost) recorded.cost = cost;
  if (cost?.total !== undefined && typeof costFromProvider === "boolean") {
    recorded.costFromProvider = costFromProvider;
  }
  return recorded;
}

function resultFields(message: RecordedToolResult, toolId: string): Partial<TrajectoryRow> {
  const calls = message.nestedCalls?.calls;
  return {
    output: textContent(message.content),
    usage: recordedUsage(message.usage),
    // 结果戳不是工具开始时间，也不用于推算耗时。
    timestamp: recordedTimestamp(message.timestamp),
    durationMs: measuredDuration(message.durationMs),
    status: message.isError === true ? "error" : message.isError === false ? "success" : undefined,
    ...(calls?.length ? {
      children: calls.map((call): TrajectoryRow => ({
        id: `${toolId}:nested:${call.id}`,
        kind: "tool",
        label: call.name,
        input: call.arguments === undefined ? undefined : JSON.stringify(call.arguments, null, 2),
        output: nonempty(call.error),
        durationMs: measuredDuration(call.durationMs),
        status: call.status === "ok" ? "success" : call.status === "error" ? "error" : "missing",
      })),
    } : {}),
  };
}

export function findTrajectoryToolSchema(
  messages: readonly AgentMessage[],
  source: TrajectorySchemaSource | undefined,
): TrajectoryToolSchema | undefined {
  if (!source || messages[source.assistantIndex]?.role !== "assistant") return undefined;
  for (let index = source.assistantIndex - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "system") continue;
    // Pi 先移除再添加；压缩快照是完整分支上系统消息的折叠结果。
    const added = message.toolsAdded;
    for (let toolIndex = (added?.length ?? 0) - 1; added && toolIndex >= 0; toolIndex--) {
      const { name, description, parameters } = added[toolIndex];
      if (name === source.toolName) return { name, description, parameters };
    }
    if (message.toolsRemoved?.some((tool) => tool.name === source.toolName)) return undefined;
  }
  return undefined;
}

function uniqueIndices(keys: readonly (string | undefined)[]) {
  const indices = new Map<string, number>();
  keys.forEach((key, index) => {
    if (key !== undefined) indices.set(key, indices.has(key) ? -1 : index);
  });
  return indices;
}

function userTimestampKey(message: AgentMessage): string | undefined {
  // 用户的 Pi 时间戳原样落盘；本地乐观气泡的时间戳不能当作这个身份。
  if (message.role === "user" && recordedTimestamp(message.timestamp) !== undefined) return String(message.timestamp);
}

function snapshotKeys(messages: readonly AgentMessage[], ids: readonly (string | undefined)[]) {
  let turn: string | undefined = "leading";
  return messages.map((message, index): string | undefined => {
    if (message.role === "user") {
      turn = ids[index];
      return undefined;
    }
    if (message.role === "toolResult") {
      return turn && message.toolCallId ? JSON.stringify(["result", turn, message.toolCallId]) : undefined;
    }
    if (message.role === "assistant" && turn) {
      const { responseId, provider, model, stopReason, errorMessage, durationMs }: RecordedAssistant = message;
      if (responseId) return JSON.stringify(["response", turn, provider, model, responseId]);
      const calls = message.content.flatMap((block) => block?.type === "toolCall" ? [block.toolCallId] : []);
      if (calls.some(Boolean)) return JSON.stringify(["calls", turn, provider, model, calls]);
      // 历史将助手时间戳改为落盘时间，并延迟加载思考；只在已确认的同一轮匹配唯一的完整可见回复。
      return JSON.stringify(["assistant", turn, provider, model, stopReason, errorMessage, durationMs,
        message.content.flatMap((block) => block?.type === "text" ? [block.text] : [])]);
    }
    if (message.role === "custom" && turn) return JSON.stringify(["custom", turn, message.customType, message.display, message.content]);
    if (message.role === "system" && message.timestamp !== undefined) return JSON.stringify(["system", message.timestamp, message.content]);
    return undefined;
  });
}

function resolveIds(
  { messages, entryIds }: MessageInputs, previous: HistoryProjection | undefined, draft: TrajectoryProjection["draft"],
): (string | undefined)[] {
  const persisted = new Map(previous?.entryIds.map((entryId, index) => [entryId, previous.ids[index]]));
  const ids = messages.map((_, index) => {
    const entryId = entryIds[index];
    return entryId ? persisted.get(entryId) ?? `entry:${entryId}` : undefined;
  });
  if (!previous) return ids;
  const { messages: oldMessages, entryIds: oldEntryIds, ids: oldIds } = previous;

  if (entryIds === oldEntryIds) {
    // SSE 只追加消息；首条 user message_end 会替换同一位置的乐观气泡，不会推进 entryIds。
    const changedIndex = oldMessages.findIndex((message, index) => message !== messages[index]);
    const userConfirmed = changedIndex !== -1 && !entryIds[changedIndex]
      && oldMessages[changedIndex].role === "user" && messages[changedIndex]?.role === "user"
      && oldMessages.slice(changedIndex + 1).every((message, offset) => message === messages[changedIndex + offset + 1]);
    return ids.map((id, index) => {
      if (id !== undefined) return id;
      const sameMessage = messages[index] === oldMessages[index];
      return sameMessage || (userConfirmed && changedIndex === index) ? oldIds[index] : undefined;
    });
  }

  // 漏掉 message_end 时，只有明确的 responseId 才能确认快照里的草稿。
  const recoverableDraft = draft?.message.responseId ? draft : undefined;
  const beforeMessages = recoverableDraft ? [...oldMessages, recoverableDraft.message] : oldMessages;
  const beforeIds = recoverableDraft ? [...oldIds, recoverableDraft.id] : oldIds;
  if (!beforeMessages.some((_, index) => !oldEntryIds[index])) return ids;

  function carryUnique(
    before: (string | undefined)[], after: (string | undefined)[],
    confirm?: (left: AgentMessage, right: AgentMessage) => boolean,
  ): void {
    const sources = uniqueIndices(before);
    const targets = uniqueIndices(after);
    for (const [key, target] of targets) {
      const source = sources.get(key);
      if (target < 0 || source === undefined || source < 0 || oldEntryIds[source]) continue;
      const entryId = entryIds[target];
      if (!entryId || persisted.has(entryId)) continue;
      if (confirm && !confirm(beforeMessages[source], messages[target])) continue;
      ids[target] = beforeIds[source];
    }
  }

  carryUnique(oldMessages.map(userTimestampKey), messages.map(userTimestampKey), (left, right) =>
    left.role === "user" && right.role === "user" && JSON.stringify(left.content) === JSON.stringify(right.content));
  carryUnique(snapshotKeys(beforeMessages, beforeIds), snapshotKeys(messages, ids));
  return ids;
}

function projectAssistant(
  message: RecordedAssistant, id: string, index: number, allocateId: () => string,
  { entryId, live = false, onCall }: { entryId?: string; live?: boolean; onCall: (callId: string, child: number) => boolean | void },
): TrajectoryRow {
  const children: TrajectoryRow[] = [];
  const thinking: string[] = [];
  const blockIndices: number[] = [];
  const callIndices = uniqueIndices(message.content.map((block) => block?.type === "toolCall" ? block.toolCallId || undefined : undefined));
  message.content.forEach((block: RecordedContentBlock, blockIndex) => {
    if (block?.type === "thinking" && !block.redacted) {
      // 延迟块用真实落盘 ID 定位，与显示 ID 分开。
      if (block.deferred) {
        if (entryId) blockIndices.push(blockIndex);
      } else {
        thinking.push(block.thinking);
      }
    }
    if (block?.type !== "toolCall") return;
    const callId = callIndices.get(block.toolCallId) === blockIndex ? block.toolCallId : undefined;
    const toolName = nonempty(block.toolName);
    children.push({
      id: callId ? `${id}:call:${callId}` : allocateId(),
      kind: "tool",
      label: toolName ?? "Tool",
      input: JSON.stringify(block.input, null, 2),
      ...(!live && toolName ? { schemaSource: { assistantIndex: index, toolName } } : {}),
      status: callId && onCall(callId, children.length) ? "running" : "missing",
    });
  });
  const output = textContent(message.content);
  return {
    id, kind: "assistant", label: "Assistant",
    output: joinText([output, message.errorMessage !== output ? message.errorMessage : undefined]),
    thinking: joinText(thinking),
    ...(entryId && blockIndices.length ? { deferredThinking: { entryId, blockIndices } } : {}),
    // 流式草稿可能携带尚未结算的零用量。
    usage: live ? undefined : recordedUsage(message.usage),
    model: nonempty(message.model), timestamp: recordedTimestamp(message.timestamp), durationMs: measuredDuration(message.durationMs),
    status: assistantStatus(message, live),
    ...(children.length ? { children } : {}),
  };
}

function projectHistory(inputs: MessageInputs, ids: string[], allocateId: () => string): HistoryProjection {
  const { messages, entryIds } = inputs;
  const turns: TrajectoryTurn[] = [];
  const unpairedCalls = new Map<string, CallPosition>();
  let turn: TrajectoryTurn | undefined;
  let lastAssistant: AssistantMessage | undefined;

  messages.forEach((message, index) => {
    const id = ids[index];
    const timestamp = recordedTimestamp(message.timestamp);
    if (message.role === "toolResult") {
      const position = unpairedCalls.get(message.toolCallId);
      if (position) {
        const call = turns[position.turn].rows[position.row].children![position.child];
        Object.assign(call, resultFields(message, call.id));
        unpairedCalls.delete(message.toolCallId);
        return;
      }
    }
    if (!turn || message.role === "user") {
      turn = { id: message.role === "user" ? `turn:${id}` : "turn:leading", rows: [] };
      turns.push(turn);
      lastAssistant = undefined;
    }

    switch (message.role) {
      case "user":
        turn.rows.push({ id, kind: "user", label: "User", input: textContent(message.content), timestamp });
        break;
      case "assistant": {
        lastAssistant = message;
        const row = turn.rows.length;
        turn.rows.push(projectAssistant(message, id, index, allocateId, {
          entryId: entryIds[index], onCall: (callId, child) => {
            unpairedCalls.set(callId, { turn: turns.length - 1, row, child });
          },
        }));
        break;
      }
      case "toolResult":
        // 分页或旧历史可能只有返回，不能为它补造调用或父节点。
        turn.rows.push({ id, kind: "tool", label: nonempty(message.toolName) ?? "Tool", ...resultFields(message, id) });
        break;
      case "bashExecution":
        turn.rows.push({
          id, kind: "other", label: "Bash", input: nonempty(message.command), output: nonempty(message.output), timestamp,
          status: message.cancelled === true ? "aborted" : Number.isInteger(message.exitCode)
            ? (message.exitCode === 0 ? "success" : "error") : undefined,
        });
        break;
      case "system":
        // 旧版 Pi 会话的系统消息可能只有工具变更，文本为 null。
        turn.rows.push({ id, kind: "other", label: "System", output: textContent(message.content ?? ""), timestamp });
        break;
      case "custom":
        turn.rows.push({ id, kind: "other", label: nonempty(message.customType) ?? "Custom", output: textContent(message.content), timestamp });
        break;
    }
  });
  return { ...inputs, ids, turns, unpairedCalls, lastAssistant };
}

function withRunningTools({ turns, unpairedCalls }: HistoryProjection, running: ReadonlySet<string> | undefined) {
  let next = turns;
  for (const callId of running ?? []) {
    const position = unpairedCalls.get(callId);
    if (!position) continue;
    const { turn, row, child } = position;
    if (next === turns) next = [...turns];
    if (next[turn] === turns[turn]) next[turn] = { ...turns[turn], rows: [...turns[turn].rows] };
    const rows = next[turn].rows;
    if (rows[row] === turns[turn].rows[row]) rows[row] = { ...rows[row], children: [...rows[row].children!] };
    const children = rows[row].children!;
    children[child] = { ...children[child], status: "running" };
  }
  return next;
}

export function updateTrajectory(
  { messages, entryIds, streamState, runningToolCallIds }: BuildTrajectoryOptions,
  previous?: TrajectoryProjection,
): TrajectoryProjection {
  let nextId = previous?.nextId ?? 0;
  const allocateId = () => `live:${nextId++}`;
  let history = previous?.history;
  let pendingDraft = previous?.draft;
  if (history?.messages !== messages || history.entryIds !== entryIds) {
    const ids = resolveIds({ messages, entryIds }, history, pendingDraft);
    if (pendingDraft && history?.entryIds === entryIds) {
      // 一次渲染可能收到多条 SSE；只在本次追加里匹配唯一结算对象。
      const message = pendingDraft.message;
      const start = history.messages.length;
      const matches = messages.slice(start).flatMap((item, offset) => item.role === "assistant" && sameLiveAssistant(message, item)
        ? [start + offset] : []);
      if (matches.length === 1 && !ids[matches[0]]) ids[matches[0]] = pendingDraft.id;
      if (matches.length) pendingDraft = undefined;
    } else {
      pendingDraft = undefined;
    }
    history = projectHistory({ messages, entryIds }, ids.map((id) => id ?? allocateId()), allocateId);
  }
  const reuseRunningTurns = previous?.history === history && previous.runningToolCallIds === runningToolCallIds;
  const runningTurns = reuseRunningTurns ? previous.runningTurns : withRunningTools(history, runningToolCallIds);
  const streamingMessage = streamState.isStreaming ? streamState.streamingMessage : null;
  let draft: TrajectoryProjection["draft"];
  if (streamingMessage && (!history.lastAssistant || !sameLiveAssistant(streamingMessage, history.lastAssistant))) {
    if (pendingDraft?.message === streamingMessage && previous?.runningToolCallIds === runningToolCallIds) {
      draft = pendingDraft;
    } else {
      const id = pendingDraft && sameLiveAssistant(streamingMessage, pendingDraft.message) ? pendingDraft.id : allocateId();
      draft = { message: streamingMessage, id, row: projectAssistant(streamingMessage, id, messages.length, allocateId, {
        live: true, onCall: (callId) => runningToolCallIds?.has(callId),
      }) };
    }
  }
  if (reuseRunningTurns && previous.draft === draft) return previous;

  let turns = runningTurns;
  if (draft) {
    const tail = runningTurns.at(-1);
    turns = tail ? [...runningTurns.slice(0, -1), { ...tail, rows: [...tail.rows, draft.row] }]
      : [{ id: "turn:leading", rows: [draft.row] }];
  }
  return { history, runningToolCallIds, runningTurns, draft, nextId, turns };
}

export function buildTrajectory(options: BuildTrajectoryOptions): TrajectoryTurn[] {
  return updateTrajectory(options).turns;
}
