import { parseChatKey } from "./chat-key.js";
import { readCronSnapshot, type CronOptions } from "./cron/scheduler.js";
import type { CronDefaults } from "./cron/definition.js";
import { readReviewSnapshot } from "./review/review.js";
import { readSkillProposalSnapshot } from "./skills/proposals.js";

type LiveKind = "question" | "approval";
type PersistentKind = "review" | "skill" | "cron-approval" | "cron-incident" | "cron-delivery";
export type AttentionItem = Readonly<
  | { origin: "live"; kind: LiveKind }
  | { origin: "persistent"; kind: PersistentKind }
>;
export interface AttentionSource {
  readonly snapshot: (viewerId: number) => readonly AttentionItem[];
}

interface LiveInteractions {
  pendingInteractions(): readonly { kind: LiveKind; chatKey: string }[];
}

/** One source per bot. The source owns the whitelist, not the caller. Global proposals
 * share the bot's access policy; interactions and jobs also belong to a specific chat.
 * This is a countable projection, not an authorization or a callback capability. */
export function createAttentionSource(options: CronOptions & CronDefaults, live?: LiveInteractions,
  now: () => number = Date.now): AttentionSource {
  return Object.freeze({
    snapshot(viewerId: number): readonly AttentionItem[] {
      const items: AttentionItem[] = [];
      if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || !options.allowedIds.has(viewerId)) return Object.freeze(items);
      const time = now();
      for (const { chatKey, kind } of live?.pendingInteractions() ?? []) {
        if (parseChatKey(chatKey).chatId === String(viewerId) && (kind === "question" || kind === "approval"))
          items.push(Object.freeze({ origin: "live", kind }));
      }
      const add = (kind: PersistentKind) => items.push(Object.freeze({ origin: "persistent", kind }));
      // Never surface parser diagnostics (which may include source content) to a viewer.
      try {
        for (const p of readReviewSnapshot(options, time).proposals) if (p.status === "pending") add("review");
      } catch { /* Unavailable store; other sources remain independent. */ }
      try {
        for (const p of readSkillProposalSnapshot(options, time).proposals) if (p.status === "pending") add("skill");
      } catch { /* Unavailable store. */ }
      try {
        const cron = readCronSnapshot(options, time);
        if (cron.kind === "ok") for (const job of cron.jobs) {
          if (job.chatId !== viewerId) continue;
          if (job.pendingApproval) add("cron-approval");
          if (job.incident) add("cron-incident");
          if (job.deliveryStatus === "failed" || job.deliveryStatus === "uncertain") add("cron-delivery");
        }
      } catch { /* Unavailable store. */ }
      return Object.freeze(items);
    },
  });
}
