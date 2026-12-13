import { BackendEvents, RpcChannel } from "../rpc-channel.js";
import { readWandaVersion } from "../../version.js";
import { z } from "zod";
import { isRelayedToolUpdate } from "./quirks.js";
import { normalizeSessionCwds } from "./session-cwd.js";
import { buildBrainMcp, type BrainMcpOptions, type StdioMcpServer } from "../brain-mcp.js";
import type { OwnedTransport } from "./transport.js";
import { log } from "../../logger.js";
import {
  AGY_CAPABILITIES, BackendRpcError as AcpRpcError,
  configOptionSchema, elicitationSchema, permissionSchema, sessionInfoSchema, sessionSchema, updateSchema,
  type AcpCallOptions, type AcpConfigOption, type AgentBackend, type CompatibleAgentBackend,
  type ElicitationRequest, type ElicitationResult, type JsonRpcMessage, type PermissionOutcome,
  type PermissionRequest, type PromptContentBlock, type PromptResult, type RpcId, type SessionInfo, type SessionUpdate,
} from "../types.js";
export { BackendRpcError as AcpRpcError } from "../types.js";
export type { AcpConfigOption, BackendErrorKind as AcpErrorKind, AcpCallOptions } from "../types.js";
export interface AcpClient extends CompatibleAgentBackend {}
export class RpcAcpClient extends BackendEvents implements AgentBackend {
  readonly capabilities = AGY_CAPABILITIES;
  private transport?: OwnedTransport;
  private brainMcp?: StdioMcpServer;
  configureBrain(options: BrainMcpOptions): void { this.brainMcp = buildBrainMcp(options); }
  private mcpServers(): StdioMcpServer[] { return this.brainMcp ? [this.brainMcp] : []; }
  private connecting?: Promise<void>;
  private resetting: Promise<void> = Promise.resolve();
  private disposed = false;
  private rpc = new RpcChannel(reason => { void this.forceReset(reason).catch(() => {}); });
  private unsubscribes: Array<() => void> = [];
  get pid(): number | undefined { return this.transport?.pid; }
  get connected(): boolean { return this.transport?.usable === true; }
  constructor(private createTransport: () => OwnedTransport, private startupTimeoutMs = 90000) { super(); }
  ensureConnected(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("client_disposed"));
    if (this.connecting) return this.connecting;
    if (this.transport?.usable) return Promise.resolve();
    const connecting = (async () => {
      await this.resetting;
      if (this.disposed) throw new Error("client_disposed");
      const transport = this.createTransport();
      this.transport = transport;
      this.unsubscribes = [transport.onMessage(frame => {
        if (this.transport === transport) this.receive(frame);
      }), transport.onError(reason => { if (this.transport === transport) void this.forceReset(reason).catch(() => {}); })];
      try {
        const result = await this.request("initialize", {
          protocolVersion: 1, clientInfo: { name: "wanda", version: readWandaVersion() }, clientCapabilities: { elicitation: { form: {} } },
        }).promise;
        if (!z.object({ protocolVersion: z.literal(1) }).safeParse(result).success) throw new Error("protocol_mismatch");
      } catch (error) {
        if (error instanceof AcpRpcError && error.authenticationRequired) {
          await this.forceReset("authentication_required");
          throw error;
        }
        await this.forceReset("initialize_failed");
        throw new Error("ACP 初始化失败；请检查本机 agy 登录状态");
      }
    })();
    this.connecting = connecting;
    void connecting.finally(() => { if (this.connecting === connecting) this.connecting = undefined; }).catch(() => {});
    return connecting;
  }
  private request(method: string, params: unknown, options: AcpCallOptions & { timeout?: number } = {}): { rpcId: number; promise: Promise<unknown> } {
    const transport = this.transport;
    return this.rpc.request(async (id, mark) => {
      await Promise.resolve(); // Register the prompt before sending.
      if (!transport?.usable || this.transport !== transport) throw new Error("backend_unavailable");
      if (!mark()) return;
      try { await transport.send({ jsonrpc: "2.0", id, method, params }); }
      catch { throw new Error("backend_pipe_failed"); }
      try { options.onSent?.(); } catch { /* advisory */ }
    }, { ...options, timeoutMs: options.timeout ?? this.startupTimeoutMs, sleepAware: true, unref: true });
  }
  private receive(frame: JsonRpcMessage): void {
    try {
      if (frame.method === "session/update") {
        const params = z.object({ sessionId: z.string(), update: updateSchema }).parse(frame.params);
        if (isRelayedToolUpdate(params.update)) return;
        for (const handler of this.updates) handler(params.sessionId, params.update);
      } else if (frame.method === "session/request_permission" && frame.id !== undefined) {
        const req = { ...permissionSchema.parse(frame.params), rpcId: frame.id };
        if (!this.permissions.size) void this.respondPermission(frame.id, { outcome: "cancelled" }).catch(() => {});
        else for (const handler of this.permissions) handler(req);
      } else if (frame.method === "elicitation/create" && frame.id !== undefined) {
        const parsed = elicitationSchema.safeParse(frame.params);
        if (!parsed.success || !this.questions.size) {
          void this.respondElicitation(frame.id, { action: "decline" }).catch(() => {});
        } else for (const handler of this.questions) handler({ ...parsed.data, rpcId: frame.id });
      } else if (frame.method && frame.id !== undefined) {
        void this.transport?.send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not supported" } }).catch(() => {});
      } else if (!frame.method && frame.id !== undefined) {
        const e = frame.error;
        this.rpc.accept(frame.id, frame.result, e && AcpRpcError.from(e.code, e.message, e.data));
      }
    } catch { void this.forceReset("invalid_protocol").catch(() => {}); }
  }
  private async call(method: string, params: unknown, options?: AcpCallOptions): Promise<unknown> {
    if (options?.signal?.aborted) throw new Error("rpc_aborted");
    await this.ensureConnected();
    return this.request(method, params, { ...options, timeout: options?.timeoutMs }).promise;
  }
  async newSession(cwd: string, options?: AcpCallOptions & { ephemeral?: boolean }) { return sessionSchema.parse(await this.call("session/new", { cwd, mcpServers: this.mcpServers() }, options)); }
  private async restoreSession(method: "session/load" | "session/resume", sessionId: string, cwd: string) {
    const result = await this.call(method, { sessionId, cwd, mcpServers: this.mcpServers() });
    // ACP restore may omit sessionId, but a different explicit binding is never safe.
    if (result && typeof result === "object" && "sessionId" in result && result.sessionId !== sessionId)
      throw new Error("session_mismatch");
    return sessionSchema.parse({ ...(typeof result === "object" && result ? result : {}), sessionId });
  }
  async loadSession(sessionId: string, cwd: string) { return this.restoreSession("session/load", sessionId, cwd); }
  async resumeSession(sessionId: string, cwd: string) { return this.restoreSession("session/resume", sessionId, cwd); }
  async closeSession(sessionId: string, options?: AcpCallOptions): Promise<void> { await this.call("session/close", { sessionId }, options); }
  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    return normalizeSessionCwds(z.object({ sessions: z.array(sessionInfoSchema) }).parse(await this.call("session/list", { cwd })).sessions);
  }
  async setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]> {
    return z.object({ configOptions: z.array(configOptionSchema) }).parse(
      await this.call("session/set_config_option", { sessionId, configId, value }, options)).configOptions;
  }
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> } {
    const prompt = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const request = this.request("session/prompt", { sessionId, prompt }, { ...options, timeout: options?.timeoutMs ?? 0 });
    return { rpcId: request.rpcId, promise: request.promise.then(result => z.object({ stopReason: z.string(), usage: z.unknown().optional() }).parse(result)) };
  }
  async cancel(sessionId: string): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }
  async respondPermission(rpcId: RpcId, outcome: PermissionOutcome): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
  }
  async respondElicitation(rpcId: RpcId, result: ElicitationResult): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", id: rpcId, result });
  }
  forceReset(reason: string): Promise<void> {
    this.rpc.rejectAll("backend_reset");
    const old = this.transport;
    this.transport = undefined;
    for (const unsubscribe of this.unsubscribes) unsubscribe(); this.unsubscribes = [];
    if (!old) return this.resetting;
    this.resetting = old.close().catch(() => { log("backend_reset"); });
    for (const handler of this.disconnects) handler(reason);
    return this.resetting;
  }
  async dispose(): Promise<void> { this.disposed = true; await this.forceReset("shutdown"); }
}
