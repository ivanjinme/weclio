import type { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { JsonlProcess } from "../stdio-process.js";
import { RpcChannel } from "../rpc-channel.js";
import { JsonlDecoder, MAX_FRAME_BYTES } from "../jsonl.js";
import { BackendRpcError, type AcpCallOptions, type RpcId } from "../types.js";

export type Fields = Record<string, unknown>;
export const object = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);
export const validId = (v: unknown): v is string => typeof v === "string" && /^[\w.:/-]{1,256}$/.test(v);
export type EventFrame = { method: string; params: Fields; id?: RpcId };
type Reply = { id: RpcId; result?: unknown; error?: { code: number; message: string } };

/** Codex omits the JSON-RPC version. Do not accept ambiguous request/response hybrids. */
export class CodexDecoder extends JsonlDecoder {
  constructor(emit: (frame: EventFrame | Reply) => void, limit = MAX_FRAME_BYTES) {
    super(f => {
      const { id, method, error, params } = f;
      if (f.jsonrpc !== undefined && f.jsonrpc !== "2.0" || id !== undefined &&
          !(typeof id === "string" && id.length > 0 && id.length <= 256 || typeof id === "number" && Number.isSafeInteger(id)))
        throw new Error("invalid_frame");
      if (typeof method === "string" && method && !("error" in f || "result" in f)) {
        emit({ method, id, params: object(params) ? params : {} });
      } else if (id !== undefined && !("method" in f || "params" in f) && ("result" in f) !== ("error" in f) &&
          (!("error" in f) || object(error) && Number.isSafeInteger(error.code) && typeof error.message === "string")) {
        emit(f as Reply);
      } else throw new Error("invalid_frame");
    }, limit);
  }
}

export interface ServerOptions {
  binary: string; env: NodeJS.ProcessEnv; cwd?: string; spawn?: typeof spawn;
  timeoutMs: number; signal: AbortSignal; maxOutput?: number;
  onFrame(server: CodexServer, frame: EventFrame): void;
  onDisconnect(server: CodexServer): void;
}
const sqliteBusy = /sqlite_state_initialization|database is locked/i;
const disconnected = () => new Error("codex_disconnected");

export class CodexServer {
  private proc: JsonlProcess<EventFrame | Reply>;
  private rpc = new RpcChannel(() => this.fail());
  private cleanup?: Promise<void>;
  sqliteContention = false;
  stderrBytes = 0;
  get exitCode() { return this.proc.child.exitCode; }
  get exitSignal() { return this.proc.child.signalCode; }
  get pid() { return this.proc.pid; }
  get alive() { return !this.cleanup; }
  constructor(private options: ServerOptions) {
    let tail = "";
    this.proc = new JsonlProcess({ ...options, args: ["app-server", "--stdio"], gracefulExitMs: 180, waitForClose: true,
      decoder: emit => new CodexDecoder(emit, options.maxOutput ? 256 * 1024 : MAX_FRAME_BYTES),
      frame: frame => {
        if ("method" in frame) return options.onFrame(this, frame);
        const e = frame.error;
        if (e && sqliteBusy.test(e.message)) this.sqliteContention = true;
        this.rpc.accept(frame.id, frame.result, e && BackendRpcError.from(e.code, e.message));
      },
      fail: () => this.fail(),
      stderr: chunk => {
        this.stderrBytes += chunk.length;
        if (options.maxOutput && this.stderrBytes > 1024 * 1024) return this.fail();
        const text = tail + chunk.toString("utf8");
        tail = text.slice(-64);
        if (sqliteBusy.test(text)) this.sqliteContention = true;
      },
    });
  }
  private fail() {
    if (!this.alive) return;
    void this.close().catch(() => {});
    this.options.onDisconnect(this);
  }
  send(frame: Fields, onSent?: () => void) {
    if (!this.alive) throw disconnected();
    this.proc.enqueue(frame, onSent);
  }
  call(method: string, params: Fields, options: AcpCallOptions = {}, accept?: (value: unknown) => void) {
    return this.rpc.request((id, mark) => {
      if (mark()) this.send({ id, method, params }, options.onSent);
    }, { ...options, accept }).promise;
  }
  close() {
    this.rpc.rejectAll("codex_disconnected");
    return this.cleanup ??= this.proc.reclaim();
  }
}

/** Only initialization and preflight may be retried. A turn must never be replayed. */
export async function startServer(options: ServerOptions, prepare?: (server: CodexServer, signal: AbortSignal) => Promise<void>) {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const server = new CodexServer(options);
    try {
      const hello = await server.call("initialize", {
        clientInfo: { name: "wanda", version: "1" }, capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
      }, { signal, timeoutMs: options.timeoutMs });
      if (!object(hello)) throw new Error("codex_invalid_initialize");
      server.send({ method: "initialized" });
      await prepare?.(server, signal);
      signal.throwIfAborted();
      if (!server.alive) throw disconnected();
      return server;
    } catch (error) {
      await server.close();
      if (!server.sqliteContention || attempt >= 2 || signal.aborted) throw error;
      await delay(100 * (attempt + 1), undefined, { signal });
    }
  }
}
