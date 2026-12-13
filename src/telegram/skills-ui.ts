import { InlineKeyboard, type Context } from "grammy";
import { resolve } from "node:path";
import { SkillProposalService, MAX_SKILL_PROPOSALS_PER_TURN, type SkillProposalResult } from "../bridge/skills/store.js";
import { changeId, summary, details, type Change } from "../bridge/skills/format.js";
import { auditBotSkills, formatSkillAuditReport } from "../bridge/skills/audit.js";
import { readSkillUsage } from "../bridge/skills/usage.js";
import { listBotSkills, readBotSkill, skillDescription } from "../bridge/skills/skills.js";
import { sessionBackend } from "../bridge/state-store.js";
import { redactSecrets } from "../logger.js";
import { checkAbort, splitText, splitPlainText, renderTables } from "./formatter.js";
import { t, resolveLocale, cleanSkillFocus, skillDraftPrompt, skillUsePrompt, type Locale, type MessageKey } from "../i18n.js";
import { CardActionStore, clearCardButtons } from "./action-store.js";
import { MENU_TTL, type SkillFlight, type TelegramUiHost } from "./ui-host.js";

type Card = { chatKey: string; messageId: number; expires: number; group: "sh" | "sp"; id: string; decision: boolean };

export interface SkillsUiDependencies {
  skillProposals: Pick<SkillProposalService, "list" | "show" | "approve" | "reject"> &
    Partial<Pick<SkillProposalService, "history" | "showHistory" | "rollback">>;
  auditBotSkills?: typeof auditBotSkills;
  readSkillUsage?: typeof readSkillUsage;
  listBotSkills?: typeof listBotSkills;
  readBotSkill?: typeof readBotSkill;
}

