import { log } from "../logger.js";
import { abortable, bridgeAbortSignal, checkAbort, type AbortSignalLike } from "./formatter.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError, MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES } from "./ui-host.js";

/** Per-bot admission and ordering. Keep topic tombstones until the bot itself is retired. */
export function createOutputQueue() {
  const shutdown = new AbortController();
  const shutdownSignal = shutdown.signal;
  const finalJobs = new Map<string, Promise<void>>();
  const chatActivity = new Map<string, number>();
  // Tombstones suppress late updates, queued output and cancellation cards after confirmed deletion.
  const deletedTopics = new Set<string>();
  const bumpActivity = (chatKey: string) => {
    if (deletedTopics.has(chatKey)) return 0;
    const seq = (chatActivity.get(chatKey) ?? 0) + 1;
    chatActivity.set(chatKey, seq);
    return seq;
  };
  const assertTopicOpen = (chatKey: string) => {
    if (deletedTopics.has(chatKey)) throw new DeletedTopicError();
  };
  const deliveryError = (error: unknown) => {
    if (!shutdownSignal.aborted && !(error instanceof DeletedTopicError) && !(error instanceof Error && error.name === "AbortError")) log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error");
  };
  const withShutdownSignal = async <T>(input: AbortSignalLike | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const { signal, cleanup } = bridgeAbortSignal(shutdownSignal, input);
    try { return await action(signal); } finally { cleanup(); }
  };
  const deliveries = new Set<Promise<unknown>>();
  const outputJobs = new Map<string, Promise<unknown>>();
  const outputQueueDepth = new Map<string, number>();
  let pendingOutputCount = 0;
  const ordered = <T>(chatKey: string, action: () => Promise<T>, options: { signal?: AbortSignal; priority?: "best-effort" | "normal" } = {}): Promise<T> => withShutdownSignal(options.signal, signal => {
    const depth = outputQueueDepth.get(chatKey) ?? 0;
    if (signal.aborted) return Promise.reject(new DOMException("Stopped", "AbortError"));
    if (depth >= MAX_OUTPUT_QUEUE_PER_CHAT || pendingOutputCount >= MAX_PENDING_DELIVERIES) {
      if (options.priority === "best-effort") return Promise.resolve(undefined as T);
      log("telegram_error"); return Promise.reject(new Error("output_queue_full"));
    }
    outputQueueDepth.set(chatKey, depth + 1); pendingOutputCount++;
    // A cancelled queued item retains its bounded slot/barrier until its predecessor settles.
    // Otherwise its rejection would let later output overtake a still-running predecessor.
    const job = abortable((outputJobs.get(chatKey) ?? Promise.resolve()).catch(() => {}).then(() => {
      checkAbort(signal); assertTopicOpen(chatKey); return action();
    }), shutdownSignal);
    outputJobs.set(chatKey, job);
    void job.finally(() => {
      const remaining = outputQueueDepth.get(chatKey)! - 1;
      if (remaining) outputQueueDepth.set(chatKey, remaining); else outputQueueDepth.delete(chatKey);
      pendingOutputCount--;
      if (outputJobs.get(chatKey) === job) outputJobs.delete(chatKey);
    }).catch(() => {});
    return abortable(job, signal);
  });
  // Admission must happen before creating work, not after starting a promise.
  const deliver = (action: () => Promise<unknown>, priority: "best-effort" | "normal" = "normal"): boolean => {
    if (shutdownSignal.aborted) return false;
    if (deliveries.size >= MAX_PENDING_DELIVERIES) { if (priority !== "best-effort") log("telegram_error"); return false; }
    let job: Promise<unknown>;
    try { job = action(); } catch (error) { deliveryError(error); return false; }
    deliveries.add(job);
    void job.catch(deliveryError).finally(() => deliveries.delete(job));
    return true;
  };

  const forgetChat = (chatKey: string) => {
    chatActivity.delete(chatKey);
    finalJobs.delete(chatKey);
  };
  const trackFinal = (chatKey: string, job: Promise<void>) => {
    finalJobs.set(chatKey, job);
    void job.finally(() => { if (finalJobs.get(chatKey) === job) finalJobs.delete(chatKey); }).catch(deliveryError);
  };

  return {
    ordered, deliver, deliveryError, withShutdownSignal, shutdownSignal, assertTopicOpen, bumpActivity, forgetChat, trackFinal,
    activity: (chatKey: string) => chatActivity.get(chatKey) ?? 0,
    isTopicDeleted: (chatKey: string) => deletedTopics.has(chatKey),
    markTopicDeleted: (chatKey: string) => { deletedTopics.add(chatKey); forgetChat(chatKey); },
    pendingDeliveries: () => deliveries.size,
    getFinalJob: (chatKey: string) => finalJobs.get(chatKey),
    stats: () => ({ depths: new Map(outputQueueDepth), pending: pendingOutputCount, deliveries: deliveries.size }),
    abort: () => shutdown.abort(),
    // Caller applies one shared timeout to inbound, renderer and output cleanup.
    pendingJobs: () => [...deliveries, ...outputJobs.values(), ...finalJobs.values()],
    clearActivity: () => chatActivity.clear(),
  };
}

export type OutputQueue = ReturnType<typeof createOutputQueue>;
