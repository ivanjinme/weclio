import { randomBytes } from "node:crypto";
import { parseChatKey, isThreadNotFoundError } from "./topics.js";
import type { InlineKeyboard } from "grammy";
import type { FormattedChunk } from "./formatter.js";
import type { TelegramUiHost } from "./ui-host.js";

export interface BoundCardAction {
  chatKey: string;
  messageId: number;
  expires: number;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Bounded, TTL-scoped store for Telegram inline-keyboard callback tokens bound to `(chatKey, messageId)`. */
export class CardActionStore<T extends BoundCardAction> {
  private readonly items = new Map<string, T>();

  constructor(
    private readonly maxSize: number,
    private readonly defaultTtlMs: number,
    private readonly tokenBytes = 8,
    private readonly now: () => number = () => Date.now(),
    private readonly onPending?: () => void,
  ) {
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) throw new RangeError("CardActionStore maxSize must be a positive safe integer");
    if (!Number.isSafeInteger(tokenBytes) || tokenBytes < 1) throw new RangeError("CardActionStore tokenBytes must be a positive safe integer");
    if (!Number.isFinite(defaultTtlMs) || defaultTtlMs < 0) throw new RangeError("CardActionStore defaultTtlMs must be a finite non-negative number");
  }

  get size(): number { return this.items.size; }
  has(token: string): boolean { return this.items.has(token); }
  get(token: string): T | undefined { return this.items.get(token); }
  entries(): IterableIterator<[string, T]> { return this.items.entries(); }
  values(): IterableIterator<T> { return this.items.values(); }

  /** Generate a candidate hex token unused in the store or `exclude` (does not create an in-flight reservation). */
  reserveToken(exclude?: ReadonlySet<string>): string {
    let token: string;
    do { token = randomBytes(this.tokenBytes).toString("hex"); }
    while (this.items.has(token) || exclude?.has(token));
    return token;
  }

  /** Local to one send. A failed or invalidated send never publishes tokens. */
  draft(chatKey: string, expiresAt?: number) {
    type Item = DistributiveOmit<T, keyof BoundCardAction>;
    const pending = new Map<string, Item>();
    return {
      get size() { return pending.size; },
      add: (item: Item) => {
        const token = this.reserveToken(new Set(pending.keys()));
        pending.set(token, item);
        return token;
      },
      bind: (messageId: number) => {
        for (const [token, item] of pending) this.remember(token,
          { ...item, chatKey, messageId } as DistributiveOmit<T, "expires">, { expiresAt, evictMessage: true });
        pending.clear();
      },
    };
  }

  remember(
    token: string,
    action: DistributiveOmit<T, "expires">,
    options?: { ttlMs?: number; evictMessage?: boolean; expiresAt?: number },
  ): T {
    this.prune();
    while (this.items.size >= this.maxSize) {
      const oldestKey = this.items.keys().next().value!;
      if (options?.evictMessage) {
        const oldest = this.items.get(oldestKey)!;
        this.deleteMessage(oldest.chatKey, oldest.messageId);
      } else {
        this.items.delete(oldestKey);
      }
    }
    const entry = { ...action, expires: options?.expiresAt ?? (this.now() + (options?.ttlMs ?? this.defaultTtlMs)) } as unknown as T;
    this.items.set(token, entry);
    if (this.items.size === 1) this.onPending?.();
    return entry;
  }

  add(
    action: DistributiveOmit<T, "expires">,
    options?: { ttlMs?: number; evictMessage?: boolean; expiresAt?: number },
  ): string {
    const token = this.reserveToken();
    this.remember(token, action, options);
    return token;
  }

  getBound(
    token: string,
    chatKey: string,
    messageId: number | undefined,
    options?: { allowExpired?: boolean; match?: (action: T) => boolean },
  ): T | undefined {
    if (!options?.allowExpired) this.prune();
    const action = this.items.get(token);
    if (!action || action.chatKey !== chatKey || action.messageId !== messageId) return undefined;
    if (!options?.allowExpired && action.expires <= this.now()) return undefined;
    if (options?.match && !options.match(action)) return undefined;
    return action;
  }

  /** Validate binding and synchronously consume either the single token or every sibling bound to the same message. */
  consume(
    token: string,
    chatKey: string,
    messageId: number | undefined,
    options?: { consumeMessage?: boolean; allowExpired?: boolean; match?: (action: T) => boolean },
  ): T | undefined {
    const action = this.getBound(token, chatKey, messageId, options);
    if (!action) return undefined;
    if (options?.consumeMessage) this.deleteMessage(chatKey, action.messageId);
    else this.items.delete(token);
    return action;
  }

  delete(token: string): boolean { return this.items.delete(token); }

  deleteMatching(predicate?: (action: T) => boolean): T[] {
    const removed: T[] = [];
    for (const [token, action] of this.items) {
      if (predicate && !predicate(action)) continue;
      this.items.delete(token);
      removed.push(action);
    }
    return removed;
  }

  deleteMessage(chatKey: string, messageId: number): T[] {
    return this.deleteMatching(action => action.chatKey === chatKey && action.messageId === messageId);
  }

  deleteChat(chatKey: string): T[] {
    return this.deleteMatching(action => action.chatKey === chatKey);
  }

  prune(): number {
    const cutoff = this.now();
    for (const [token, action] of this.items) {
      if (action.expires <= cutoff) this.items.delete(token);
    }
    return this.size;
  }

  clear(): void { this.items.clear(); }
}

/** Buttons live only on the final message, including on a plain-text fallback. */
export async function sendCard(host: TelegramUiHost, key: string, chunks: FormattedChunk[], keyboard?: InlineKeyboard, signal?: AbortSignal) {
  let messageId = 0;
  for (const chunk of chunks) {
    const reply_markup = chunk === chunks.at(-1) ? keyboard : undefined;
    const sent = await host.sendFormatted(chunk, (body, parse_mode) =>
      host.sendText(key, body, { parse_mode, reply_markup }, signal), undefined, signal);
    messageId = sent.message_id;
  }
  return messageId;
}

/** Clear inline keyboard buttons on a bound Telegram card without throwing on delivery failures. */
export async function clearCardButtons(
  host: Pick<TelegramUiHost, "bot" | "deliveryError">,
  chatKey: string,
  messageId: number,
): Promise<{ threadNotFound: boolean }> {
  try {
    await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, messageId, { reply_markup: { inline_keyboard: [] } });
    return { threadNotFound: false };
  } catch (error) {
    host.deliveryError(error);
    return { threadNotFound: isThreadNotFoundError(error) };
  }
}
