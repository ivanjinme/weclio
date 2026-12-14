import { randomBytes } from "node:crypto";
import { UiError, UiErrorCode } from "../../i18n.js";
import { redactSecrets } from "../../logger.js";
import type { HistoryOrigin } from "../memory/history.js";
import {
  MAX_TASK_QUEUE_SIZE, MAX_TASK_TEXT_CHARS,
  type BridgeEvent, type QueuedTask, type Runtime,
} from "./types.js";

export interface TaskQueueHost {
  readonly controls: import("./chat-control.js").ChatControl;
  isStopping(): boolean;
  isSwitching(): boolean;
  readonly runtimes: ReadonlyMap<string, Runtime>;
  runtime(chatKey: string): Runtime;
  now(): number;
  ensure(r: Runtime, chatKey: string, gen: number, at?: number): Promise<void>;
  resetIdle(chatKey: string): void;
  userInput(chatKey: string): void;
  startPrompt(chatKey: string, r: Runtime, text: string, options?: { origin?: HistoryOrigin; interactiveAt?: number }): void;
  emit(event: BridgeEvent): void;
}

/** Explicit per-chat FIFO task queue: drains one prompt at a time when the chat is idle. */
export class SessionTaskQueue {
  constructor(private readonly host: TaskQueueHost) {}

  list(chatKey: string): { items: QueuedTask[]; paused: boolean } {
    const r = this.host.runtimes.get(chatKey);
    return { items: r?.taskQueue.map(item => ({ ...item })) ?? [], paused: r?.queuePaused ?? false };
  }

  enqueue(chatKey: string, text: string): Promise<{ position: number; item?: QueuedTask } | undefined> {
    if (!text.trim() || text.length > MAX_TASK_TEXT_CHARS) return Promise.reject(new UiError(UiErrorCode.TaskTextInvalid));
    const createdAt = this.host.now();
    this.host.resetIdle(chatKey);
    return this.host.controls.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey);
      if (!r.tracker.activeTurn && !r.compactFlushPending && !r.taskQueue.length && !r.queuePaused) {
        await this.host.ensure(r, chatKey, gen, createdAt); this.host.controls.checkGeneration(chatKey, gen);
        this.host.userInput(chatKey); this.host.startPrompt(chatKey, r, text, { interactiveAt: createdAt });
        return { position: 0 };
      }
      if (r.taskQueue.length >= MAX_TASK_QUEUE_SIZE) throw new UiError(UiErrorCode.QueueFull);
      const item = { id: randomBytes(4).toString("hex"), text, preview: redactSecrets(text).replace(/\s+/g, " ").slice(0, 80), createdAt };
      r.taskQueue.push(item); this.schedule(chatKey, r);
      return { position: r.taskQueue.length, item: { ...item } };
    }, undefined);
  }

  remove(chatKey: string, idOrIndex: string | number): boolean {
    const r = this.host.runtimes.get(chatKey); if (!r) return false;
    const index = typeof idOrIndex === "number" ? idOrIndex - 1 : r.taskQueue.findIndex(item => item.id === idOrIndex);
    if (!Number.isInteger(index) || index < 0 || index >= r.taskQueue.length) return false;
    r.taskQueue.splice(index, 1); if (!r.taskQueue.length) r.queuePaused = false; this.host.resetIdle(chatKey); return true;
  }

  clear(chatKey: string, notify = false): void {
    const r = this.host.runtimes.get(chatKey); if (!r) return;
    const count = r.taskQueue.length;
    r.taskQueue = []; r.queuePaused = false; r.queueDrain = undefined; this.host.resetIdle(chatKey);
    if (notify && count) this.host.emit({ kind: "notice", chatKey, code: "queueCleared", values: { count } });
  }

  resume(chatKey: string): void {
    const r = this.host.runtimes.get(chatKey); if (!r || this.host.isStopping() || this.host.isSwitching()) return;
    r.queuePaused = false; this.host.resetIdle(chatKey); this.schedule(chatKey, r);
  }

  pause(chatKey: string, r: Runtime): void {
    if (!r.taskQueue.length || r.queuePaused) return;
    r.queuePaused = true;
    this.host.emit({ kind: "queue-paused", chatKey, count: r.taskQueue.length });
  }

  schedule(chatKey: string, r: Runtime): void {
    const ready = () => !this.host.isStopping() && !this.host.isSwitching() && this.host.runtimes.get(chatKey) === r &&
      !r.tracker.activeTurn && !r.compactFlushPending && !r.queuePaused && !!r.taskQueue.length;
    if (r.queueDrain || !ready()) return;
    const token = Symbol(), gen = this.host.controls.generation(chatKey); r.queueDrain = token;
    setImmediate(() => {
      void this.host.controls.guarded(chatKey, async () => {
        if (r.queueDrain !== token || this.host.controls.generation(chatKey) !== gen || !ready()) return;
        await this.host.ensure(r, chatKey, gen); this.host.controls.checkGeneration(chatKey, gen);
        if (r.queueDrain !== token || !ready()) return;
        const item = r.taskQueue[0]!, revision = r.inputRevision;
        this.host.emit({ kind: "queue-dispatched", chatKey, item: { ...item }, remaining: r.taskQueue.length - 1 });
        if (r.queueDrain !== token || !ready() || r.taskQueue[0] !== item || r.inputRevision !== revision) return;
        r.taskQueue.shift();
        try { this.host.userInput(chatKey); this.host.startPrompt(chatKey, r, item.text, { origin: "interactive", interactiveAt: item.createdAt }); }
        catch (error) { r.taskQueue.unshift(item); throw error; }
      }, undefined).catch(() => this.pause(chatKey, r)).finally(() => {
        if (r.queueDrain === token) { r.queueDrain = undefined; this.schedule(chatKey, r); }
      });
    });
  }
}
