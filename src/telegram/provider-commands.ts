import { backendDisplayName } from "../backend/registry.js";
import type { AccountRateLimits } from "../backend/types.js";
import { formatUsageResult, type UsageResult } from "./usage.js";
import { backendMessageKeys } from "../i18n.js";
import { parseProviderArgument } from "./provider-actions.js";
import type { TelegramUiHost } from "./ui-host.js";
import type { UiRegistry } from "./ui-registry.js";

export function registerProviderCommands(host: TelegramUiHost, registry: UiRegistry, sharedUsage: () => Promise<UsageResult>) {
  const { bot, manager, shutdownSignal, isTopicDeleted, key, ct, argument, safe, reply, flushInbound } = host;
  const { getProviderEpoch, providerName, clearProviderCards, providerCard } = registry;

  bot.command("usage", safe(async ctx => {
    const { usageQuery, kind } = manager.backendCapabilities();
    const addWindows = (lines: string[], limits: AccountRateLimits) => {
      for (const w of [limits.primary, limits.secondary]) {
        if (!w) continue;
        const minutes = w.windowDurationMins;
        const window = minutes === 300 ? ct(ctx, "codexFiveHours") : minutes === 10080 ? ct(ctx, "codexWeekly")
          : minutes ? ct(ctx, "codexMinutes", { minutes }) : ct(ctx, "notProvided");
        lines.push(ct(ctx, "codexWindow", { window, used: Number(w.usedPercent.toFixed(1)),
          reset: w.resetsAt == null ? ct(ctx, "notProvided") : new Date(w.resetsAt * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC" }));
      }
    };
    if (usageQuery === "rate_limits") {
      let limits;
      try { limits = await manager.getRateLimits({ signal: shutdownSignal }); }
      catch { if (!shutdownSignal.aborted) await reply(ctx, ct(ctx, "codexUsageFailed")); return; }
      if (shutdownSignal.aborted) return;
      const lines = [ct(ctx, "codexUsage")];
      addWindows(lines, limits);
      const credits = limits.credits;
      if (credits) lines.push(ct(ctx, "codexCredits", {
        balance: credits.unlimited ? ct(ctx, "codexUnlimited") : credits.balance ?? (credits.hasCredits ? ct(ctx, "notProvided") : "0"),
      }));
      if (lines.length === 1) lines.push(ct(ctx, "notProvided"));
      await reply(ctx, lines.join("\n"));
      return;
    }
    if (usageQuery === "session_stats") {
      let stats;
      try { stats = await manager.getSessionStats(key(ctx), { signal: shutdownSignal }); }
      catch { if (!shutdownSignal.aborted) await reply(ctx, ct(ctx, "piUsageFailed")); return; }
      if (shutdownSignal.aborted) return;
      if (!stats) { await reply(ctx, ct(ctx, "piUsageNoSession")); return; }
      const snapshot = manager.snapshot(key(ctx)), context = stats.contextUsage;
      const lines = [ct(ctx, "sessionUsage", {
        backend: backendDisplayName[kind],
        model: snapshot.options.find(o => o.id === "model")?.currentValue || ct(ctx, "notProvided"),
        thinking: snapshot.options.find(o => o.id === "thought_level")?.currentValue || ct(ctx, "notProvided"),
        contextTokens: context?.tokens ?? "?", contextWindow: context?.contextWindow ?? "?",
        percent: context?.percent == null ? "?" : context.percent.toFixed(1),
        ...stats.tokens, cost: stats.cost.toFixed(4),
      })];
      if (stats.totalMessages !== undefined) lines.push(ct(ctx, "sessionMessages", {
        messages: stats.totalMessages, user: stats.userMessages ?? "?", assistant: stats.assistantMessages ?? "?",
        tools: stats.toolCalls ?? "?", results: stats.toolResults ?? "?",
      }));
      if (stats.subscriptionType) lines.push(ct(ctx, "subscriptionType", { type: stats.subscriptionType }));
      if (stats.rateLimits) addWindows(lines, stats.rateLimits);
      await reply(ctx, lines.join("\n"));
      return;
    }
    if (usageQuery === "quota") {
      // Manual queries and quota probes share the same subscription-only process.
      const result = await sharedUsage();
      await reply(ctx, formatUsageResult(result, manager.locale(key(ctx))) +
        (manager.activeProvider() !== "subscription" ? "\n\n" + ct(ctx, "providerUsageHint") : ""));
      return;
    }
    usageQuery satisfies "none";
    await reply(ctx, ct(ctx, "notProvided"));
  }));

  bot.command("provider", safe(async ctx => {
    if (!manager.supportsProviders()) {
      await reply(ctx, ct(ctx, backendMessageKeys(manager.backendKind()).providerUnsupported));
      return;
    }
    const chatKey = key(ctx), arg = argument(ctx);
    if (arg) {
      const provider = parseProviderArgument(arg);
      if (!provider) { await reply(ctx, ct(ctx, "providerUsage")); return; }
      await flushInbound(chatKey);
      if (shutdownSignal.aborted) return;
      const changed = await manager.switchProvider(provider);
      await reply(ctx, ct(ctx, changed ? "providerSwitched" : "providerSame", { provider: providerName(chatKey, provider) }));
      return;
    }
    const provider = manager.activeProvider(), epoch = getProviderEpoch(), s = manager.snapshot(chatKey);
    const api = provider !== "subscription";
    const saved = manager.providerPreferences(s.state, provider);
    const text = ct(ctx, "providerOverview", {
      status: ct(ctx, "providerStatus", { provider: providerName(chatKey, provider) }),
      model: s.options.find(o => o.id === "model")?.currentValue ?? saved.model ?? ct(ctx, "notLoaded"),
      effort: s.options.find(o => o.id === "thought_level")?.currentValue ?? saved.effort ?? ct(ctx, "notLoaded"),
      background: ct(ctx, "providerBackground"),
    });
    clearProviderCards(chatKey);
    if (!api && !manager.recoveryTarget()) { await reply(ctx, text + "\n\n" + ct(ctx, "providerUnavailable")); return; }
    await providerCard(chatKey, text, [api ? "sub" : "api"], () => !shutdownSignal.aborted && !isTopicDeleted(chatKey) && epoch === getProviderEpoch());
  }));
}
