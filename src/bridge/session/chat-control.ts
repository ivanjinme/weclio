import { UiError, UiErrorCode } from "../../i18n.js";
import { StaleChatOperation } from "./types.js";

/** One synchronous reservation per chat. A deletion invalidates older work before
 * waiting on the queue; a settling job may release only its own reservation. */
export class ChatControl {
  readonly queues = new Map<string, Promise<unknown>>();
  readonly generations = new Map<string, number>();
  private nextGeneration = 0;
  private deleting = new Map<string, number>();

  constructor(private host: {
    hasRuntime(key: string): boolean;
    isSwitching(): boolean;
    isStopping(): boolean;
  }) {}

  beginDeletion(key: string): () => void {
    const generation = ++this.nextGeneration;
    this.generations.set(key, generation);
    this.deleting.set(key, generation);
    return () => { if (this.deleting.get(key) === generation) this.deleting.delete(key); };
  }
  isDeleting(key: string): boolean { return this.deleting.has(key); }
  generation(chatKey: string): number { return this.generations.get(chatKey) ?? 0; }
  checkGeneration(chatKey: string, gen: number): void {
    if (this.generation(chatKey) !== gen) throw new StaleChatOperation();
  }
  private pruneGenerations(): void {
    for (const key of this.generations.keys()) {
      if (this.generations.size <= 1024) break;
      if (!this.queues.has(key) && !this.host.hasRuntime(key)) this.generations.delete(key);
    }
  }
  guarded<T>(chatKey: string, action: (gen: number) => Promise<T>, expired: T): Promise<T> {
    const gen = this.generation(chatKey);
    return this.control(chatKey, async () => {
      try { this.checkGeneration(chatKey, gen); return await action(gen); }
      catch (error) { if (error instanceof StaleChatOperation || this.generation(chatKey) !== gen) return expired; throw error; }
    });
  }

  control<T>(chatKey: string, action: () => Promise<T>): Promise<T> {
    if (this.host.isSwitching()) return Promise.reject(new UiError(UiErrorCode.ProviderSwitching));
    const previous = this.queues.get(chatKey) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(() => {
      if (this.host.isStopping()) throw new UiError(UiErrorCode.Stopping);
      return action();
    });
    this.queues.set(chatKey, job);
    void job.finally(() => {
      if (this.queues.get(chatKey) === job) this.queues.delete(chatKey);
      this.pruneGenerations();
    }).catch(() => {});
    return job;
  }
}
