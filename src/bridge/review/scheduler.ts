import type { Config } from "../../config.js";
import { log } from "../../logger.js";
import type { ReviewResult } from "./planner.js";

export interface AutoReviewOptions {
  minEvents?: number;
  minUserMessages?: number;
  maxWaitDays?: number;
  jitterRatio?: number;
}
export type AutoConfig = Pick<Config, "reviewAutoEnabled" | "historyArchiveEnabled" | "reviewAutoIntervalMinutes" | "reviewAutoMaxRunsPerDay">;
export type Schedule = AutoReviewOptions & Pick<AutoConfig, "reviewAutoIntervalMinutes" | "reviewAutoMaxRunsPerDay">;

export function scheduleReview(config: AutoConfig, service: {
  run(options: { signal: AbortSignal; auto: Schedule }): Promise<ReviewResult>;
}, deliver: (result: ReviewResult, signal: AbortSignal) => Promise<void>, busy: () => boolean,
  options: AutoReviewOptions, usesDurableQuota: () => boolean) {
  const { minEvents, minUserMessages, maxWaitDays, jitterRatio = 0 } = options;
  if ([minEvents, minUserMessages].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
      (maxWaitDays !== undefined && !(maxWaitDays > 0 && maxWaitDays <= 36500)) || !(jitterRatio >= 0 && jitterRatio <= 1))
    throw new RangeError("invalid_auto_review_options");
  const auto: Schedule = { minEvents, minUserMessages, maxWaitDays, reviewAutoIntervalMinutes: config.reviewAutoIntervalMinutes,
    reviewAutoMaxRunsPerDay: config.reviewAutoMaxRunsPerDay };
  let timer: NodeJS.Timeout | undefined, job: Promise<void> | undefined, active: AbortController | undefined;
  let stopped = false, day = "", count = 0;
  const tick = () => {
    if (stopped || job || busy()) return;
    // Preserve the in-process limit for existing run-only adapters. ReviewService
    // reserves against durable state under review.lock instead.
    const today = new Date().toISOString().slice(0, 10);
    if (day !== today) { day = today; count = 0; }
    if (count >= config.reviewAutoMaxRunsPerDay) return;
    active = new AbortController();
    const { signal } = active;
    job = service.run({ signal, auto }).then(async result => {
      if (signal.aborted || (result.kind === "ok" ? result.noNew : result.error === "busy")) return;
      if (!usesDurableQuota() && (result.kind === "error" || result.consumed)) count++;
      if (result.kind === "error") log(result.error === "window_quarantined" ? "review_window_quarantined" : "review_run_failed");
      else if (result.proposals?.length) await deliver(result, signal);
    }).catch(() => log("review_run_failed")).finally(() => { active = undefined; job = undefined; });
  };
  return {
    start() {
      if (!stopped && !timer && config.reviewAutoEnabled && config.historyArchiveEnabled) {
        // Positive skew preserves the configured minimum interval and spreads restarts.
        const interval = config.reviewAutoIntervalMinutes * 60000;
        timer = setInterval(tick, interval + Math.floor(Math.random() * jitterRatio * interval)).unref();
      }
    },
    abortActive() { active?.abort(); },
    async stop() { stopped = true; clearInterval(timer); active?.abort(); await job; },
  };
}
