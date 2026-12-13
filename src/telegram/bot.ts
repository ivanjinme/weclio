import { Bot, type InlineKeyboard, type Context } from "grammy";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import { ReviewService } from "../bridge/review/review.js";
import { SkillProposalService } from "../bridge/skills/store.js";
import { createOutputQueue } from "./output-queue.js";
import { createUiRegistry } from "./ui-registry.js";
import { chatKeyFromContext, isThreadNotFoundError, isServiceMessage, parseChatKey, threadOption } from "./topics.js";
import type { SessionManager, InboundBatch } from "../bridge/session/manager.js";
import { log, redactSecrets } from "../logger.js";
import type { AckResult, InitialAckHandle } from "./progress-renderer.js";
import { estimateOutboundMediaGroupItemBytes, MAX_OUTBOUND_MEDIA_GROUP_BYTES, MAX_OUTBOUND_MEDIA_GROUP_ITEMS, OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES, OutboundFileError, safeOutboundFilename, type OutboundFile, type OutboundFileRequest, type OutboundFileErrorCode } from "../bridge/outbound-files.js";
import { sendOutboundFile, sendOutboundMediaGroup } from "./outbound.js";
import { abortable, checkAbort, telegramError, telegramRetry as retry, sendFormatted as formatted, splitText, splitPlainText } from "./formatter.js";
import { quotaUsage } from "../backend/registry.js";
import { redactTelegramText } from "./provider-actions.js";
import { AttachmentError, downloadAttachment, IMAGE_MIME_TYPES, MAX_ATTACHMENT_BYTES, MAX_INLINE_IMAGE_BYTES, type AttachmentSource } from "./attachments.js";
import { InboundBatcher, type InboundEntry } from "./inbound-batcher.js";
import { applyMessageContext, extractMessageContext, hasForwardOrigin } from "./context.js";
import { skillUsePrompt } from "../bridge/session/prompts.js";
import { backendMessageKeys, commands, commandRegistry, t, resolveLocale, UiError, formatUiError, type MessageKey } from "../i18n.js";
import { DeletedTopicError, type BotServices, type TelegramBotConfig, type TelegramUiHost } from "./ui-host.js";
import { createCwdUi } from "./cwd-ui.js";
import { createBusyUi } from "./busy-ui.js";
import { createReviewUi } from "./review-ui.js";
import { createSkillsUi } from "./skills-ui.js";
import { createCronUi, cronReferenceBlock, MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";
import { createBotEventHandler, type BotEventsDeps } from "./bot-events.js";
import { SLASH_COMMAND } from "../bridge/slash-command.js";
import { registerBotCommands } from "./bot-commands.js";
import { createRetryUi } from "./retry-ui.js";
import { registerBotCallbacks } from "./bot-callbacks.js";

export { MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES } from "./ui-host.js";
export { MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";

export function isAuthorized(chat: { type: string } | undefined, from: { id: number } | undefined, allowedIds: Set<number>): boolean {
  return chat?.type === "private" && !!from && allowedIds.has(from.id);
}
export const COMMANDS = commands("en");

export type { BotServices } from "./ui-host.js";

export function createTelegramBot(config: TelegramBotConfig, manager: SessionManager,
  backend: () => { version: string; pid?: number; connected: boolean }, services: BotServices = {}) {
  const bot = new Bot(config.token);
  let scheduler = services.cron;
  const review = services.review ?? new ReviewService({ ...manager.memoryOptions(), agentBackend: manager.backendKind(),
    historyArchiveEnabled: config.historyArchiveEnabled }, services.runReviewPrompt);
  const skillProposals = services.skillProposals ?? new SkillProposalService(manager.memoryOptions());
  const inboundFlights = new Set<{ chatKey: string; invalidated: boolean }>();
  const renderers: BotEventsDeps["renderers"] = new Map();
  const output = createOutputQueue();
  const { ordered, deliver, deliveryError, withShutdownSignal, shutdownSignal, isTopicDeleted, assertTopicOpen, bumpActivity } = output;
  const telegramRetry: typeof retry = (action, delay, signal) => withShutdownSignal(signal, combined => retry(action, delay, combined));
  const sendFormatted: typeof formatted = (text, action, delay, signal) => withShutdownSignal(signal, combined => formatted(text, action, delay, combined));
  // Cover Context helpers and administrative APIs too, including grammY's polyfill polling signals.
  bot.api.config.use((prev, method, payload, signal) => withShutdownSignal(signal, combined => {
    checkAbort(combined);
    return abortable(prev(method, redactTelegramText(payload), combined as unknown as typeof signal), combined);
  }));
  const { sharedUsage, quotaProbe, pendingUsage } = quotaUsage(config, shutdownSignal, services.queryUsage);
  const key = chatKeyFromContext;
  const tr = (chatKey: string, name: MessageKey, values?: Record<string, string | number>) => {
    assertTopicOpen(chatKey);
    return t(resolveLocale(undefined, config.locale ?? "auto", manager.locale(chatKey)), name, values);
  };
  const ct = (ctx: Context, name: MessageKey, values?: Record<string, string | number>) => {
    assertTopicOpen(key(ctx));
    return t(resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))), name, values);
  };
  const argument = (ctx: Context) => typeof ctx.match === "string" ? ctx.match.trim() : "";
  const sendText = (chatKey: string, text: string, options: { parse_mode?: "HTML"; reply_markup?: InlineKeyboard } = {}, signal?: AbortSignal) => withShutdownSignal(signal, async signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    const { chatId, threadId } = parseChatKey(chatKey);
    const message = await abortable(bot.api.sendMessage(chatId, text, { ...threadOption(threadId), ...options },
      signal as unknown as Parameters<typeof bot.api.sendMessage>[3]), signal);
    bumpActivity(chatKey);
    return message;
  });
  const deleteMessage = (chatKey: string, messageId: number, extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, async signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    try {
      await abortable(bot.api.deleteMessage(parseChatKey(chatKey).chatId, messageId,
        signal as unknown as Parameters<typeof bot.api.deleteMessage>[2]), signal);
      return true;
    } catch (error) {
      const code = telegramError(error).error_code;
      // Only unclaimed ack cleanup retries 429s. Renderer deletes stay best-effort.
      if (signal.aborted || error instanceof DeletedTopicError || isThreadNotFoundError(error) || code === 429) throw error;
      if (code !== 400) log("telegram_error");
      return false;
    }
  });
  const typing = (chatKey: string, extraSignal?: AbortSignal) => ordered(chatKey, () => withShutdownSignal(extraSignal, async signal => {
    const { chatId, threadId } = parseChatKey(chatKey);
    await abortable(bot.api.sendChatAction(chatId, "typing", threadOption(threadId),
      signal as unknown as Parameters<typeof bot.api.sendChatAction>[3]), signal);
  }), { signal: extraSignal, priority: "best-effort" });
  const editText = (chatKey: string, messageId: number, text: string,
    options?: Parameters<typeof bot.api.editMessageText>[3], extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    return abortable(bot.api.editMessageText(parseChatKey(chatKey).chatId, messageId, text, options,
      signal as unknown as Parameters<typeof bot.api.editMessageText>[4]), signal);
  });
  const send = (chatKey: string, text: string, keyboard?: InlineKeyboard, extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, signal =>
    telegramRetry(() => sendText(chatKey, text, { reply_markup: keyboard }, signal), undefined, signal));
  const sendChunks = async (chatKey: string, text: string, keyboard?: InlineKeyboard, split = splitText, signal?: AbortSignal) => {
    let id = 0;
    const chunks = split(redactSecrets(text));
    for (let index = 0; index < chunks.length; index++)
      id = (await send(chatKey, chunks[index]!, index === chunks.length - 1 ? keyboard : undefined, signal)).message_id;
    return id;
  };
  const sendPlainChunks = (chatKey: string, text: string, keyboard?: InlineKeyboard, signal?: AbortSignal) => sendChunks(chatKey, text, keyboard, splitPlainText, signal);
  const reply = (ctx: Context, text: string, keyboard?: InlineKeyboard) => sendChunks(key(ctx), text, keyboard);
  const genericErrorKey = () => backendMessageKeys(manager.backendKind()).genericError;
  const noticeKey = (code: MessageKey): MessageKey => code === "authNotice" || code === "resetNotice"
    ? backendMessageKeys(manager.backendKind())[code] : code;
  const safe = (handler: (ctx: Context) => Promise<unknown>) => async (ctx: Context) => {
    try { await handler(ctx); }
    catch (error) {
      if (shutdownSignal.aborted || isTopicDeleted(key(ctx))) return;
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      log("telegram_error");
      // Error messages are never trusted, including ones that resemble former Chinese UI prefixes.
      const locale = resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx)));
      const message = error instanceof UiError || error instanceof AttachmentError
        ? formatUiError(error.code, locale, manager.backendKind()) : t(locale, genericErrorKey());
      try { await reply(ctx, message); } catch (error) { log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error"); }
    }
  };
  const outboundReasons = {
    invalidPath: "outboundInvalidPath", notFound: "outboundNotFound", notFile: "outboundNotFile",
    notAllowed: "outboundNotAllowed", blocked: "outboundBlocked", empty: "outboundEmpty", tooLarge: "outboundTooLarge",
  } as const satisfies Record<OutboundFileErrorCode, MessageKey>;
  const sendFiles = (chatKey: string, requests: OutboundFileRequest[], truncated: number, baseCwd?: string, strictTopic = false, signal?: AbortSignal) => withShutdownSignal(signal, async signal => {
    checkAbort(signal);
    if (isTopicDeleted(chatKey)) return;
    baseCwd ??= manager.outboundBaseCwd(chatKey);
    let failed = false;
    // Check each API attempt, including retries/fallbacks after an in-flight upload.
    const api = {
      sendMediaGroup: async (...args: Parameters<typeof bot.api.sendMediaGroup>) => {
        assertTopicOpen(chatKey);
        const messages = await bot.api.sendMediaGroup(...args);
        bumpActivity(chatKey);
        return messages;
      },
      sendPhoto: async (...args: Parameters<typeof bot.api.sendPhoto>) => {
        assertTopicOpen(chatKey);
        const message = await bot.api.sendPhoto(...args);
        bumpActivity(chatKey);
        return message;
      },
      sendAudio: async (...args: Parameters<typeof bot.api.sendAudio>) => {
        assertTopicOpen(chatKey);
        const message = await bot.api.sendAudio(...args);
        bumpActivity(chatKey);
        return message;
      },
      sendDocument: async (...args: Parameters<typeof bot.api.sendDocument>) => {
        assertTopicOpen(chatKey);
        const message = await bot.api.sendDocument(...args);
        bumpActivity(chatKey);
        return message;
      },
    };
    const reportOutboundFailure = async (label: string, error: unknown): Promise<"stop" | "continue"> => {
      checkAbort(signal);
      if (isTopicDeleted(chatKey) || error instanceof DeletedTopicError) return "stop";
      if (isThreadNotFoundError(error)) { if (strictTopic) throw error; log("topic_not_found"); return "stop"; }
      const blocked = error instanceof OutboundFileError;
      if (!blocked) failed = true;
      log(blocked ? "outbound_file_blocked" : "telegram_error");
      const reason = blocked && Object.hasOwn(outboundReasons, error.code) ? outboundReasons[error.code] : "outboundSendFailed";
      try {
        await send(chatKey, tr(chatKey, "outboundError", {
          label, reason: tr(chatKey, reason),
        }), undefined, signal);
      } catch (noticeError) {
        checkAbort(signal);
        if (isTopicDeleted(chatKey) || noticeError instanceof DeletedTopicError) return "stop";
        if (isThreadNotFoundError(noticeError)) { if (strictTopic) throw noticeError; log("topic_not_found"); return "stop"; }
        failed = true; log("telegram_error");
      } // Other failed notices must not stop the remaining files.
      return isTopicDeleted(chatKey) ? "stop" : "continue";
    };
    let pendingPhotos: Array<{ request: OutboundFileRequest; file: OutboundFile }> = [];
    let pendingPhotoBytes = 0;
    const flushPhotos = async (): Promise<"stop" | "continue"> => {
      if (!pendingPhotos.length) return "continue";
      const batch = pendingPhotos;
      pendingPhotos = [];
      pendingPhotoBytes = 0;
      checkAbort(signal);
      if (isTopicDeleted(chatKey)) return "stop";
      if (batch.length === 1) {
        const { request, file } = batch[0]!;
        try {
          await sendOutboundFile(api, chatKey, file, signal);
        } catch (error) {
          return reportOutboundFailure(safeOutboundFilename(request.rawPath), error);
        }
        return isTopicDeleted(chatKey) ? "stop" : "continue";
      }
      try {
        const outcome = await sendOutboundMediaGroup(api, chatKey, batch.map(item => item.file), signal, async (_file, index, error) =>
          reportOutboundFailure(safeOutboundFilename(batch[index]!.request.rawPath), error));
        if (outcome === "stop") return "stop";
      } catch (error) {
        const label = batch.map(item => safeOutboundFilename(item.request.rawPath)).join(", ");
        return reportOutboundFailure(label, error);
      }
      return isTopicDeleted(chatKey) ? "stop" : "continue";
    };
    for (const request of requests) {
      checkAbort(signal);
      if (isTopicDeleted(chatKey)) return;
      let file: OutboundFile;
      try {
        file = manager.prepareOutboundFile(chatKey, request.rawPath, request.caption === undefined ? undefined : redactSecrets(request.caption), baseCwd);
      } catch (error) {
        if (await flushPhotos() === "stop") return;
        if (await reportOutboundFailure(safeOutboundFilename(request.rawPath), error) === "stop") return;
        continue;
      }
      if (file.kind === "photo") {
        const itemBytes = estimateOutboundMediaGroupItemBytes(file);
        if (pendingPhotos.length >= MAX_OUTBOUND_MEDIA_GROUP_ITEMS ||
          (pendingPhotos.length > 0 && OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES + pendingPhotoBytes + itemBytes > MAX_OUTBOUND_MEDIA_GROUP_BYTES)) {
          if (await flushPhotos() === "stop") return;
        }
        pendingPhotos.push({ request, file });
        pendingPhotoBytes += itemBytes;
        continue;
      }
      if (await flushPhotos() === "stop") return;
      try {
        await sendOutboundFile(api, chatKey, file, signal);
      } catch (error) {
        if (await reportOutboundFailure(safeOutboundFilename(request.rawPath), error) === "stop") return;
      }
    }
    if (await flushPhotos() === "stop") return;
    checkAbort(signal);
    if (truncated > 0 && !isTopicDeleted(chatKey)) await send(chatKey, tr(chatKey, "outboundTruncated", { count: truncated }), undefined, signal);
    if (strictTopic && failed) throw new Error("cron_file_delivery_failed");
  });
  const removeProviderButtons = async (chatKey: string, messageId: number) => {
    try { await bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, messageId, { reply_markup: { inline_keyboard: [] } }); }
    catch (error) { deliveryError(error); }
  };

  interface InboundItem extends InboundEntry { text: string; source?: AttachmentSource }
  const inboundJobs = new Map<string, Promise<void>>();
  let stopping = false;
  const terminal = (error: unknown) => shutdownSignal.aborted || error instanceof DeletedTopicError ||
    isThreadNotFoundError(error) || (error instanceof Error && error.name === "AbortError");
  const inboundError = (chatKey: string, error: unknown) => error instanceof UiError || error instanceof AttachmentError
    ? formatUiError(error.code, manager.locale(chatKey), manager.backendKind()) : tr(chatKey, genericErrorKey());
  const inboundOrdered = (chatKey: string, action: () => Promise<void>): Promise<void> => {
    const job = (inboundJobs.get(chatKey) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!isTopicDeleted(chatKey)) await action();
    }).catch(async error => {
      if (isTopicDeleted(chatKey)) return;
      if (terminal(error)) { deliveryError(error); return; }
      log("telegram_error");
      try { await ordered(chatKey, () => send(chatKey, inboundError(chatKey, error))); }
      catch (error) { log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error"); }
    });
    inboundJobs.set(chatKey, job);
    void job.finally(() => { if (inboundJobs.get(chatKey) === job) inboundJobs.delete(chatKey); });
    return job;
  };
  interface PendingAck extends InitialAckHandle {
    chatKey: string;
    startedSend: boolean;
    readyForTurn: boolean;
  }
  const pendingAcks = new Map<string, PendingAck>();
  const claimPendingAck = (chatKey: string) => {
    const ack = pendingAcks.get(chatKey);
    if (!ack?.readyForTurn) return;
    pendingAcks.delete(chatKey);
    return ack;
  };
  const clearPendingAck = (chatKey: string) => {
    const ack = pendingAcks.get(chatKey);
    pendingAcks.delete(chatKey);
    ack?.abort();
  };
  const startAck = (chatKey: string, flight: { invalidated: boolean }): PendingAck | undefined => {
    if (pendingAcks.has(chatKey) || !manager.isChatIdleForTurn(chatKey)) return;
    for (const entry of renderers.values()) if (entry.chatKey === chatKey) return;
    const controller = new AbortController(), { signal } = controller;
    const initialText = tr(chatKey, "processing");
    const ack: PendingAck = {
      chatKey, startedAt: Date.now(), initialText, startedSend: false, readyForTurn: false,
      abort: () => controller.abort(),
      ready: ordered<AckResult>(chatKey, async () => {
        ack.startedSend = true;
        const before = output.activity(chatKey);
        const message = await sendText(chatKey, initialText, {}, signal);
        return { status: "ok", messageId: message.message_id, anchorSeq: before + 1 };
      }, { signal }).catch((error): AckResult => {
        if (!terminal(error)) return { status: "failed" };
        // Keep a terminal handle claimable if registration is already in progress.
        if (pendingAcks.get(chatKey) === ack) flight.invalidated = true;
        return { status: "terminal", error };
      }),
    };
    pendingAcks.set(chatKey, ack);
    void ack.ready.then(result => {
      if (result.status === "ok" && pendingAcks.get(chatKey) === ack && !flight.invalidated && !stopping && !isTopicDeleted(chatKey)) {
        if (deliver(() => typing(chatKey, signal), "best-effort")) ack.typingAt = Date.now();
      }
    });
    return ack;
  };
  const releasePendingAck = async (ack: PendingAck, errorText?: string) => {
    const { chatKey } = ack;
    if (pendingAcks.get(chatKey) !== ack) return;
    pendingAcks.delete(chatKey);
    // Don't abandon an in-flight HTTP send: its eventual ID is needed for cleanup.
    if (!ack.startedSend && !errorText) { ack.abort(); return; }
    const result = await ack.ready;
    if (result.status === "terminal") { deliveryError(result.error); return; }
    if (shutdownSignal.aborted || isTopicDeleted(chatKey) || (result.status === "failed" && !errorText)) return;
    await ordered(chatKey, async () => {
      if (result.status === "ok") {
        if (!errorText) return telegramRetry(() => deleteMessage(chatKey, result.messageId));
        try { return await telegramRetry(() => editText(chatKey, result.messageId, errorText)); }
        catch (error) { if (terminal(error)) throw error; }
      }
      if (errorText) await send(chatKey, errorText);
    }).catch(deliveryError);
  };
  const submitInbound = async (chatKey: string, items: InboundItem[], flight: { invalidated: boolean }) => {
    const cancelled = () => flight.invalidated || stopping || shutdownSignal.aborted || isTopicDeleted(chatKey);
    if (cancelled()) return;
    const batch: InboundBatch = { images: [], documents: [], text: items.map(item => item.text).filter(Boolean).join("\n\n") };
    const ack = batch.text || items.some(({ source }) => source && (source.size ?? 0) <= MAX_ATTACHMENT_BYTES)
      ? startAck(chatKey, flight) : undefined;
    try {
      let inlineImageBytes = 0;
      for (const item of items) {
        if (cancelled()) return;
        const source = item.source;
        if (!source) continue;
        let data: Buffer;
        try {
          data = await downloadAttachment(config.token, source, {
            // grammy exposes legacy AbortSignal typings; Node implements the same listener contract.
            getFile: fileId => bot.api.getFile(fileId, shutdownSignal as unknown as Parameters<typeof bot.api.getFile>[1]),
            fetch: services.fetch, signal: shutdownSignal,
          });
        } catch (error) {
          if (cancelled()) return;
          if (ack && items.length === 1 && !batch.text) throw error;
          // A notice must queue behind the ack anyway. Check its result outside the lock.
          if ((ack && (await ack.ready).status === "terminal") || cancelled()) return;
          log("telegram_error");
          try { await ordered(chatKey, () => send(chatKey, inboundError(chatKey, error))); }
          catch (error) {
            if (terminal(error)) throw error;
            log("telegram_error");
          }
          continue;
        }
        if (source.image && inlineImageBytes + data.byteLength <= MAX_INLINE_IMAGE_BYTES) {
          inlineImageBytes += data.byteLength; batch.images.push({ data, mimeType: source.mimeType });
        } else {
          const extension = ({ "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" } as Record<string, string>)[source.mimeType] ?? ".bin";
          batch.documents.push({ data, mimeType: source.mimeType, name: source.image ? "image-" + item.messageId + extension : source.name ?? "document" });
        }
      }
      if (cancelled() || (!batch.images.length && !batch.documents.length && !batch.text)) return;
      // No await between the second admission check and synchronous control-queue registration.
      if (ack) {
        if (manager.isChatIdleForTurn(chatKey)) ack.readyForTurn = true;
        else void releasePendingAck(ack);
      }
      await manager.submitBatch(chatKey, batch);
    } catch (error) {
      if (cancelled()) return;
      if (!ack) throw error;
      if (pendingAcks.get(chatKey) !== ack) {
        // A busy submission can fail after we've handed its ack to background cleanup.
        if (ack.startedSend && (await ack.ready).status === "terminal") return;
        throw error;
      }
      if (terminal(error)) { clearPendingAck(chatKey); deliveryError(error); return; }
      log("telegram_error");
      await releasePendingAck(ack, inboundError(chatKey, error));
    } finally {
      if (ack) void releasePendingAck(ack);
    }
  };
  const batcher = new InboundBatcher<InboundItem>({
    messageBatchMs: config.messageBatchMs ?? 0, albumDebounceMs: config.albumDebounceMs ?? 800,
    onFlush: (chatKey, items) => {
      // Include work waiting behind a previous submission, not only active downloads.
      const flight = { chatKey, invalidated: false }; inboundFlights.add(flight);
      return inboundOrdered(chatKey, () => submitInbound(chatKey, items, flight))
        .finally(() => { inboundFlights.delete(flight); });
    },
    onTyping: chatKey => deliver(() => typing(chatKey), "best-effort"),
    onError: () => { log("telegram_error"); },
  });
  const flushInbound = async (chatKey: string) => {
    await batcher.flush(chatKey);
    await inboundJobs.get(chatKey);
    assertTopicOpen(chatKey);
  };

  const uiHost: TelegramUiHost = {
    bot, config, manager,
    shutdownSignal, isTopicDeleted, markTopicDeleted: output.markTopicDeleted,
    pendingDeliveries: output.pendingDeliveries, getFinalJob: output.getFinalJob,
    key, tr, ct, argument, safe, reply, send, sendText, editText, deleteMessage, sendPlainChunks,
    sendFormatted, sendFiles, ordered, deliver, withShutdownSignal, assertTopicOpen,
    deliveryError, removeProviderButtons, flushInbound,
    hasPendingInbound: chatKey => batcher.hasPending(chatKey) || inboundJobs.has(chatKey),
  };
  const registry = createUiRegistry(uiHost);
  const retryUi = createRetryUi(uiHost);
  const reviewUi = createReviewUi(uiHost, review);
  const skillsUi = createSkillsUi(uiHost, {
    skillProposals,
    auditBotSkills: services.auditBotSkills,
    readSkillUsage: services.readSkillUsage,
    listBotSkills: services.listBotSkills,
    readBotSkill: services.readBotSkill,
  });
  const cwdUi = createCwdUi(uiHost);
  const busyUi = createBusyUi(uiHost);
  const cronUi = createCronUi(uiHost, () => scheduler);
  const uiPruneTimer = setInterval(() => {
    cwdUi.prune(); cronUi.prune(); reviewUi.prune(); skillsUi.prune(); registry.prune(); retryUi.prune();
  }, 60000);
  uiPruneTimer.unref();

  const clearRenderers = (chatKey: string) => {
    clearPendingAck(chatKey);
    for (const [id, entry] of renderers) {
      if (entry.chatKey !== chatKey) continue;
      void entry.renderer.dispose(true).catch(deliveryError); renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight);
    }
  };
  const unsubscribe = manager.onEvent(createBotEventHandler({
    host: uiHost, registry, output, quotaProbe, retryUi,
    inboundFlights, renderers, claimPendingAck, clearRenderers, batcher, getScheduler: () => scheduler,
    busyUi, cwdUi, cronUi, reviewUi, skillsUi, telegramRetry, typing, deleteMessage, noticeKey,
    editMessage: editText,
  }), () => log("telegram_error"));

  bot.use(async (ctx, next) => {
    if (shutdownSignal.aborted) return;
    if (!isAuthorized(ctx.chat, ctx.from, config.allowedIds)) { log("unauthorized_blocked"); return; }
    if (isServiceMessage(ctx.message) || isTopicDeleted(key(ctx))) return;
    if (ctx.message) bumpActivity(key(ctx));
    // Deletion must not create an empty topic's state or change existing state on API failure.
    const deleting = (!ctx.message || !hasForwardOrigin(ctx.message)) && ctx.hasCommand("topic") &&
      /^delete(?:\s|$)/i.test(argument(ctx));
    await safe(async () => {
      const command = ctx.message?.text?.match(/^\/(\w+)(?:@\w+)?(?:\s|$)/)?.[1];
      const spec = command && Object.hasOwn(commandRegistry, command) ? commandRegistry[command as keyof typeof commandRegistry] : undefined;
      if (!deleting && !spec?.local && !ctx.callbackQuery) manager.setLocale(key(ctx), resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))));
      // An entity may cover only the first segment of a path (e.g. /help/index).
      if (ctx.message?.text && (hasForwardOrigin(ctx.message) ||
        (ctx.message.text.startsWith("/") && !SLASH_COMMAND.test(ctx.message.text)))) await receiveText(ctx);
      else await next();
    })(ctx);
  });
  busyUi.register();

  const enqueue = (ctx: Context, source?: AttachmentSource) => {
    if (stopping || isTopicDeleted(key(ctx))) return;
    const chatKey = key(ctx), message = ctx.message!;
    manager.userInput(chatKey);
    const original = extractMessageContext(message, { locale: manager.locale(chatKey), botId: bot.isInited() ? bot.botInfo.id : undefined });
    const broadcast = message.reply_to_message && scheduler?.lookupReply(chatKey, message.reply_to_message.message_id);
    const reference = broadcast ? cronReferenceBlock("Scheduled Broadcast Reply", {
      jobId: broadcast.jobId, jobName: broadcast.jobName,
      deliveredAt: broadcast.deliveredAt, summary: broadcast.summary,
    }, MAX_CRON_REPLY_CONTEXT_BYTES) : undefined;
    const text = applyMessageContext(message.text ?? message.caption ?? "", [original, reference].filter(Boolean).join("\n\n") || undefined);
    return batcher.enqueue(chatKey, { messageId: message.message_id, mediaGroupId: message.media_group_id,
      textLength: text.length, text, source });
  };

  const { summary, buildMenuCommands, resolveSkillCommand } = registerBotCommands({
    host: uiHost, registry, backend, services, sharedUsage, batcher, cwdUi, cronUi, reviewUi, skillsUi, telegramRetry,
    clearRenderers,
  });

  const receiveText = async (ctx: Context) => {
    const text = ctx.message!.text!, chatKey = key(ctx);
    const command = !hasForwardOrigin(ctx.message!) && SLASH_COMMAND.exec(text);
    if (command) {
      if (command[2] && command[2].toLowerCase() !== bot.botInfo.username?.toLowerCase()) return;
      const rawCmd = command[1]!, rest = text.slice(command[0].length), task = rest.trim();
      const native = "/" + rawCmd + rest;
      manager.userInput(chatKey); await flushInbound(chatKey);
      if (await manager.nativeCommand(chatKey, native)) return;
      const skill = await resolveSkillCommand(rawCmd);
      if (skill) {
        const locale = resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(chatKey));
        manager.setLocale(chatKey, locale);
        const quoted = extractMessageContext(ctx.message!, { locale, botId: bot.isInited() ? bot.botInfo.id : undefined });
        const fullTask = applyMessageContext(task, quoted || undefined).trim();
        await manager.prompt(chatKey, skillUsePrompt(locale, skill.filePath, fullTask || undefined),
          "/" + rawCmd + (task ? " " + task : ""), skill.name);
        return;
      }
      await reply(ctx, ct(ctx, "unknownCommand"));
      return;
    }
    if (manager.hasPendingTextQuestion(chatKey) && await manager.answerQuestionText(chatKey, text)) return;
    await enqueue(ctx);
  };

  registerBotCallbacks({
    host: uiHost, registry, retryUi, busyUi, skillsUi, reviewUi, cwdUi, cronUi, summary, telegramRetry,
  });

  bot.on("message:text", safe(receiveText));
  bot.on("message:photo", safe(async ctx => {
    const photos = ctx.message!.photo!;
    const photo = photos.reduce((best, candidate) => candidate.width * candidate.height > best.width * best.height ? candidate : best);
    await enqueue(ctx, { fileId: photo.file_id, size: photo.file_size, image: true, mimeType: "image/jpeg" });
  }));
  bot.on("message:document", safe(async ctx => {
    const doc = ctx.message!.document!, mimeType = doc.mime_type?.toLowerCase() ?? "application/octet-stream";
    await enqueue(ctx, { fileId: doc.file_id, size: doc.file_size, name: doc.file_name, mimeType, image: IMAGE_MIME_TYPES.has(mimeType) });
  }));
  bot.on("message", safe(ctx => reply(ctx, ct(ctx, "unsupportedMessage"))));
  bot.catch(() => { log("telegram_error"); });

  const stopInbound = () => {
    retryUi.clear(); stopping = true; batcher.dispose(); output.abort();
    for (const chatKey of pendingAcks.keys()) clearPendingAck(chatKey);
  };
  return {
    bot,
    setCronScheduler: (value: CronScheduler) => { scheduler = value; },
    deliverScheduledResult: cronUi.deliverScheduledResult,
    review, isReviewBusy: reviewUi.isBusy,
    deliverAutoReview: reviewUi.deliverAutoReview,
    registerCommands: async () => {
      const preference = config.locale ?? "auto";
      const primary = await buildMenuCommands(preference === "zh" ? "zh" : "en");
      await telegramRetry(() => bot.api.setMyCommands(primary));
      if (preference === "en") {
        await telegramRetry(() => bot.api.deleteMyCommands({ language_code: "zh" }));
      } else {
        const zhCommands = await buildMenuCommands("zh");
        await telegramRetry(() => bot.api.setMyCommands(zhCommands, { language_code: "zh" }));
      }
    },
    abortPendingOperations: () => {
      stopInbound(); registry.abortPending(); cwdUi.clear(); cronUi.abortPending();
      for (const { renderer } of renderers.values()) void renderer.dispose().catch(deliveryError);
    },
    outputQueueStats: output.stats,
    dispose: async (timeoutMs = 5000) => {
      stopInbound(); registry.dispose(); output.clearActivity();
      cwdUi.clear(); cronUi.dispose(); reviewUi.dispose(); skillsUi.dispose();
      clearInterval(uiPruneTimer); unsubscribe();
      const activeReview = reviewUi.activeJob();
      const cleanup = Promise.allSettled([...inboundJobs.values(), pendingUsage(), ...(activeReview ? [activeReview] : []),
        ...[...renderers.values()].map(({ renderer }) => renderer.dispose()), ...output.pendingJobs()]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref(); })]);
      } finally { clearTimeout(timer); renderers.clear(); }
    },
  };
}
