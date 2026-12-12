import type { Config } from "../config.js";
import { GeminiWeeklyQuotaProbe, queryUsage, type UsageResult } from "./agy/usage.js";

export { formatUsageResult, type UsageResult } from "./agy/usage.js";
export type QuotaQuery = typeof queryUsage;
export type QuotaProbe = Pick<GeminiWeeklyQuotaProbe, "probe">;

// Only usageQuery=quota needs a separate CLI. Session stats and account rate
// limits stay on the live backend; recovery and /usage share one quota query.
export function quotaUsage(config: Partial<Pick<Config, "agyBinary">>, signal: AbortSignal, query: QuotaQuery = queryUsage) {
  let pending: Promise<UsageResult> | undefined;
  const sharedUsage = (): Promise<UsageResult> => {
    if (pending) return pending;
    const job = Promise.resolve().then(() => query(config.agyBinary ?? "agy", { signal }));
    pending = job;
    void job.finally(() => { if (pending === job) pending = undefined; }).catch(() => {});
    return job;
  };
  return { sharedUsage, pendingUsage: () => pending, quotaProbe: new GeminiWeeklyQuotaProbe(sharedUsage) };
}