export function createSkillsUi(host: TelegramUiHost, deps: SkillsUiDependencies) {
  const { skillProposals } = deps;
  const actions = new CardActionStore<Card>(256, MENU_TTL);
  const inFlightSkillSends = new Set<SkillFlight>();

  const isFlightLive = (flight: SkillFlight) =>
    !flight.invalidated && !flight.signal?.aborted && !host.shutdownSignal.aborted && !host.isTopicDeleted(flight.chatKey);
  const createFlight = (chatKey: string, signal?: AbortSignal): SkillFlight => {
    const flight: SkillFlight = { chatKey, invalidated: false, ...(signal ? { signal } : {}) };
    inFlightSkillSends.add(flight);
    return flight;
  };
  const releaseFlight = (flight: SkillFlight) => { inFlightSkillSends.delete(flight); };

  const clearChat = (chatKey: string) => {
    actions.deleteChat(chatKey);
    for (const f of inFlightSkillSends) if (f.chatKey === chatKey) f.invalidated = true;
  };
  const errorKey = (result: Extract<SkillProposalResult, { kind: "error" }>, history: boolean): MessageKey => {
    if (result.error === "applied_queue_unsaved") return "skillQueueUnsaved";
    if (result.error === "busy") return "skillProposalBusy";
    if (result.error === "conflict") return history ? "skillLedgerConflict" : "skillProposalConflict";
    if (result.error === "missing") return history ? "skillLedgerMissing" : "skillProposalMissing";
    return history ? "skillLedgerFailed" : "skillProposalFailed";
  };
  const sendSkillChunks = async (flight: SkillFlight, text: string, keyboard?: InlineKeyboard) => {
    let messageId: number | undefined;
    const chunks = splitPlainText(redactSecrets(text));
    for (let i = 0; i < chunks.length; i++) {
      if (!isFlightLive(flight)) return undefined;
      messageId = (await host.send(flight.chatKey, chunks[i]!, i === chunks.length - 1 ? keyboard : undefined, flight.signal)).message_id;
    }
    return isFlightLive(flight) ? messageId : undefined;
  };

  async function cards(flight: SkillFlight, locale: Locale, result: SkillProposalResult, history = false) {
    if (result.kind === "error") return sendSkillChunks(flight, t(locale, errorKey(result, history)));
    const detail = result.proposal ?? result.entry, group = history ? "sh" : "sp";
    const rows = detail ? [detail] : result.entries ?? result.proposals ?? [];
    if (!rows.length) return sendSkillChunks(flight, t(locale, history ? "skillHistoryEmpty" : "skillProposalsEmpty"));
    const keyboard = new InlineKeyboard(), bindings = new Map<string, Change>();
    const lines = [t(locale, history ? "skillHistoryTitle" : "skillProposalsTitle")];
    const limit = history ? 10 : 20;
    for (const row of rows.slice(0, limit)) {
      const token = actions.reserveToken(new Set(bindings.keys()));
      bindings.set(token, row);
      if (!detail) {
        const label = summary(row, locale);
        lines.push(label);
        keyboard.text(label, group + ":s:" + token).row();
      } else if (history) keyboard.text(t(locale, "skillRollbackButton"), "sh:r:" + token);
      else keyboard.text(t(locale, "skillProposalApproveButton"), "sp:a:" + token).text(t(locale, "reviewRejectButton"), "sp:r:" + token);
    }
    if (rows.length > limit) lines.push(history ? t(locale, "skillHistoryTruncated") :
      t(locale, "skillProposalsListTruncated", { count: rows.length - limit }));
    lines.push(t(locale, history ? "skillHistoryHint" : "skillProposalsHint"));
    const messageId = await sendSkillChunks(flight, detail ? details(detail, locale, false) : lines.join("\n"), keyboard);
    if (messageId && isFlightLive(flight)) for (const [token, row] of bindings)
      actions.remember(token, { chatKey: flight.chatKey, messageId, group, id: changeId(row), decision: !!detail });
  }

  const sendSkillProposals = async (chatKey: string, ids: string[], truncated: number, signal?: AbortSignal, parentFlight?: SkillFlight) => {
    const flight = parentFlight ?? { chatKey, invalidated: false, signal };
    flight.signal ??= signal;
    if (!parentFlight) inFlightSkillSends.add(flight);
    try {
      // locale() may allocate a runtime: never touch it after deletion/abort, even for empty IDs.
      if (!isFlightLive(flight) || (!ids.length && !truncated)) return;
      const locale = resolveLocale(undefined, host.config.locale ?? "auto", host.manager.locale(chatKey));
      const unique = [...new Set(ids)].filter(id => /^[a-f0-9]{8}$/.test(id));
      for (const id of unique.slice(0, MAX_SKILL_PROPOSALS_PER_TURN)) {
        if (signal) checkAbort(signal);
        if (!isFlightLive(flight)) return;
        // Only exact protected-store records can become cards; model text never supplies material.
        const result = skillProposals.show(id);
        if (result.kind === "error" || result.proposal?.proposalId === id) await cards(flight, locale, result);
      }
      const count = truncated + Math.max(0, unique.length - MAX_SKILL_PROPOSALS_PER_TURN);
      if (count && isFlightLive(flight)) await host.send(chatKey, t(locale, "skillProposalsTruncated", { count }), undefined, signal);
    } finally { if (!parentFlight) inFlightSkillSends.delete(flight); }
  };

  const registerCommand = () => {
    host.bot.command("skills", host.safe(async ctx => {
      const name = host.argument(ctx), options = host.manager.memoryOptions(), chatKey = host.key(ctx);
      const parts = name.split(/\s+/).filter(Boolean), proposalAction = parts[0]?.toLowerCase();
      if (proposalAction === "audit") {
        if (parts.length !== 1) { await host.reply(ctx, host.ct(ctx, "skillAuditUsage")); return; }
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        const report = (deps.auditBotSkills ?? auditBotSkills)(options);
        const flight: SkillFlight = { chatKey, invalidated: false };
        inFlightSkillSends.add(flight);
        try { await sendSkillChunks(flight, formatSkillAuditReport(report, locale)); }
        finally { inFlightSkillSends.delete(flight); }
        return;
      }
      if (proposalAction && ["history", "proposals", "rollback", "show", "approve", "reject"].includes(proposalAction)) {
        const history = proposalAction === "history" || proposalAction === "rollback", id = parts[1] ?? "";
        if (proposalAction === "history" ? parts.length > 2 : proposalAction === "proposals" ? parts.length !== 1 :
          parts.length !== 2 || !/^[a-f0-9]{8}$/.test(id)) {
          await host.reply(ctx, host.ct(ctx, "skillProposalsUsage")); return;
        }
        const result = proposalAction === "history" ? skillProposals.history?.(parts[1], 11) :
          proposalAction === "rollback" ? skillProposals.rollback?.(id) :
          proposalAction === "proposals" ? skillProposals.list() : proposalAction === "show" ? skillProposals.show(id) :
          proposalAction === "approve" ? skillProposals.approve(id) : skillProposals.reject(id);
        if (!result) { await host.reply(ctx, host.ct(ctx, "skillLedgerFailed")); return; }
        if (result.kind === "ok" && ["approve", "reject", "rollback"].includes(proposalAction)) {
          await host.reply(ctx, host.ct(ctx, history ? "skillRollbackDone" : proposalAction === "approve" ? "skillProposalApproved" : "skillProposalRejected"));
          return;
        }
        const flight = createFlight(chatKey);
        try { await cards(flight, resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey)), result, history); }
        finally { releaseFlight(flight); }
        return;
      }
      const action = /^(draft|use)(?:\s+([\s\S]*))?$/.exec(name);
      if (action) {
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        if (action[1] === "draft") {
          const snapshot = host.manager.snapshot(chatKey), sessionId = snapshot.state.activeSessionId;
          if (!sessionId || sessionBackend(snapshot.state) !== host.manager.backendKind() ||
            (snapshot.state.activeSessionProvider ?? "subscription") !== host.manager.activeProvider()) {
            await host.reply(ctx, host.ct(ctx, "skillDraftNoSession")); return;
          }
          if (snapshot.turn) { await host.reply(ctx, host.ct(ctx, "skillDraftBusy")); return; }
          host.manager.setLocale(chatKey, locale);
          const focus = cleanSkillFocus(action[2] ?? "");
          host.manager.userInput(chatKey); await host.flushInbound(chatKey);
          const result = await host.manager.promptSkillDraft(chatKey, sessionId,
            skillDraftPrompt(locale, resolve(options.defaultCwd, ".agents", "skills"), focus),
            "/skills draft" + (focus ? " " + focus : ""));
          if (result !== "started") await host.reply(ctx, host.ct(ctx, result === "busy" ? "skillDraftBusy" : "skillDraftNoSession"));
          return;
        }
        const args = /^(\S+)(?:\s+([\s\S]*))?$/.exec((action[2] ?? "").trim());
        if (!args) { await host.reply(ctx, host.ct(ctx, "skillUseUsage")); return; }
        const result = await (deps.readBotSkill ?? readBotSkill)(options, args[1]!);
        if (result.kind !== "ok") {
          await host.reply(ctx, host.ct(ctx, result.kind === "invalid-name" ? "skillInvalidName" : result.kind === "missing" ? "skillMissing" : "skillSkipped")); return;
        }
        const task = args[2];
        host.manager.setLocale(chatKey, locale);
        host.manager.userInput(chatKey); await host.flushInbound(chatKey);
        await host.manager.prompt(chatKey, skillUsePrompt(locale, result.filePath, task),
          "/skills use " + result.name + (task ? " " + task : ""), result.name);
        return;
      }
      // Listing/detail remain entirely local: no input flush, state write or recovery invalidation.
      if (!name) {
        const result = await (deps.listBotSkills ?? listBotSkills)(options);
        const usage = (deps.readSkillUsage ?? readSkillUsage)(options);
        const showSource = result.skills.some(skill => skill.source === "shared" || skill.source === "knowledge");
        const entries = result.skills.map(skill => {
          const record = Object.hasOwn(usage.store.skills, skill.name) ? usage.store.skills[skill.name] : undefined;
          const activity = usage.kind === "degraded" ? "" : "\n" + (record
            ? host.ct(ctx, "skillUsage", { uses: record.uses, date: record.lastUsedAt.slice(0, 10), failures: record.turnFailures })
            : host.ct(ctx, "skillUnused"));
          const flags = [skill.invalidFrontmatter ? host.ct(ctx, "skillsInvalidFrontmatter") : "",
            skill.nameMismatch ? host.ct(ctx, "skillsNameMismatch") : "", skill.skipped ? host.ct(ctx, "skillsSkipped") : ""].filter(Boolean);
          return host.ct(ctx, "skillsHeader", { name: skill.name + (showSource ? ` [${skill.source}]` : ""), bytes: skill.bytes, subdirs: skill.subdirs.join(", ") || host.ct(ctx, "none") }) +
            "\n" + (skillDescription(skill.description) || host.ct(ctx, "skillsNoDescription")) + (flags.length ? "\n[" + flags.join("; ") + "]" : "") + activity;
        });
        await host.reply(ctx, [host.ct(ctx, entries.length ? (showSource ? "skillsCombinedTitle" : "skillsTitle") : "skillsEmpty"), ...entries,
          ...(result.truncatedList ? [host.ct(ctx, "skillsListTruncated")] : []), host.ct(ctx, "skillsHint")].join("\n\n"));
        return;
      }
      const result = await (deps.readBotSkill ?? readBotSkill)(options, name);
      if (result.kind !== "ok") {
        await host.reply(ctx, host.ct(ctx, result.kind === "invalid-name" ? "skillInvalidName" : result.kind === "missing" ? "skillMissing" : "skillSkipped")); return;
      }
      await host.reply(ctx, host.ct(ctx, "skillsHeader", { name: result.name + (result.source !== "bot" ? ` [${result.source}]` : ""), bytes: result.bytes, subdirs: result.subdirs.join(", ") || host.ct(ctx, "none") }) +
        (result.truncated ? "\n" + host.ct(ctx, "skillTruncated") : ""));
      for (const chunk of splitText(renderTables(redactSecrets(result.text || host.ct(ctx, "skillEmpty")))))
        await host.sendFormatted(chunk, (body, mode) => host.sendText(host.key(ctx), body, { parse_mode: mode }));
    }));
  };

  function handleCallback(ctx: Context, data: string, chatKey: string, ack: (text: string) => Promise<unknown>) {
    const match = /^(sh|sp):([sar]):([a-f0-9]{16})$/.exec(data);
    if (!match) return;
    return (async () => {
      const [, group, op, token] = match, history = group === "sh";
      const bound = actions.get(token!);
      const card = bound?.group === group && bound?.decision === (op !== "s") && !(history && op === "a")
        ? actions.consume(token!, chatKey, ctx.callbackQuery?.message?.message_id) : undefined;
      if (!card) { await ack(host.ct(ctx, history ? "skillLedgerExpired" : "skillProposalExpired")); return; }
      const flight = createFlight(chatKey);
      try {
        await ack(host.ct(ctx, op === "s" ? "reviewOpened" : "approvalSubmitted"));
        if (op !== "s") await clearCardButtons(host, chatKey, card.messageId);
        if (!isFlightLive(flight)) return;
        const result = op === "s" ? history ? skillProposals.showHistory?.(card.id) : skillProposals.show(card.id) :
          history ? skillProposals.rollback?.(card.id) : op === "a" ? skillProposals.approve(card.id) : skillProposals.reject(card.id);
        if (!result) return;
        if (op === "s") await cards(flight, resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey)), result, history);
        else await host.reply(ctx, host.ct(ctx, result.kind === "error" ? errorKey(result, history) :
          history ? "skillRollbackDone" : op === "a" ? "skillProposalApproved" : "skillProposalRejected"));
      } finally { releaseFlight(flight); }
    })();
  }
  const dispose = () => {
    actions.clear();
    for (const entry of inFlightSkillSends) entry.invalidated = true;
    inFlightSkillSends.clear();
  };
  return { registerCommand, handleCallback, sendSkillProposals, createFlight, releaseFlight, isFlightLive,
    prune: () => actions.prune(), clearChat, dispose, inFlightCount: () => inFlightSkillSends.size };
}
