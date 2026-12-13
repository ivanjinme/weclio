import { InlineKeyboard, type Context } from "grammy";
import type { ReviewService, ReviewResult } from "../bridge/review/review.js";
import { formatProposalDetails, formatProposalSummary } from "../bridge/review/format.js";
import { t, resolveLocale, type Locale, type MessageKey } from "../i18n.js";
import { CardActionStore, clearCardButtons } from "./action-store.js";
import { MAX_PENDING_DELIVERIES, MENU_TTL, type TelegramUiHost } from "./ui-host.js";

interface Action { chatKey: string; messageId: number; expires: number; kind: "show" | "decide" | "rejectAll"; ids: string[] }
const errors: Record<string, MessageKey> = { busy: "reviewBusy", conflict: "reviewConflict", missing: "reviewMissing",
  locked: "reviewLocked", state_invalid: "reviewReadOnly", approval_uncertain: "reviewUncertain" };

export function createReviewUi(host: TelegramUiHost, review: ReviewService) {
  const actions = new CardActionStore<Action>(256, MENU_TTL);
  const flights = new Set<{ key: string }>();
  let job: Promise<ReviewResult> | undefined;
  const localeFor = (key: string, ctx?: Context) => resolveLocale(ctx?.from?.language_code, host.config.locale ?? "auto", host.manager.locale(key));
  const clearChat = (key: string) => {
    actions.deleteChat(key);
    for (const flight of flights) if (flight.key === key) flights.delete(flight);
  };

  async function render(key: string, locale: Locale, result: ReviewResult, title: MessageKey, signal?: AbortSignal) {
    const flight = { key };
    const live = () => !signal?.aborted && !host.shutdownSignal.aborted && !host.isTopicDeleted(key) && flights.has(flight);
    const pending = new Map<string, Pick<Action, "kind" | "ids">>();
    const keyboard = new InlineKeyboard();
    function token(kind: Action["kind"], ids: string[]) {
      const value = actions.reserveToken(new Set(pending.keys()));
      pending.set(value, { kind, ids }); return value;
    }
    let body: string;
    if (result.kind === "error") body = t(locale, errors[result.error] ?? "reviewFailed");
    else if (result.proposal) {
      const id = token("decide", [result.proposal.proposalId]);
      body = formatProposalDetails(result.proposal, locale);
      keyboard.text(t(locale, "reviewApproveButton"), "rv:a:" + id).text(t(locale, "reviewRejectButton"), "rv:r:" + id);
    } else if (result.proposals || result.noNew) {
      const list = result.proposals ?? [], shown = list.slice(0, 20);
      const header = result.noNew ? "reviewNoNew" : list.length ? title : title === "reviewTitle" ? "reviewEmpty" : "reviewDoneEmpty";
      body = t(locale, header, { count: result.consumed ?? 0, proposals: list.length });
      if (result.budgetReached) body += "\n" + t(locale, "reviewBudget");
      for (const p of shown) {
        body += "\n\n" + formatProposalSummary(p);
        keyboard.text(t(locale, "reviewDetailsButton") + " " + p.proposalId, "rv:s:" + token("show", [p.proposalId])).row();
      }
      if (shown.length) keyboard.text(t(locale, "reviewBatchRejectButton"), "rv:x:" + token("rejectAll", shown.map(p => p.proposalId)));
    } else body = t(locale, title, { count: result.rejected ?? 0 });
    flights.add(flight);
    try {
      if (!live()) return;
      const messageId = await host.sendPlainChunks(key, body, pending.size ? keyboard : undefined, signal);
      if (live()) for (const [id, action] of pending) actions.remember(id, { ...action, chatKey: key, messageId });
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
    const current = job = review.run({ signal: host.shutdownSignal });
    const notice = host.reply(ctx, host.ct(ctx, "reviewStarted"));
    const finish = () => { flights.delete(flight); job = undefined; };
    if (!host.deliver(async () => {
      try {
        const result = await current;
        await notice;
        if (flights.has(flight)) await host.ordered(key, async () => {
          if (flights.has(flight)) await render(key, locale, result, "reviewDone");
        });
      } finally { finish(); }
    })) void current.then(finish, finish);
    await notice;
  }));

  function handleCallback(ctx: Context, data: string, key: string, ack: (text: string) => Promise<unknown>) {
    const match = /^rv:([sarx]):([a-f0-9]{16})$/.exec(data);
    if (!match) return;
    return (async () => {
      const [, op, token] = match, kind = op === "s" ? "show" : op === "x" ? "rejectAll" : "decide";
      const args = [token!, key, ctx.callbackQuery?.message?.message_id] as const;
      const card = kind === "show" ? actions.getBound(...args, { match: a => a.kind === kind })
        : actions.consume(...args, { match: a => a.kind === kind });
      if (!card) { await ack(host.ct(ctx, "reviewExpired")); return; }
      const id = card.ids[0]!;
      const result = op === "s" ? review.show(id) : op === "x" ? review.rejectAll(card.ids)
        : op === "a" ? review.approve(id) : review.reject(id);
      await ack(host.ct(ctx, op === "s" ? "reviewOpened" : "approvalSubmitted"));
      if (kind === "decide") await clearCardButtons(host, key, card.messageId);
      await render(key, localeFor(key, ctx), result, op === "a" ? "reviewApproved" : op === "x" ? "reviewBatchRejected" : "reviewRejected");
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
