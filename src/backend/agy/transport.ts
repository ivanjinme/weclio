import { JsonlProcess } from "../stdio-process.js";
import { StringDecoder } from "node:string_decoder";
import { JsonlDecoder, MAX_FRAME_BYTES } from "../jsonl.js";
import { rpcSchema, type JsonRpcMessage } from "../types.js";
import { buildBackendChildEnv, type RuntimeBotRouting } from "../child-environment.js";
import { registerSecret } from "../../logger.js";

export interface OwnedTransport {
  readonly pid: number | undefined;
  readonly usable: boolean;
  send(frame: JsonRpcMessage, before?: () => boolean, sent?: () => void): Promise<void>;
  onMessage(handler: (frame: JsonRpcMessage) => void): () => void;
  onError(handler: (reason: string) => void): () => void;
  close(): Promise<void>;
}
export { MAX_FRAME_BYTES };
export const hasLoginUrl = (text: string): boolean =>
  /https?:\/\/[^\s"<>]*(?:accounts\.google\.|\/o\/oauth|\/oauth2?\/|\/authorize\?|\/login\?)[^\s"<>]*/i.test(text);

export class NdjsonDecoder extends JsonlDecoder {
  constructor(emit: (frame: JsonRpcMessage) => void, limit = MAX_FRAME_BYTES) {
    super(raw => {
      const parsed = rpcSchema.safeParse(raw);
      if (!parsed.success) throw new Error("invalid_frame");
      const frame = parsed.data;
      // Ordinary updates/results may discuss OAuth or contain source code with login URLs.
      // Decode JSON escapes before inspecting errors, never inspect application content.
      if (!frame.method && frame.error &&
        (frame.error.code === -32000 || hasLoginUrl(JSON.stringify(frame.error)))) throw new Error("authentication_required");
      if (frame.method === "session/request_permission" && frame.params && typeof frame.params === "object") {
        const params = frame.params as { toolCall?: Record<string, unknown> };
        if (params.toolCall && typeof params.toolCall === "object" && !("rawInput" in params.toolCall)) params.toolCall.rawInput = null;
      }
      emit(frame);
    }, limit, { eofTail: true, inspectLine(text) {
      if (!text.startsWith("{") && /https?:\/\//i.test(text)) throw new Error("authentication_required");
    } });
  }
}

export interface SpawnTransportOptions {
  binary: string; args?: string[]; cwd?: string; env?: NodeJS.ProcessEnv; runtimeRouting?: RuntimeBotRouting;
  /** Explicit opt-in for the isolated Gemini API factory only; never inherited. */
  geminiApiKey?: string;
}
export class StdioTransport implements OwnedTransport {
  private proc: JsonlProcess<JsonRpcMessage>;
  private messages = new Set<(frame: JsonRpcMessage) => void>();
  private errors = new Set<(reason: string) => void>();
  private alive = true;
  get pid() { return this.proc.pid; }
  get usable() { return this.alive; }
  constructor(options: SpawnTransportOptions) {
    const env = buildBackendChildEnv(options.env, options.runtimeRouting);
    if (options.geminiApiKey) {
      registerSecret(options.geminiApiKey);
      env.GEMINI_API_KEY = options.geminiApiKey;
    }
    const stderr = new StringDecoder("utf8");
    let tail = "";
    this.proc = new JsonlProcess({
      binary: options.binary, cwd: options.cwd, env,
      args: options.args ?? ["acp", "--disable-telemetry", "--process-per-session"],
      decoder: emit => new NdjsonDecoder(emit),
      frame: frame => { for (const handler of this.messages) handler(frame); },
      stderr: chunk => {
        const text = tail + stderr.write(chunk);
        if (hasLoginUrl(text)) this.fail("authentication_required");
        tail = text.slice(-4096);
      },
      fail: reason => this.fail(reason),
    });
  }
  private fail(reason: string): void {
    if (!this.alive) return;
    this.alive = false;
    for (const handler of this.errors) handler(reason);
    void this.close().catch(() => {});
  }
  onMessage(handler: (frame: JsonRpcMessage) => void): () => void { this.messages.add(handler); return () => this.messages.delete(handler); }
  onError(handler: (reason: string) => void): () => void { this.errors.add(handler); return () => this.errors.delete(handler); }
  send(frame: JsonRpcMessage, before?: () => boolean, sent?: () => void) { return this.proc.send(frame, before, sent); }
  close() { this.alive = false; return this.proc.reclaim(); }
}
