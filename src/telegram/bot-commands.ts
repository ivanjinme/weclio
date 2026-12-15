import type { Context } from "grammy";
import type { UsageResult } from "./usage.js";
import { listBotSkills, readBotSkill, skillDescription, SKILL_MANAGER_NAME } from "../bridge/skills/skills.js";
import { backendMessageKeys, t, commands, help, type Locale } from "../i18n.js";
import { log, logTelegramError } from "../logger.js";
import type { UiRegistry } from "./ui-registry.js";
import type { createCwdUi } from "./cwd-ui.js";
import type { createCronUi } from "./cron-ui.js";
import { formatContextUsage, type telegramRetry as retryFn } from "./formatter.js";
import { registerProviderCommands } from "./provider-commands.js";
import { registerSessionCommands, registerSessionMenus } from "./session-commands.js";
import { registerWorkspaceCommands } from "./workspace-commands.js";
import type { createReviewUi } from "./review-ui.js";
import type { createSkillsUi } from "./skills-ui.js";
import { encodeChatKey, isThreadNotFoundError, logTopicDeliveryError, parseChatKey, sanitizeTopicName } from "./topics.js";
import type { BotServices, TelegramUiHost } from "./ui-host.js";
import { readWandaVersion } from "../version.js";

export interface BotCommandsDeps {
  host: TelegramUiHost;
  backend: () => { version: string; pid?: number; connected: boolean };
  services: BotServices;
  registry: UiRegistry;
  sharedUsage: () => Promise<UsageResult>;
  clearRenderers: (chatKey: string) => void;
  batcher: { clearChat(chatKey: string): void; drop(chatKey: string): boolean };
  cwdUi: ReturnType<typeof createCwdUi>;
  cronUi: ReturnType<typeof createCronUi>;
  reviewUi: ReturnType<typeof createReviewUi>;
  skillsUi: ReturnType<typeof createSkillsUi>;
  telegramRetry: typeof retryFn;
}

