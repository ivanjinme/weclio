import { randomBytes } from "node:crypto";
import { InlineKeyboard } from "grammy";
import { ProviderActions, type ProviderActionKind } from "./provider-actions.js";
import { parseChatKey } from "./topics.js";
import { MENU_TTL, MEMORY_TTL, type TelegramUiHost } from "./ui-host.js";

export interface BotMenu {
  messageId: number; expires: number; version: number; sessionId?: string;
  choices: Map<string, { id: string; value: string }>;
}
export interface BotSessionMenu {
  messageId: number; expires: number; sessions: import("../backend/types.js").SessionInfo[]; version: number;
}
export interface BotMemoryAction {
  chatKey: string; sessionId: string; messageId: number; text: string; expires: number;
}

type RegistryHost = Pick<TelegramUiHost, "bot" | "manager" | "tr" | "send" | "deliver" | "removeProviderButtons" |
  "isTopicDeleted" | "shutdownSignal">;

export function createUiRegistry(host: RegistryHost) {
  const { bot, manager, tr, send, deliver, removeProviderButtons, isTopicDeleted, shutdownSignal } = host;
  const providerActions = new ProviderActions();
  let providerEpoch = 0;
  const menus = new Map<string, BotMenu>();
  const sessionMenus = new Map<string, BotSessionMenu>();
  const memoryActions = new Map<string, BotMemoryAction>();
  const open = (chatKey: string) => !shutdownSignal.aborted && !isTopicDeleted(chatKey);

  const clearProviderCards = (chatKey?: string) => {
    const cards = providerActions.clear(chatKey), seen = new Set<string>();
    for (const card of cards) {
      const id = card.chatKey + ":" + card.messageId;
      if (seen.has(id) || isTopicDeleted(card.chatKey)) continue;
      seen.add(id); deliver(() => removeProviderButtons(card.chatKey, card.messageId));
    }
  };
  const providerName = (chatKey: string, provider = manager.activeProvider()) => tr(chatKey, provider === "gemini_api" ? "providerApi" : "providerSubscription");
  const providerCard = async (chatKey: string, text: string, kinds: ProviderActionKind[], live: () => boolean, revision?: number) => {
    if (!live()) return;
    const provider = manager.activeProvider(), epoch = providerEpoch;
    const message = await send(chatKey, text);
    if (!live() || epoch !== providerEpoch) return;
    const keyboard = new InlineKeyboard();
    const labels = { api: "providerApiButton", retry: "providerRetryButton", sub: "providerSubButton", keep: "providerKeepButton" } as const;
    for (const kind of kinds) keyboard.text(tr(chatKey, labels[kind]), providerActions.add({
      kind, chatKey, messageId: message.message_id, provider, epoch, revision,
    })).row();
    try {
      await bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, message.message_id, { reply_markup: keyboard });
    } catch (error) {
      providerActions.clear(chatKey, message.message_id); throw error;
    }
    if (!live() || epoch !== providerEpoch) {
      providerActions.clear(chatKey, message.message_id);
      await removeProviderButtons(chatKey, message.message_id);
    }
  };

  const clearChat = (chatKey: string) => {
    providerActions.clear(chatKey);
    menus.delete(chatKey); sessionMenus.delete(chatKey);
    for (const [token, action] of memoryActions) if (action.chatKey === chatKey) memoryActions.delete(token);
  };
  const invalidateProvider = () => { providerEpoch++; clearProviderCards(); };
  const clearSessionCards = () => {
    // Backend-independent proposal menus remain valid across provider changes.
    for (const [chatKey, menu] of [...menus, ...sessionMenus]) deliver(() => removeProviderButtons(chatKey, menu.messageId));
    menus.clear(); sessionMenus.clear();
    for (const action of memoryActions.values()) deliver(() => removeProviderButtons(action.chatKey, action.messageId));
    memoryActions.clear();
  };
  const prune = () => {
    const now = Date.now();
    for (const store of [menus, sessionMenus, memoryActions]) {
      for (const [key, item] of store) if (item.expires <= now) store.delete(key);
    }
    providerActions.prune();
  };
  const newMemoryToken = () => {
    prune();
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (memoryActions.has(token));
    return token;
  };

  return {
    clearChat, invalidateProvider, clearSessionCards, prune, clearProviderCards, providerName, providerCard, newMemoryToken,
    getProviderEpoch: () => providerEpoch,
    consumeProvider: providerActions.consume.bind(providerActions),
    rememberMenu(chatKey: string, menu: Omit<BotMenu, "expires">) {
      if (open(chatKey)) menus.set(chatKey, { ...menu, expires: Date.now() + MENU_TTL });
    },
    rememberSessions(chatKey: string, menu: Omit<BotSessionMenu, "expires">) {
      if (open(chatKey)) sessionMenus.set(chatKey, { ...menu, expires: Date.now() + MENU_TTL });
    },
    rememberMemory(token: string, action: Omit<BotMemoryAction, "expires">) {
      if (open(action.chatKey)) memoryActions.set(token, { ...action, expires: Date.now() + MEMORY_TTL });
    },
    // Callbacks check the message binding and expiry before consuming. An
    // expired memory action is still needed to remove the original keyboard.
    getMemory: (token: string) => memoryActions.get(token),
    getMenu: (chatKey: string) => menus.get(chatKey),
    getSessions: (chatKey: string) => sessionMenus.get(chatKey),
    removeMemory: (token: string) => memoryActions.delete(token),
    removeMenu: (chatKey: string) => menus.delete(chatKey),
    removeSessions: (chatKey: string) => sessionMenus.delete(chatKey),
    abortPending: () => { providerActions.clear(); },
    dispose: () => { providerActions.clear(); menus.clear(); sessionMenus.clear(); memoryActions.clear(); },
  };
}

export type UiRegistry = ReturnType<typeof createUiRegistry>;
