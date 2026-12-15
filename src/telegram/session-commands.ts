import { isApprovalMode } from "../policy/permission-policy.js";
import { configuredApprovalMode } from "../config.js";
import { backendModelResolver } from "../backend/model-selection.js";
import { modelGroup } from "../backend/registry.js";
import { basename } from "node:path";
import { InlineKeyboard } from "grammy";
import type { MessageKey } from "../i18n.js";
import { redact, redactSecrets } from "../logger.js";
import type { createCwdUi } from "./cwd-ui.js";
import type { TelegramUiHost } from "./ui-host.js";
import type { UiRegistry } from "./ui-registry.js";

export function registerSessionCommands(host: TelegramUiHost, cwdUi: ReturnType<typeof createCwdUi>,
  batcher: { drop(chatKey: string): boolean }) {
  const { bot, manager, config, key, tr, ct, argument, safe, reply, assertTopicOpen, flushInbound } = host;

  const summary = (chatKey: string) => {
    assertTopicOpen(chatKey);
    const s = manager.snapshot(chatKey);
    const st = (name: MessageKey) => tr(chatKey, name);
    const missing = st(s.sessionStatus === "hibernated" ? "hibernatedOptions" : s.loaded ? "unsupportedModel" : "notLoaded");
    const session = s.sessionStatus === "none" ? st("none") : tr(chatKey, "sessionWithStatus", {
      id: redactSecrets(s.state.activeSessionId!).slice(0, 8), status: st(s.sessionStatus === "running" ? "sessionRunning" : "sessionHibernated"),
    });
    return tr(chatKey, "summary", { session,
      cwd: s.sessionStatus === "none" ? st("notCreated") : s.state.activeSessionCwd ?? st("notCreated"), defaultCwd: s.state.defaultCwd,
      options: ["model", "thought_level", "mode"].map(id =>
        id + st("separator") + (s.options.find(o => o.id === id)?.currentValue ??
          (id === "mode" ? s.state.preferredMode ?? configuredApprovalMode(config, manager.backendKind()) : missing))).join("\n") });
  };

  bot.command("commands", safe(async ctx => {
    const list = await manager.listNativeCommands(key(ctx)), locale = manager.locale(key(ctx));
    await reply(ctx, list.length ? ct(ctx, "nativeCommandsTitle") + "\n" + list.map(command => {
      const name = redact(command.name, locale).slice(0, 100);
      const description = command.description ? redact(command.description, locale).slice(0, 120) : "";
      return "/" + name + (description ? " — " + description : "");
    }).join("\n") : ct(ctx, "nativeCommandsEmpty"));
  }));

  bot.command("new", safe(async ctx => {
    const chatKey = key(ctx);
    let arg = argument(ctx); const force = /^force(?:\s|$)/.test(arg);
    // Drop only the collecting batch. Earlier flushed jobs still own their FIFO slots.
    if (force) { arg = arg.replace(/^force\s*/, ""); batcher.drop(chatKey); }
    manager.userInput(chatKey); await flushInbound(chatKey);
    await manager.newSession(chatKey, arg || undefined, force);
    await reply(ctx, ct(ctx, "newSession") + "\n" + summary(chatKey));
  }));

  bot.command("cancel", safe(async ctx => {
    const chatKey = key(ctx), dropped = batcher.drop(chatKey);
    manager.userInput(chatKey); await flushInbound(chatKey);
    if (!await manager.cancel(chatKey)) await reply(ctx, ct(ctx, dropped ? "cancelled" : "noTask"));
  }));

  bot.command("cwd", safe(async ctx => {
    const arg = argument(ctx), chatKey = key(ctx);
    if (!arg) return cwdUi.show(ctx);
    await flushInbound(chatKey);
    if (arg === "reset") await manager.resetCwd(chatKey);
    else await manager.setCwd(chatKey, arg);
    cwdUi.clearChat(chatKey);
    await reply(ctx, ct(ctx, "cwdUpdated"));
  }));

  return summary;
}

