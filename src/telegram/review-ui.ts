import { InlineKeyboard, type Context } from "grammy";
import type { ReviewService, ReviewResult } from "../bridge/review/review.js";
import { proposalLabel, proposalParts } from "../bridge/review/format.js";
import { redactSecrets } from "../core/secrets.js";
import { t, resolveLocale, type Locale, type MessageKey } from "../i18n.js";
import { CardActionStore, clearCardButtons, sendCard, type BoundCardAction } from "./action-store.js";
import { cardChunks, TELEGRAM_LIMIT, type CardBlock, type FormattedChunk } from "./formatter.js";
import { escapeHtml } from "./markdown.js";
import { MAX_PENDING_DELIVERIES, MENU_TTL, type TelegramUiHost } from "./ui-host.js";

type Action = BoundCardAction & (
  | { kind: "show"; id: string }
  | { kind: "decide"; id: string; target: string; last: FormattedChunk }
  | { kind: "rejectAll"; ids: string[] }
);
const errors: Record<string, MessageKey> = { busy: "reviewBusy", conflict: "reviewConflict", missing: "reviewMissing",
  pending_full: "reviewPendingFull", state_invalid: "reviewReadOnly", approval_uncertain: "reviewUncertain" };

export function createReviewUi(host: TelegramUiHost, review: ReviewService) {
  const actions = new CardActionStore<Action>(256, MENU_TTL, 8, undefined, host.ensureUiPrune);
  const flights = new Set<{ key: string }>();
  let job: Promise<ReviewResult> | undefined;
  const localeFor = (key: string, ctx?: Context) => resolveLocale(ctx?.from?.language_code, host.config.locale ?? "auto", host.manager.locale(key));
  const clearChat = (key: string) => {
    actions.deleteChat(key);
    for (const flight of flights) if (flight.key === key) flights.delete(flight);
  };
  const live = (flight: { key: string }) => flights.has(flight) && !host.shutdownSignal.aborted && !host.isTopicDeleted(flight.key);
  const edit = (key: string, id: number, chunk: FormattedChunk, keyboard?: InlineKeyboard) =>
    host.sendFormatted(chunk, (text, parse_mode) => host.editText(key, id, text,
      { parse_mode, reply_markup: keyboard ?? { inline_keyboard: [] } }), undefined, host.shutdownSignal);

  async function render(key: string, locale: Locale, result: ReviewResult, title: MessageKey, signal?: AbortSignal, progress?: number) {
    const flight = { key }, pending = actions.draft(key), keyboard = new InlineKeyboard();
    let chunks: FormattedChunk[];
    if (result.kind === "error") chunks = [{ plain: t(locale, errors[result.error] ?? "reviewFailed") }];
    else {
      const list = result.proposals ?? [], proposal = result.proposal ?? (list.length === 1 ? list[0] : undefined);
      const counts = { count: result.consumed ?? 0, proposals: list.length };
      const blocks: CardBlock[] = [];
      if (proposal) {
        const { target, title: heading, reason, diff, sources } = proposalParts(proposal, locale);
        blocks.push({ tag: "b", text: "📝 " + heading }, reason,
          { tag: "pre", text: diff }, sources);
        if (title === "reviewAutoDone") blocks.push(t(locale, title, counts));
        if (result.budgetReached) blocks.push(t(locale, "reviewBudget"));
        chunks = cardChunks(blocks);
        const token = pending.add({ kind: "decide", id: proposal.proposalId, target, last: chunks.at(-1)! });
        keyboard.text(t(locale, "reviewApproveButton"), "rv:a:" + token).text(t(locale, "reviewRejectButton"), "rv:r:" + token);
      } else {
        const header = result.noNew ? "reviewNoNew" : list.length ? title : title === "reviewTitle" ? "reviewEmpty" : "reviewDoneEmpty";
        blocks.push(t(locale, header, counts));
        if (result.budgetReached) blocks.push(t(locale, "reviewBudget"));
        const shown = list.slice(0, 20);
        shown.forEach((p, i) => {
          const { title, label } = proposalLabel(p, locale), prefix = (i + 1) + ". ";
          const reason = redactSecrets(p.rationale).replace(/\s+/g, " ").trim();
          blocks.push(prefix + title + "\n" + (reason.length > 100 ? reason.slice(0, 99).toWellFormed() + "…" : reason));
          keyboard.text(prefix + redactSecrets(label), "rv:s:" + pending.add({ kind: "show", id: p.proposalId })).row();
        });
        if (shown.length) keyboard.text(t(locale, "reviewBatchRejectButton", { count: shown.length }),
          "rv:x:" + pending.add({ kind: "rejectAll", ids: shown.map(p => p.proposalId) }));
        chunks = cardChunks(blocks);
      }
    }
    flights.add(flight);
    try {
      if (!live(flight) || signal?.aborted) return;
      const markup = pending.size ? keyboard : undefined;
      if (progress !== undefined) {
        if (chunks.length === 1) {
          try {
            await edit(key, progress, chunks[0]!, markup);
            if (live(flight)) pending.bind(progress);
            return;
          } catch (error) { host.deliveryError(error); }
        }
        await host.deleteMessage(key, progress);
        if (!live(flight)) return;
      }
      const messageId = await sendCard(host, key, chunks, markup, signal);
      if (live(flight) && !signal?.aborted) pending.bind(messageId);
    } finally { flights.delete(flight); }
  }

  const registerCommand = () => host.bot.command("review", host.safe(async ctx => {
    const parts = host.argument(ctx).split(/\s+/).filter(Boolean), [action = "list", id = ""] = parts;
    const key = host.key(ctx), locale = localeFor(key, ctx);
    if (action === "list" && parts.length <= 1) return render(key, locale, review.list(), "reviewTitle");
    if (action === "show" && parts.length === 2) return render(key, locale, review.show(id), "reviewTitle");
    if (action !== "run" || parts.length !== 1) return host.reply(ctx, host.ct(ctx, "reviewUsage"));
    if (job || host.pendingDeliveries() >= MAX_PENDING_DELIVERIES) return host.reply(ctx, host.ct(ctx, "reviewBusy"));
    const flight = { key }; flights.add(flight);
    let notice: Promise<number | void> | undefined;
    const current = job = review.run({ signal: host.shutdownSignal, onProgress: ({ events }) => {
      if (live(flight)) notice ??= host.reply(ctx, t(locale, events === 1 ? "reviewAnalyzingOne" : "reviewAnalyzing", { count: events })).catch(host.deliveryError);
    } });
    const finish = () => { flights.delete(flight); job = undefined; };
    if (!host.deliver(async () => {
      try {
        const result = await current, progress = await notice;
        if (live(flight)) await host.ordered(key, async () => {
          if (live(flight)) await render(key, locale, result, "reviewDone", undefined, progress ?? undefined);
        });
      } finally { finish(); }
    })) void current.then(finish, finish);
    await notice;
  }));

  async function decision(card: Extract<Action, { kind: "decide" }>, locale: Locale, approve: boolean, result: ReviewResult) {
    const { chatKey: key, messageId, last } = card, flight = { key };
    const status = result.kind === "error" ? t(locale, errors[result.error] ?? "reviewFailed")
      : t(locale, approve ? "reviewApproved" : "reviewRejected", { target: redactSecrets(card.target) });
    const pending = actions.draft(key), remaining = result.kind === "ok" ? review.list() : undefined;
    const list = remaining?.kind === "ok" ? remaining.proposals : undefined;
    const keyboard = list?.length ? new InlineKeyboard().text(t(locale, "reviewNext", { count: list.length }),
      "rv:s:" + pending.add({ kind: "show", id: list[0]!.proposalId })) : undefined;
    flights.add(flight);
    try {
      const plain = last.plain + "\n\n" + status;
      if (plain.length <= TELEGRAM_LIMIT) {
        try {
          const html = last.html && last.html + "\n\n" + escapeHtml(status);
          await edit(key, messageId, html && html.length <= TELEGRAM_LIMIT ? { plain, html } : { plain }, keyboard);
          if (live(flight)) pending.bind(messageId);
          return;
        } catch (error) { host.deliveryError(error); }
      }
      await clearCardButtons(host, key, messageId);
      if (!live(flight)) return;
      const sent = await host.send(key, status, keyboard);
      if (live(flight)) pending.bind(sent.message_id);
    } finally { flights.delete(flight); }
  }

  function handleCallback(ctx: Context, data: string, key: string, ack: (text: string) => Promise<unknown>) {
    const match = /^rv:([sarx]):([a-f0-9]{16})$/.exec(data);
    if (!match) return;
    return (async () => {
      const [, op, token] = match, kind = op === "s" ? "show" : op === "x" ? "rejectAll" : "decide";
      const args = [token!, key, ctx.callbackQuery?.message?.message_id] as const;
      const card = kind === "show" ? actions.getBound(...args, { match: a => a.kind === kind })
        : actions.consume(...args, { match: a => a.kind === kind });
      if (!card) { await ack(host.ct(ctx, "reviewExpired")); return; }
      const locale = localeFor(key, ctx);
      const notice = ack(host.ct(ctx, op === "s" ? "reviewOpened" : "approvalSubmitted")).catch(host.deliveryError);
      if (card.kind === "show") await render(key, locale, review.show(card.id), "reviewTitle");
      else if (card.kind === "decide") await decision(card, locale, op === "a", op === "a" ? review.approve(card.id) : review.reject(card.id));
      else {
        const result = review.rejectAll(card.ids);
        actions.deleteMessage(key, card.messageId);
        await clearCardButtons(host, key, card.messageId);
        if (result.kind === "error") await render(key, locale, result, "reviewTitle");
        else await host.reply(ctx, t(locale, "reviewBatchRejected", { count: result.rejected ?? 0 }));
      }
      await notice;
    })();
  }
  async function deliverAutoReview(result: ReviewResult, signal: AbortSignal) {
    const first = [...host.config.allowedIds][0], key = String(first);
    if (first === undefined || result.kind !== "ok" || !result.proposals?.length) return;
    await host.ordered(key, () => render(key, localeFor(key), result, "reviewAutoDone", signal), { signal });
  }
  return { registerCommand, handleCallback, deliverAutoReview, clearChat, prune: () => actions.prune(),
    dispose: () => { actions.clear(); flights.clear(); }, isBusy: () => !!job, activeJob: () => job };
}