export function registerBotCommands(deps: BotCommandsDeps) {
  const wandaVersion = readWandaVersion();
  const { host, backend, services, registry, sharedUsage, clearRenderers, batcher, cwdUi, cronUi, reviewUi, skillsUi, telegramRetry } = deps;
  const { providerName } = registry;
  const { bot, config, manager, markTopicDeleted, key, ct, argument, safe, reply, send, flushInbound } = host;

  const resolveSkillCommand = async (raw: string) => {
    const lowered = raw.toLowerCase(), options = manager.memoryOptions();
    const candidates = lowered.includes("_") ? [lowered, lowered.replace(/_/g, "-")] : [lowered];
    for (const candidate of candidates) {
      const result = await (services.readBotSkill ?? readBotSkill)(options, candidate);
      if (result.kind === "ok") return result;
    }
    return undefined;
  };

  const buildMenuCommands = async (locale: Locale) => {
    const base = commands(locale), seen = new Set(base.map(c => c.command));
    const listing = await (services.listBotSkills ?? listBotSkills)(manager.memoryOptions());
    for (const skill of listing.skills) {
      if (skill.skipped || skill.name === SKILL_MANAGER_NAME || base.length >= 100) continue;
      const command = skill.name.replace(/-/g, "_");
      if (!/^[a-z0-9_]{1,32}$/.test(command) || seen.has(command)) continue;
      seen.add(command);
      const prefix = skill.source === "knowledge"
        ? t(locale, "knowledgeLabel") : t(locale, "skillLabel");
      const summaryText = skillDescription(skill.description) || skill.name;
      base.push({ command, description: Array.from(prefix + summaryText).slice(0, 250).join("") });
    }
    return base;
  };

  reviewUi.registerCommand();
  bot.command("help", safe(ctx => reply(ctx, help(manager.locale(key(ctx))))));
  cronUi.registerCommand();
  skillsUi.registerCommand();

  bot.command("footer", safe(async ctx => {
    const chatKey = key(ctx), arg = argument(ctx).toLowerCase();
    if (arg && !["on", "off", "status"].includes(arg)) return reply(ctx, ct(ctx, "footerUsage"));
    const enabled = arg === "status" ? manager.footerEnabled(chatKey) :
      manager.setFooterEnabled(chatKey, arg ? arg === "on" : !manager.footerEnabled(chatKey));
    return reply(ctx, ct(ctx, enabled ? "footerOn" : "footerOff"));
  }));

  registerWorkspaceCommands(host, services);

  bot.command("compact", safe(async ctx => {
    await flushInbound(key(ctx));
    const arg = argument(ctx), skip = /^--(?:skip-flush|no-flush)(?:\s|$)/.exec(arg);
    const result = await manager.compact(key(ctx), (skip ? arg.slice(skip[0].length).trim() : arg) || undefined, { skipFlush: !!skip });
    if (result?.skippedReason === "nothing_to_compact") await reply(ctx, ct(ctx, "compactNothingToCompact"));
    else if (result?.skippedReason === "already_compacted") await reply(ctx, ct(ctx, "compactAlreadyCompacted"));
    else if (result) await reply(ctx, ct(ctx, "compactDone") +
      (result.tokensBefore !== undefined || result.estimatedTokensAfter !== undefined ? "\n" + ct(ctx, "compactTokens", {
        before: result.tokensBefore ?? "?", after: result.estimatedTokensAfter ?? "?",
      }) : ""));
  }));

  registerProviderCommands(host, registry, sharedUsage);
  const summary = registerSessionCommands(host, cwdUi, batcher);

  const topicsEnabled = () => bot.isInited() && Boolean(bot.botInfo.has_topics_enabled);
  const topicStatus = (ctx: Context) => {
    const { threadId } = parseChatKey(key(ctx));
    return ct(ctx, "topicMode", { mode: ct(ctx, topicsEnabled() ? "topicsEnabled" : "topicsDisabled"),
      thread: threadId === undefined ? ct(ctx, "mainChat") : ct(ctx, "topicThread", { id: threadId }) });
  };

  bot.command("topic", safe(async ctx => {
    const arg = argument(ctx), match = /^(new|rename|delete)(?:\s+([\s\S]*))?$/i.exec(arg);
    const command = match?.[1]?.toLowerCase(), rename = command === "rename", deleting = command === "delete";
    const rawName = match ? (match[2] ?? "").trim() : arg;
    if ((!deleting && !rawName) || (deleting && rawName && rawName.toLowerCase() !== "force")) {
      await reply(ctx, ct(ctx, "topicUsage") + "\n\n" + topicStatus(ctx)); return;
    }
    if (!topicsEnabled()) {
      try { bot.botInfo = await bot.api.getMe(); } catch { /* Treat an unsuccessful refresh as disabled. */ }
    }
    if (!topicsEnabled()) { await reply(ctx, ct(ctx, "topicEnable")); return; }
    const chatKey = key(ctx), { chatId, threadId } = parseChatKey(chatKey);
    if (deleting) {
      if (threadId === undefined) { await reply(ctx, ct(ctx, "topicDeleteInside")); return; }
      const force = rawName.toLowerCase() === "force";
      if (!force && manager.snapshot(chatKey).turn) { await reply(ctx, ct(ctx, "topicDeleteRunning")); return; }
      // Telegram may refuse deletion (e.g. the last topic). Do not cancel or clear anything first.
      try { await telegramRetry(() => bot.api.deleteForumTopic(chatId, threadId)); }
      catch (error) {
        if (isThreadNotFoundError(error)) log("topic_not_found");
        else { logTelegramError(error); await reply(ctx, ct(ctx, "topicDeleteFailed")); return; }
      }
      markTopicDeleted(chatKey);
      batcher.clearChat(chatKey); registry.clearChat(chatKey);
      cwdUi.clearChat(chatKey, false); cronUi.clearChat(chatKey); reviewUi.clearChat(chatKey); skillsUi.clearChat(chatKey);
      clearRenderers(chatKey);
      await manager.deleteChat(chatKey, true);
      return; // No confirmation to the deleted topic or main chat.
    }
    if (rename && threadId === undefined) { await reply(ctx, ct(ctx, "topicRenameInside")); return; }
    const name = sanitizeTopicName(rawName);
    if (!name) { await reply(ctx, ct(ctx, "topicNameInvalid")); return; }
    try {
      if (rename) {
        await telegramRetry(() => bot.api.editForumTopic(chatId, threadId!, { name }));
        await reply(ctx, ct(ctx, "topicRenamed", { name }));
      } else {
        const created = await telegramRetry(() => bot.api.createForumTopic(chatId, name));
        // Do not initialize a runtime or an ACP session for an empty new topic.
        try { await send(encodeChatKey(chatId, created.message_thread_id), ct(ctx, "topicReady")); }
        catch (error) { logTopicDeliveryError(error); }
        await reply(ctx, ct(ctx, "topicCreated", { name, id: created.message_thread_id }));
      }
    } catch (error) {
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      logTelegramError(error);
      await reply(ctx, ct(ctx, "topicFailed"));
    }
  }));

  bot.command("status", safe(async ctx => {
    const b = backend(), snapshot = manager.snapshot(key(ctx)), t = snapshot.turn;
    const ui = backendMessageKeys(manager.backendKind());
    const knowledgeSkills = manager.memoryOptions().knowledgeSkills;
    await reply(ctx, ct(ctx, "wandaVersion", { version: wandaVersion }) + "\n" + ct(ctx, ui.status, { version: b.version,
      connection: ct(ctx, b.connected ? ui.connected : ui.disconnected),
      pid: b.pid ?? ct(ctx, "none"), summary: summary(key(ctx)),
      task: t ? ct(ctx, "taskDetails", { state: ct(ctx, t.canceling ? "canceling" : "running"),
        seconds: Math.max(0, Math.round((Date.now() - t.startedAt) / 1000)), steer: t.steerCount }) : ct(ctx, "idle"),
      approvals: t?.pendingApprovals.size ?? 0, questions: t?.pendingQuestions.size ?? 0,
      context: formatContextUsage(snapshot.contextUsage, manager.locale(key(ctx))) }) + "\n" +
      (!manager.supportsProviders() ? "" : ct(ctx, "providerStatus", { provider: providerName(key(ctx)) }) +
        (manager.activeProvider() !== "subscription" ? "\n" + ct(ctx, "providerBackground") : "") + "\n") +
      topicStatus(ctx) +
      (config.knowledgeRoot ? "\n" + ct(ctx, "knowledgeRoot", { path: config.knowledgeRoot }) : "") +
      (knowledgeSkills !== undefined ? `\nKNOWLEDGE_SKILLS: ${knowledgeSkills.length ? ct(ctx, "selectedCount", { n: knowledgeSkills.length }) : "NONE"}` : ""));
  }));

  registerSessionMenus(host, registry, summary);
  return { summary, buildMenuCommands, resolveSkillCommand };
}