export function registerSessionMenus(host: TelegramUiHost, registry: UiRegistry, summary: (chatKey: string) => string) {
  const { bot, manager, key, ct, argument, safe, reply, flushInbound, removeProviderButtons } = host;
  const { getProviderEpoch } = registry;

  for (const [command, id, prefix] of [["model", "model", "m"], ["effort", "thought_level", "e"], ["mode", "mode", "md"]] as const) {
    bot.command(command, safe(async ctx => {
      const chatKey = key(ctx); await flushInbound(chatKey); await manager.ensureSession(chatKey);
      const epoch = getProviderEpoch(), s = manager.snapshot(chatKey), option = s.options.find(o => o.id === id);
      if (!option) { await reply(ctx, ct(ctx, id === "thought_level" ? "effortUnsupported" : "configUnsupported")); return; }
      const arg = argument(ctx).toLowerCase();
      const available = id === "mode" ? option.options.filter(o => isApprovalMode(o.value)) : option.options;
      const matches = available.filter(o => command === "model" ? o.value.toLowerCase().includes(arg) || o.name.toLowerCase().includes(arg) : o.value.toLowerCase() === arg);
      if (arg && matches.length === 1) {
        await manager.setConfig(chatKey, id, matches[0]!.value);
        await reply(ctx, ct(ctx, "configSet", { id, value: matches[0]!.value, next: manager.snapshot(chatKey).turn ? ct(ctx, "nextTurn") : "" })); return;
      }
      const keyboard = new InlineKeyboard(), choices = new Map<string, { id: string; value: string }>();
      let visible = available, filterHint = false;
      if (command === "model") {
        if (arg) visible = matches;
        else if (option.options.length > 20) {
          const id = s.state.activeSessionId;
          const local = modelGroup(option, id ? backendModelResolver(manager.client)?.(id, {}) : undefined);
          visible = local.length ? local : option.options;
          // Keep the active model discoverable even when its provider has >20 models.
          visible = [...visible].sort((a, b) => Number(b.value === option.currentValue) - Number(a.value === option.currentValue));
          filterHint = true;
        }
        filterHint ||= visible.length > 20;
        visible = visible.slice(0, 20);
      }
      visible.forEach((o, index) => {
        const data = prefix + ":" + (command === "model" ? index : o.value);
        if (Buffer.byteLength(data) > 64) return;
        choices.set(data, { id, value: o.value }); keyboard.text(redact(o.name, manager.locale(chatKey)).slice(0, 100), data).row();
      });
      const messageId = await reply(ctx, (arg && matches.length === 0 ? ct(ctx, "noMatch") : "") + ct(ctx, "configCurrent", { id, value: option.currentValue }) +
        (filterHint ? "\n" + ct(ctx, "modelFilterHint") : ""), keyboard);
      if (epoch !== getProviderEpoch()) { await removeProviderButtons(chatKey, messageId); return; }
      registry.rememberMenu(chatKey, { messageId, version: s.version, sessionId: s.state.activeSessionId, choices });
    }));
  }

  bot.command("sessions", safe(async ctx => {
    const chatKey = key(ctx), epoch = getProviderEpoch(), sessions = await manager.listSessions(chatKey, argument(ctx) === "all");
    if (epoch !== getProviderEpoch()) return;
    if (!sessions.length) { registry.removeSessions(chatKey); await reply(ctx, ct(ctx, "noSessions")); return; }
    const keyboard = new InlineKeyboard();
    const text = sessions.map((s, index) => {
      keyboard.text(ct(ctx, "resumeButton", { number: index + 1 }), "r:" + index).row();
      return (index + 1) + ". " + redact(s.title ?? s.sessionId, manager.locale(chatKey)).slice(0, 120) + " [" + basename(s.cwd ?? ct(ctx, "unknownCwd")) + "]\n" + redactSecrets(s.sessionId).slice(0, 8) + " · " + (s.updatedAt ?? ct(ctx, "unknownTime"));
    }).join("\n\n");
    const messageId = await reply(ctx, text, keyboard);
    if (epoch !== getProviderEpoch()) { await removeProviderButtons(chatKey, messageId); return; }
    registry.rememberSessions(chatKey, { messageId, sessions, version: manager.snapshot(chatKey).version });
  }));

  bot.command("resume", safe(async ctx => {
    const chatKey = key(ctx), cached = registry.getSessions(chatKey);
    manager.userInput(chatKey); await flushInbound(chatKey);
    const session = await manager.resolveSession(chatKey, argument(ctx), cached && cached.expires > Date.now() ? cached.sessions : []);
    await manager.resumeSession(chatKey, session); await reply(ctx, ct(ctx, "resumed") + "\n" + summary(chatKey));
  }));
}
