import type { Context } from "grammy";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import type { InboundBatch } from "../bridge/session/manager.js";
import { UiError, formatUiError } from "../i18n.js";
import { log } from "../logger.js";
import { AttachmentError, downloadAttachment, IMAGE_MIME_TYPES, MAX_ATTACHMENT_BYTES, MAX_INLINE_IMAGE_BYTES, type AttachmentSource } from "./attachments.js";
import { InboundBatcher, type InboundEntry } from "./inbound-batcher.js";
import { applyMessageContext, extractMessageContext } from "./context.js";
import { cronReferenceBlock, MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";
import type { Delivery } from "./delivery.js";
import type { OutputQueue } from "./output-queue.js";
import type { AckResult, InitialAckHandle } from "./progress-renderer.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError, type BotServices, type TelegramUiHost } from "./ui-host.js";

interface InboundDeps extends Pick<TelegramUiHost, "bot" | "config" | "manager"> {
  output: OutputQueue;
  delivery: Delivery;
  fetch?: BotServices["fetch"];
  hasRenderer(chatKey: string): boolean;
  getScheduler(): CronScheduler | undefined;
}

export function createInbound({ bot, config, manager, output, delivery, fetch, hasRenderer, getScheduler }: InboundDeps) {
  const { shutdownSignal, isTopicDeleted, assertTopicOpen, ordered, deliver, deliveryError } = output;
  const { key, tr, genericErrorKey, typing, send, sendText, telegramRetry, editText, deleteMessage } = delivery;
  const inboundFlights = new Set<{ chatKey: string; invalidated: boolean }>();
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
  const claimPendingAck = (chatKey: string): InitialAckHandle | undefined => {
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
    if (hasRenderer(chatKey)) return;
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
            fetch, signal: shutdownSignal,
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

  const enqueue = (ctx: Context, source?: AttachmentSource) => {
    if (stopping || isTopicDeleted(key(ctx))) return;
    const chatKey = key(ctx), message = ctx.message!;
    manager.userInput(chatKey);
    const original = extractMessageContext(message, { locale: manager.locale(chatKey), botId: bot.isInited() ? bot.botInfo.id : undefined });
    const broadcast = message.reply_to_message && getScheduler()?.lookupReply(chatKey, message.reply_to_message.message_id);
    const reference = broadcast ? cronReferenceBlock("Scheduled Broadcast Reply", {
      jobId: broadcast.jobId, jobName: broadcast.jobName,
      deliveredAt: broadcast.deliveredAt, summary: broadcast.summary,
    }, MAX_CRON_REPLY_CONTEXT_BYTES) : undefined;
    const text = applyMessageContext(message.text ?? message.caption ?? "", [original, reference].filter(Boolean).join("\n\n") || undefined);
    return batcher.enqueue(chatKey, { messageId: message.message_id, mediaGroupId: message.media_group_id,
      textLength: text.length, text, source });
  };

  const enqueueAttachment = async (ctx: Context) => {
    const photos = ctx.message!.photo;
    if (photos) {
      const photo = photos.reduce((best, candidate) => candidate.width * candidate.height > best.width * best.height ? candidate : best);
      return enqueue(ctx, { fileId: photo.file_id, size: photo.file_size, image: true, mimeType: "image/jpeg" });
    }
    const doc = ctx.message!.document!, mimeType = doc.mime_type?.toLowerCase() ?? "application/octet-stream";
    return enqueue(ctx, { fileId: doc.file_id, size: doc.file_size, name: doc.file_name, mimeType, image: IMAGE_MIME_TYPES.has(mimeType) });
  };

  return {
    enqueue, enqueueAttachment, flushInbound, claimPendingAck, clearPendingAck,
    hasPendingInbound: (chatKey: string) => batcher.hasPending(chatKey) || inboundJobs.has(chatKey),
    drop: (chatKey: string) => batcher.drop(chatKey),
    clearChat: (chatKey: string) => {
      batcher.clearChat(chatKey);
      for (const flight of inboundFlights) if (flight.chatKey === chatKey) flight.invalidated = true;
    },
    stop: () => {
      stopping = true; batcher.dispose(); output.abort();
      for (const chatKey of pendingAcks.keys()) clearPendingAck(chatKey);
    },
    pendingJobs: () => inboundJobs.values(),
  };
}
