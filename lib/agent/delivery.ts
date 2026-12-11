import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { PRESENT_FILES_TOOL, type DeliveredFile, type SessionDelivery } from "../deliverables";
import { hasParentDirectorySegment, isExistingPathWithinRoots, isPathWithinRoots } from "../path-security";
import type { AssistantMessage, SessionEntry } from "../types";

export const DELIVERY_SETTLEMENT_ENTRY = "weclio.delivery.settled.v1";
const MAX_FILES = 20;
const MAX_PATH = 4096;
const MAX_DESCRIPTION = 240;

type Batch = {
  anchorId: string;
  resultIds: string[];
  status: SessionDelivery["status"];
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseFiles(value: unknown): DeliveredFile[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES) return;
  const files: DeliveredFile[] = [];
  for (const item of value) {
    const { path: filePath, description } = record(item);
    if (typeof filePath !== "string" || !filePath.trim() || filePath.length > MAX_PATH || filePath.includes("\0")) return;
    if (description !== undefined && (typeof description !== "string" || description.length > MAX_DESCRIPTION)) return;
    const text = description?.trim();
    files.push({ path: filePath, ...(text ? { description: text } : {}) });
  }
  return files;
}

function getAcknowledgment(entry: SessionEntry) {
  if (entry.type !== "message") return;
  const message = entry.message;
  if (message.role !== "toolResult" || message.toolName !== PRESENT_FILES_TOOL || message.isError !== false) return;
  const { weclioDeliveryRun, files } = record(message.details);
  if (typeof weclioDeliveryRun !== "string") return;
  const parsed = parseFiles(files);
  if (parsed?.every((file) => path.isAbsolute(file.path))) return { run: weclioDeliveryRun, files: parsed };
}

function collectBatches(branch: SessionEntry[], start: number, run: string, aborted: boolean): Batch[] {
  const batches: Batch[] = [];
  let hasUser = branch.slice(0, start).some((entry) => entry.type === "message" && entry.message.role === "user");
  let anchorId: string | undefined;
  let resultIds: string[] = [];
  let stopReason: AssistantMessage["stopReason"];

  function finish(final: boolean) {
    // 取消重试时 Pi 保留失败的尝试，不另写一条 aborted 消息。
    const stoppedAfterError = final && aborted && stopReason === "error";
    if (hasUser && anchorId && (resultIds.length > 0 || stoppedAfterError)) {
      const status = (final && aborted) || stopReason === "aborted" ? "stopped"
        : stopReason === "error" || (final && stopReason === "toolUse") ? "failed"
        : "completed";
      batches.push({ anchorId, resultIds, status });
    }
    anchorId = undefined;
    resultIds = [];
    stopReason = undefined;
  }

  for (let index = start; index < branch.length; index++) {
    const entry = branch[index];
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user") {
      // 以 Pi 真正接纳并保存的用户消息分段，而非收到排队 HTTP 请求的时间。
      finish(false);
      hasUser = true;
    } else if (message.role === "assistant" || message.role === "toolResult") {
      anchorId = entry.id;
      if (message.role === "assistant") stopReason = message.stopReason;
      else if (getAcknowledgment(entry)?.run === run) resultIds.push(entry.id);
    }
  }
  finish(true);
  return batches;
}

