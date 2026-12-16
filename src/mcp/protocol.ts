import { readWandaVersion } from "../version.js";
import { isPlainObject as object } from "../core/values.js";
import type { Readable, Writable } from "node:stream";
import { ndjsonFrames, writeSerial } from "../core/ndjson.js";

export const MAX_MCP_FRAME_BYTES = 1024 * 1024;
// Bound the serialized ID (including JSON escaping) before any tool can mutate state.
const MAX_MCP_ID_BYTES = 4096;
export const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const validId = (v: unknown): v is string | number => typeof v === "string"
  ? Buffer.byteLength(JSON.stringify(v)) <= MAX_MCP_ID_BYTES
  : typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER;
export abstract class ToolSession {
  private initialized = false;
  private ready = false;
  protected abstract readonly serverName: string;
  protected abstract listTools(): readonly unknown[];
  protected abstract callTool(name: unknown, args: unknown): { content: { type: string; text: string }[]; isError?: boolean } | undefined;
  handle(raw: string) {
    let request: unknown;
    const error = (id: string | number | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    try { request = JSON.parse(raw); } catch { return error(null, -32700, "Parse error"); }
    if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
      "result" in request || "error" in request ||
      (request.id !== undefined && !validId(request.id)) || (request.params !== undefined && !object(request.params)))
      return error(object(request) && validId(request.id) ? request.id : null, -32600, "Invalid Request");
    const { id, method } = request, params = object(request.params) ? request.params : {};
    if (id === undefined) {
      if (method === "notifications/initialized" && this.initialized) this.ready = true;
      return; // Notifications (including cancellation of completed synchronous calls) never get replies.
    }
    const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
    if (method === "ping") return result({});
    if (method === "initialize") {
      if (this.initialized) return error(id as string | number, -32600, "Already initialized");
      if (typeof params.protocolVersion !== "string" || !object(params.capabilities) || !object(params.clientInfo) ||
        typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string")
        return error(id as string | number, -32602, "Invalid initialize parameters");
      this.initialized = true;
      return result({ protocolVersion: MCP_VERSIONS.find(v => v === params.protocolVersion) ?? MCP_VERSIONS[0],
        capabilities: { tools: {} }, serverInfo: { name: this.serverName, version: readWandaVersion() } });
    }
    if (!this.ready) return error(id as string | number, -32000, "Initialization required");
    if (method === "tools/list") {
      if (params.cursor !== undefined) return error(id as string | number, -32602, "Invalid cursor");
      return result({ tools: this.listTools() });
    }
    if (method === "tools/call") {
      const response = this.callTool(params.name, params.arguments === undefined ? {} : params.arguments);
      return response ? result(response) : error(id, -32602, "Unknown tool");
    }
    return error(id, -32601, "Method not found");
  }
}

/** Consume requests serially with bounded frames and output backpressure. */
export async function runToolSession(input: Readable, output: Writable, session: ToolSession): Promise<void> {
  const onError = () => { input.destroy(); };
  output.on("error", onError);
  try {
    for await (const frame of ndjsonFrames(input, MAX_MCP_FRAME_BYTES)) {
      if (!frame.trim()) continue;
      const response = session.handle(frame);
      if (response) {
        let data = JSON.stringify(response) + "\n";
        if (Buffer.byteLength(data) > MAX_MCP_FRAME_BYTES) {
          data = JSON.stringify({ jsonrpc: "2.0", id: response.id, error: {
            code: -32001, message: "Response exceeds 1 MiB. The operation may have completed; verify state before retrying.",
            data: { retryable: false },
          } }) + "\n";
        }
        await writeSerial(output, data);
      }
    }
  } finally { output.off("error", onError); }
}
