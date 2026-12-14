import type { spawn } from "node:child_process";
import { RpcChannel } from "../rpc-channel.js";
import { JsonlProcess } from "../stdio-process.js";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { JsonlDecoder, MAX_FRAME_BYTES } from "../jsonl.js";
import { buildBrainMcp, type BrainMcpOptions } from "../brain-mcp.js";
import { BackendRpcError, type AcpCallOptions } from "../types.js";
import { deniedInPlan, nativeMode, readTools, tools } from "./approvals.js";
import type { ApprovalMode as Mode } from "../../policy/permission-policy.js";
import { decodeFrame, invalid, type Frame } from "./protocol.js";

interface Options {
  noTools?: boolean;
  binary: string; env: NodeJS.ProcessEnv; cwd: string; spawn?: typeof spawn; brain?: BrainMcpOptions;
  mode: Mode; id: string; flag: "--session-id" | "--resume"; ephemeral: boolean; model?: string;
  frame(f: Frame): void; disconnect(): void;
}
export class ClaudeDecoder extends JsonlDecoder {
  constructor(emit: (frame: Frame) => void, limit = MAX_FRAME_BYTES) {
    super(raw => {
      const frame = decodeFrame(raw);
      if (frame) emit(frame);
    }, limit);
  }
}
const disconnected = () => new Error("claude_disconnected");

export class ClaudeProcess {
  private proc: JsonlProcess<Frame>;
  private root?: string;
  private rpc = new RpcChannel(() => this.fail(), 64);
  private closing?: Promise<void>;
  get pid() { return this.proc.pid; }
  get alive() { return !this.closing && this.proc.child.exitCode === null && !this.proc.child.signalCode; }
  constructor(private options: Options) {
    const plan = options.mode === "plan";
    const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages",
      "--permission-prompt-tool", "stdio", "--permission-mode", nativeMode(options.mode), "--setting-sources", "user", "--strict-mcp-config",
      "--settings", JSON.stringify({ permissions: { ask: [...tools, "mcp__*"] }, useAutoModeDuringPlan: false }),
      "--tools", options.noTools ? "" : (plan ? readTools : tools).join(","), options.flag, options.id];
    if (options.noTools) args.push("--safe-mode");
    if (plan) args.push("--disallowedTools", deniedInPlan.join(","));
    if (options.ephemeral) args.push("--no-session-persistence");
    if (options.model) args.push("--model", options.model);
    try {
      if (options.brain && options.brain.mcpEnabled !== false) {
        const server = buildBrainMcp(options.brain); if (!server) throw invalid();
        this.root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-claude-")));
        const file = resolve(this.root, "brain.json");
        const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
        writeFileSync(file, JSON.stringify({ mcpServers: { [server.name]: { type: "stdio", command: server.command, args: server.args, env } } }),
          { flag: "wx", mode: 0o600 });
        args.push("--mcp-config", file);
      }
      this.proc = new JsonlProcess({ ...options, args, gracefulExitMs: 250, waitForClose: true,
        decoder: emit => new ClaudeDecoder(emit), fail: () => this.fail(),
        frame: f => {
          if (f.type !== "control_response") return options.frame(f);
          const r = f.response, id = Number(r.request_id);
          if (String(id) !== r.request_id || !this.rpc.accept(id, r.subtype === "success" ? r.response : undefined,
              r.subtype === "error" ? BackendRpcError.from(-1, r.error) : undefined)) throw invalid();
        },
      });
    } catch { this.removeConfig(); throw disconnected(); }
  }
  private fail() {
    if (this.closing) return;
    void this.close().catch(() => {}); this.options.disconnect();
  }
  send(frame: object, onSent?: () => void, beforeWrite?: () => void) {
    if (!this.alive) throw disconnected();
    this.proc.enqueue(frame, onSent, beforeWrite);
  }
  call(subtype: string, fields: object = {}, options: AcpCallOptions = {}) {
    const query = subtype === "get_usage" || subtype === "get_context_usage";
    return this.rpc.request((id, mark) => {
      if (mark()) this.send({ type: "control_request", request_id: String(id), request: { subtype, ...fields } });
    }, { ...options, resetOnAbort: !query, resetOnTimeout: !query, onLateResult: query ? () => {} : undefined }).promise;
  }
  private removeConfig() { if (this.root) rmSync(this.root, { recursive: true, force: true }); }
  close() {
    this.rpc.rejectAll("claude_disconnected");
    return this.closing ??= this.proc.reclaim().finally(() => this.removeConfig());
  }
}