export const deliveryExtension: ExtensionFactory = (pi) => {
  let currentRun: { id: string; previousLeaf: string | null } | undefined;
  pi.on("before_agent_start", (_event, ctx) => {
    currentRun = { id: randomUUID(), previousLeaf: ctx.sessionManager.getLeafId() };
  });

  pi.on("tool_call", (event) => {
    if (event.toolName === PRESENT_FILES_TOOL && event.parentToolCallId) {
      return { block: true, reason: "Call present_files directly so the acknowledgment can be saved to the conversation." };
    }
  });

  pi.registerTool({
    name: PRESENT_FILES_TOOL,
    label: "Present files",
    description: "Call directly to explicitly deliver existing files from the session workspace to the user. This does not create or copy files.",
    promptSnippet: "Present finished workspace files as clickable deliverables",
    promptGuidelines: ["Use present_files for files you are handing back to the user, not for inputs or intermediate files. If the user only wants files, call present_files without a redundant written answer."],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["files"],
      properties: {
        files: {
          type: "array",
          minItems: 1,
          maxItems: MAX_FILES,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["path"],
            properties: {
              path: { type: "string", minLength: 1, maxLength: MAX_PATH, description: "Path relative to the session workspace, or an absolute path inside it" },
              description: { type: "string", maxLength: MAX_DESCRIPTION, description: "Optional short label for the file" },
            },
          },
        },
      },
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      if (!currentRun) throw new Error("Files can only be presented during an agent run.");
      const files = parseFiles(record(params).files);
      if (!files) throw new Error("Provide a nonempty list of valid workspace file paths and optional short descriptions.");
      const cwd = ctx.sessionManager.getCwd();
      const roots = new Set([cwd]);
      for (const file of files) {
        const absolutePath = path.resolve(cwd, file.path);
        if (absolutePath.length > MAX_PATH || hasParentDirectorySegment(file.path) || !isPathWithinRoots(absolutePath, roots)
          || !isExistingPathWithinRoots(absolutePath, roots) || !statSync(absolutePath, { throwIfNoEntry: false })?.isFile()) {
          throw new Error("Each presented path must be an existing regular file inside this session's workspace.");
        }
        // 保留原工作区路径；预览时重新检查权限并读取当时的文件。
        file.path = absolutePath;
      }
      return {
        content: [{ type: "text", text: "Workspace files accepted for delivery." }],
        details: { weclioDeliveryRun: currentRun.id, files },
      };
    },
  });

  pi.on("agent_settled", (event, ctx) => {
    const run = currentRun;
    currentRun = undefined;
    if (!run) return;
    const branch = ctx.sessionManager.getBranch() as SessionEntry[];
    const previousIndex = run.previousLeaf === null ? -1 : branch.findIndex(({ id }) => id === run.previousLeaf);
    if (run.previousLeaf !== null && previousIndex === -1) return;
    const batches = collectBatches(branch, previousIndex + 1, run.id, event.aborted);
    if (batches.length) pi.appendEntry(DELIVERY_SETTLEMENT_ENTRY, batches);
  });
};

export function projectSessionSettlement(branch: SessionEntry[], entryIds: string[]) {
  let deliveries: SessionDelivery[] | undefined;
  const stoppedIndexes: number[] = [];
  const results = new Map<string, DeliveredFile[]>();
  const indexes = new Map(entryIds.map((id, index) => [id, index]));
  for (const entry of branch) {
    const acknowledgment = getAcknowledgment(entry);
    if (acknowledgment) results.set(entry.id, acknowledgment.files);
    if (entry.type !== "custom" || entry.customType !== DELIVERY_SETTLEMENT_ENTRY || !Array.isArray(entry.data)) continue;
    for (const [index, value] of entry.data.entries()) {
      const { anchorId, resultIds, status } = record(value);
      if (typeof anchorId !== "string" || !Array.isArray(resultIds)
        || (status !== "completed" && status !== "failed" && status !== "stopped")) continue;
      const afterMessageIndex = indexes.get(anchorId);
      if (afterMessageIndex === undefined) continue;
      if (status === "stopped") stoppedIndexes.push(afterMessageIndex);
      const files = new Map<string, DeliveredFile>();
      for (const id of resultIds) {
        if (typeof id !== "string") continue;
        for (const file of results.get(id) ?? []) {
          files.set(process.platform === "win32" ? file.path.toLowerCase() : file.path, file);
        }
      }
      if (files.size) (deliveries ??= []).push({ id: `${entry.id}:${index}`, afterMessageIndex, status, files: [...files.values()] });
    }
  }
  return { deliveries, stoppedIndexes };
}
