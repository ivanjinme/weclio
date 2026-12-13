import assert from "node:assert/strict";
import { z } from "zod";
import { McpSession, type McpOptions } from "../src/mcp/server.js";

export const wire = (method: string, params: object = {}, id?: number) =>
  JSON.stringify({ jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }) });

export function mcpSession(options: McpOptions) {
  const s = new McpSession(options); let id = 0;
  const rpc = (method: string, params: object = {}) => {
    const reply = s.handle(wire(method, params, ++id));
    assert.ok(reply && "result" in reply);
    return reply.result;
  };
  rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  s.handle(wire("notifications/initialized"));
  return {
    tools: () => z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(rpc("tools/list")).tools,
    call(name: string, args?: unknown) {
      const result = rpc("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) });
      const { content } = z.object({ content: z.tuple([z.object({ text: z.string() })]) }).parse(result);
      return JSON.parse(content[0].text);
    },
  };
}
