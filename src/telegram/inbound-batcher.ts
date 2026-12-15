export interface InboundEntry { messageId: number; mediaGroupId?: string; textLength: number; seq?: number }
export interface InboundBatcherOptions<T, F = void> {
  messageBatchMs: number; albumDebounceMs: number; maxItems?: number; maxChars?: number; maxWaitMs?: number;
  onCollect?(chatKey: string, item: T, flight?: F): F;
  onFlush(chatKey: string, items: T[], flight?: F): Promise<void> | void;
  onDrop?(chatKey: string, flight?: F): void;
  onTyping?(chatKey: string, flight?: F): void;
  onError?(error: unknown): void;
}
interface PendingBatch<T, F> {
  items: T[]; chars: number; hasAlbum: boolean; flight?: F;
  debounceTimer?: ReturnType<typeof setTimeout>; maxWaitTimer?: ReturnType<typeof setTimeout>;
}
// This class owns only collection timers. The consumer owns asynchronous delivery ordering.
export class InboundBatcher<T extends InboundEntry, F = void> {
  private pending = new Map<string, PendingBatch<T, F>>();
  private seq = 0;
  private stopped = false;
  constructor(private options: InboundBatcherOptions<T, F>) {}
  enqueue(chatKey: string, item: T): Promise<void> | void {
    if (this.stopped) return;
    item = { ...item, seq: this.seq++ };
    const { messageBatchMs, albumDebounceMs } = this.options;
    let pending = this.pending.get(chatKey);
    if (!messageBatchMs && !item.mediaGroupId) {
      // Invoke both callbacks synchronously in FIFO order; do not await the older download.
      const previous = this.flush(chatKey);
      const current = this.options.onFlush(chatKey, [item], this.options.onCollect?.(chatKey, item));
      return Promise.all([previous, current]).then(() => {});
    }
    const maxItems = this.options.maxItems ?? 10, maxChars = this.options.maxChars ?? 32000;
    if (pending && (pending.items.length >= maxItems || (pending.items.length > 0 && pending.chars + item.textLength > maxChars) ||
      (!messageBatchMs && pending.items.at(-1)?.mediaGroupId !== item.mediaGroupId))) {
      this.backgroundFlush(chatKey); pending = undefined;
    }
    if (!pending) {
      pending = { items: [], chars: 0, hasAlbum: false };
      this.pending.set(chatKey, pending);
      pending.maxWaitTimer = setTimeout(() => this.backgroundFlush(chatKey),
        this.options.maxWaitMs ?? Math.max(3000, Math.max(albumDebounceMs, messageBatchMs) * 3));
      pending.maxWaitTimer.unref();
    }
    pending.items.push(item); pending.chars += item.textLength;
    pending.hasAlbum ||= !!item.mediaGroupId;
    pending.flight = this.options.onCollect?.(chatKey, item, pending.flight);
    if (pending.items.length >= maxItems) return this.flush(chatKey);
    this.options.onTyping?.(chatKey, pending.flight);
    clearTimeout(pending.debounceTimer);
    const delay = item.mediaGroupId || pending.hasAlbum ? Math.max(albumDebounceMs, messageBatchMs) : messageBatchMs;
    pending.debounceTimer = setTimeout(() => this.backgroundFlush(chatKey), delay);
    pending.debounceTimer.unref();
  }
  private backgroundFlush(chatKey: string): void {
    try { void Promise.resolve(this.flush(chatKey)).catch(error => this.options.onError?.(error)); }
    catch (error) { this.options.onError?.(error); }
  }
  flush(chatKey: string): Promise<void> | void {
    const pending = this.pending.get(chatKey);
    if (!pending) return;
    this.clearChat(chatKey); // Detach before onFlush, including on reentrant enqueue.
    const items = pending.items;
    const ordered: T[] = [];
    for (let start = 0; start < items.length;) {
      let end = start + 1;
      const group = items[start]!.mediaGroupId;
      if (group) while (end < items.length && items[end]!.mediaGroupId === group) end++;
      ordered.push(...items.slice(start, end).sort((a, b) => a.messageId - b.messageId));
      start = end;
    }
    return this.options.onFlush(chatKey, ordered, pending.flight);
  }
  drop(chatKey: string): boolean {
    const pending = this.pending.get(chatKey);
    if (!pending) return false;
    this.clearChat(chatKey);
    this.options.onDrop?.(chatKey, pending.flight);
    return true;
  }
  clearChat(chatKey: string): void {
    const pending = this.pending.get(chatKey);
    if (!pending) return;
    clearTimeout(pending.debounceTimer); clearTimeout(pending.maxWaitTimer);
    this.pending.delete(chatKey);
  }
  hasPending(chatKey: string): boolean { return this.pending.has(chatKey); }
  dispose(): void {
    this.stopped = true;
    for (const key of this.pending.keys()) this.clearChat(key);
  }
}
