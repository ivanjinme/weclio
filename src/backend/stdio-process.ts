import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { captureProcessFingerprint, type ProcessFingerprint } from "../core/process-fingerprint.js";
import { MAX_FRAME_BYTES } from "./jsonl.js";
import { stopProcessGroup, type GroupStopOptions } from "./process-group.js";

interface Options<T> {
  binary: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; spawn?: typeof spawn;
  captureFingerprint?: (pid?: number) => ProcessFingerprint | undefined;
  stopGroup?: (pid: number | undefined, options: GroupStopOptions) => Promise<void>;
  decoder(emit: (frame: T) => void): { push(data: Buffer): void; end(): void };
  frame(value: T): void; fail(reason: string): void; stderr?(chunk: Buffer): void;
  maxOutput?: number; drainMs?: number; gracefulExitMs?: number; waitForClose?: boolean;
}

export class DeliveryError extends Error {
  constructor(readonly sent: boolean, reason: string) { super(reason); }
}

/** One detached process per generation. Protocol callbacks never migrate to its replacement. */
export class JsonlProcess<T> {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly startTime?: string;
  private closed = Promise.withResolvers<void>();
  private closing?: Promise<void>;
  private drain?: NodeJS.Timeout;
  private writes = Promise.resolve();
  get pid() { return this.child.pid; }
  constructor(private options: Options<T>) {
    const decoder = options.decoder(frame => { if (!this.closing) options.frame(frame); });
    const child = this.child = (options.spawn ?? spawn)(options.binary, options.args, {
      cwd: options.cwd, env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    this.startTime = (options.captureFingerprint ?? captureProcessFingerprint)(child.pid)?.startTime;
    let bytes = 0;
    const decode = (chunk?: Buffer) => {
      if (this.closing) return;
      try {
        if (chunk && options.maxOutput && (bytes += chunk.length) > options.maxOutput) return this.fail("frame_too_large");
        if (chunk) decoder.push(chunk); else { decoder.end(); this.fail("backend_eof"); }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        this.fail(["authentication_required", "frame_too_large", "invalid_frame"].includes(reason) ? reason : "invalid_protocol");
      }
    };
    child.stdout.on("data", decode).once("end", () => decode());
    child.stderr.on("data", (chunk: Buffer) => options.stderr?.(chunk));
    child.on("error", () => this.fail("backend_spawn_failed"));
    child.once("close", () => { clearTimeout(this.drain); this.closed.resolve(); this.fail("backend_closed"); });
    // A descendant may keep stdout open indefinitely after the leader exits.
    child.once("exit", () => this.pipeError());
    child.stdin.on("error", () => this.pipeError());
    for (const stream of [child.stdout, child.stderr]) stream.on("error", () => this.fail("backend_pipe_failed"));
  }
  private fail(reason: string) { if (!this.closing) this.options.fail(reason); }
  private pipeError() {
    if (!this.closing) this.drain ??= setTimeout(() => {
      this.fail("backend_pipe_failed");
      void this.reclaim().catch(() => {});
    }, this.options.drainMs ?? 1000).unref();
  }
  /** Bounded synchronous enqueue for protocols that must reply inside the frame callback. */
  enqueue(frame: object, sent?: () => void, before?: () => void) {
    const line = JSON.stringify(frame) + "\n", size = Buffer.byteLength(line), input = this.child.stdin;
    if (size > MAX_FRAME_BYTES) throw new DeliveryError(false, "frame_too_large");
    if (this.closing || !input.writable || input.writableLength + size > MAX_FRAME_BYTES) {
      this.fail("backend_pipe_failed"); throw new DeliveryError(false, "backend_unavailable");
    }
    before?.();
    input.write(line, error => {
      if (error) this.pipeError();
      else try { sent?.(); } catch { /* advisory */ }
    });
  }
  /** Await callback AND drain; cancelled queued RPCs can withdraw before the first byte. */
  send(frame: object, before?: () => boolean, sent?: () => void): Promise<void> {
    let line: string;
    try { line = JSON.stringify(frame) + "\n"; } catch { return Promise.reject(new DeliveryError(false, "invalid_request")); }
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) return Promise.reject(new DeliveryError(false, "frame_too_large"));
    const job = this.writes.then(() => new Promise<void>((resolve, reject) => {
      const stream = this.child.stdin;
      if (this.closing || stream.destroyed || !stream.writable) return reject(new DeliveryError(false, "backend_unavailable"));
      if (before && !before()) return resolve();
      let written = false, drained = false, finished = false;
      const cleanup = () => { stream.off("drain", drain); stream.off("close", fail); stream.off("error", fail); };
      const done = () => {
        if (finished || !written || !drained) return;
        finished = true;
        cleanup(); try { sent?.(); } catch { /* advisory */ } resolve();
      };
      const fail = () => { finished = true; cleanup(); reject(new DeliveryError(true, "backend_pipe_failed")); };
      const drain = () => { drained = true; done(); };
      stream.once("error", fail); stream.once("close", fail);
      try {
        if (stream.write(line, error => { if (error) fail(); else { written = true; done(); } })) drain();
        else if (!finished) stream.once("drain", drain);
      } catch { fail(); }
    }));
    this.writes = job.catch(() => {});
    return job;
  }
  reclaim() {
    return this.closing ??= Promise.resolve().then(async () => {
      clearTimeout(this.drain);
      const child = this.child, o = this.options;
      const wait = (ms: number) => new Promise<boolean>(resolve => {
        const timer = setTimeout(resolve, ms, false);
        void this.closed.promise.then(() => { clearTimeout(timer); resolve(true); });
      });
      try {
        if (!child.stdin.destroyed) child.stdin.end();
        if (child.exitCode === null && !child.signalCode) await wait(o.gracefulExitMs ?? 100);
        await (o.stopGroup ?? stopProcessGroup)(this.pid, { expectedStartTime: this.startTime, ...(o.waitForClose ? { graceMs: 300 } : {}) });
        if (o.waitForClose && !await wait(1000)) throw new Error("backend_cleanup_failed");
      } finally { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); }
    });
  }
}
