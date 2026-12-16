import { CardActionStore } from "./action-store.js";
import { InlineKeyboard } from "grammy";
import { ProviderActions, type ProviderActionKind } from "./provider-actions.js";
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
  "isTopicDeleted" | "shutdownSignal" | "ensureUiPrune">;

export function createUiRegistry(host: RegistryHost) {
  const { manager, tr, send, deliver, removeProviderButtons, isTopicDeleted, shutdownSignal } = host;
  const providerActions = new ProviderActions(undefined, host.ensureUiPrune);
  let providerEpoch = 0;
  const menus = new CardActionStore<BotMenu & { chatKey: string }>(256, MENU_TTL, 8, undefined, host.ensureUiPrune);
  const sessionMenus = new CardActionStore<BotSessionMenu & { chatKey: string }>(256, MENU_TTL, 8, undefined, host.ensureUiPrune);
  const memoryActions = new CardActionStore<BotMemoryAction>(256, MEMORY_TTL, 4, undefined, host.ensureUiPrune);
  const open = (chatKey: string) => !shutdownSignal.aborted && !isTopicDeleted(chatKey);

  const clearProviderCards = (chatKey?: string) => {
    const cards = providerActions.clear(chatKey), seen = new Set<string>();
    for (const card of cards) {
      const id = card.chatKey + ":" + card.messageId;
      if (seen.has(id) || isTopicDeleted(card.chatKey)) continue;
      seen.add(id); deliver(() => removeProviderButtons(card.chatKey, card.messageId));
    }
  };
  const providerName = (chatKey: string, provider = manager.activeProvider()) => tr(chatKey, provider === "subscription" ? "providerSubscription" : "providerApi");
  const providerCard = async (chatKey: string, text: string, kinds: ProviderActionKind[], live: () => boolean, revision?: number) => {
    if (!live()) return;
    const provider = manager.activeProvider(), epoch = providerEpoch;
    const keyboard = new InlineKeyboard(), draft = providerActions.draft(chatKey);
    const labels = { api: "providerApiButton", retry: "providerRetryButton", sub: "providerSubButton", keep: "providerKeepButton" } as const;
    for (const kind of kinds) keyboard.text(tr(chatKey, labels[kind]),
      "pv:" + kind + ":" + draft.add({ kind, provider, epoch, revision })).row();
    const message = await send(chatKey, text, keyboard);
    if (live() && epoch === providerEpoch) draft.bind(message.message_id);
    else await removeProviderButtons(chatKey, message.message_id);
  };

  const clearChat = (chatKey: string) => {
    providerActions.clear(chatKey);
    menus.delete(chatKey); sessionMenus.delete(chatKey);
    memoryActions.deleteChat(chatKey);
  };
  const invalidateProvider = () => { providerEpoch++; clearProviderCards(); };
  const clearSessionCards = () => {
    // Backend-independent proposal menus remain valid across provider changes.
    for (const [chatKey, menu] of [...menus.entries(), ...sessionMenus.entries()]) deliver(() => removeProviderButtons(chatKey, menu.messageId));
    menus.clear(); sessionMenus.clear();
    for (const action of memoryActions.values()) deliver(() => removeProviderButtons(action.chatKey, action.messageId));
    memoryActions.clear();
  };
  const prune = () => {
    return menus.prune() + sessionMenus.prune() + memoryActions.prune() + providerActions.prune();
  };
  const newMemoryToken = () => memoryActions.reserveToken();

  return {
    clearChat, invalidateProvider, clearSessionCards, prune, clearProviderCards, providerName, providerCard, newMemoryToken,
    getProviderEpoch: () => providerEpoch,
    consumeProvider: providerActions.consume.bind(providerActions),
    rememberMenu(chatKey: string, menu: Omit<BotMenu, "expires">) {
      if (open(chatKey)) menus.remember(chatKey, { ...menu, chatKey });
    },
    rememberSessions(chatKey: string, menu: Omit<BotSessionMenu, "expires">) {
      if (open(chatKey)) sessionMenus.remember(chatKey, { ...menu, chatKey });
    },
    rememberMemory(token: string, action: Omit<BotMemoryAction, "expires">) {
      if (open(action.chatKey)) memoryActions.remember(token, action);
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
