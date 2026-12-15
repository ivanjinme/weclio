import { knowledgeCapture, type KnowledgeCaptureInput } from "../bridge/knowledge/capture.js";
import { loadLongTermMemory, MAX_MEMORY_BYTES } from "../bridge/memory/memory.js";
import { parseOutboundRequest } from "../bridge/agent-output.js";
import { historyCards } from "./history-ui.js";
import { redactSecrets } from "../logger.js";
import { renderTables, splitText } from "./formatter.js";
import type { BotServices, TelegramUiHost } from "./ui-host.js";

// Local reads, capture and file delivery never acquire a session or flush pending input.
export function registerWorkspaceCommands(host: TelegramUiHost, services: Pick<BotServices, "loadLongTermMemory" | "knowledgeCapture">) {
  const { bot, manager, key, ct, argument, safe, reply, sendText, sendFormatted, sendFiles } = host;

  bot.command("memory", safe(async ctx => {
    // Read-only: do not flush pending input, acquire ACP sessions or invalidate recovery.
    const result = await (services.loadLongTermMemory ?? loadLongTermMemory)(manager.memoryOptions());
    if (result.kind !== "ok") { await reply(ctx, ct(ctx, result.kind === "missing" ? "memoryMissing" : "memorySkipped")); return; }
    await reply(ctx, ct(ctx, "memoryHeader", { used: (result.bytes / 1024).toFixed(1),
      limit: (MAX_MEMORY_BYTES / 1024).toFixed(1), percent: result.percent.toFixed(1) }) +
      (result.truncated ? "\n" + ct(ctx, "memoryTruncated") : ""));
    for (const chunk of splitText(renderTables(redactSecrets(result.text || ct(ctx, "memoryEmpty")))))
      await sendFormatted(chunk, (body, mode) => sendText(key(ctx), body, { parse_mode: mode }));
  }));

  bot.command("history", safe(async ctx => {
    for (const chunk of historyCards(manager.memoryOptions(), argument(ctx), (code, params) => ct(ctx, code, params)))
      await sendFormatted(chunk, (body, mode) => sendText(key(ctx), body, mode ? { parse_mode: mode } : undefined));
  }));

  bot.command("note", safe(async ctx => {
    const options = manager.memoryOptions();
    if (!options.knowledgeRoot) { await reply(ctx, ct(ctx, "noteNoKnowledge")); return; }
    const raw = argument(ctx);
    const appendMatch = /^(?:--append|-a)(?=\s|$)/.exec(raw);
    const mode: KnowledgeCaptureInput["mode"] = appendMatch ? "append" : "note";
    const body = (appendMatch ? raw.slice(appendMatch[0].length) : raw).trim();
    const quoteText = (ctx.message?.quote?.text ?? "").trim();
    const replyMsg = ctx.message?.reply_to_message;
    const replyText = quoteText || (replyMsg?.text ?? replyMsg?.caption ?? "").trim();

    let title: string | undefined;
    let content = "";
    const firstNewline = body.indexOf("\n");
    const firstLine = firstNewline >= 0 ? body.slice(0, firstNewline) : body;
    const restLines = firstNewline >= 0 ? body.slice(firstNewline + 1) : "";
    const sepIndex = firstLine.indexOf(" | ");
    if (sepIndex > 0 && sepIndex + 3 < firstLine.length) {
      title = firstLine.slice(0, sepIndex).trim() || undefined;
      const afterSep = firstLine.slice(sepIndex + 3).trim();
      content = [afterSep, restLines.trim(), replyText].filter(Boolean).join("\n\n");
    } else if (replyText) {
      if (!body) content = replyText;
      else if (firstNewline < 0 && body.length <= 80) { title = body; content = replyText; }
      else content = `${body}\n\n${replyText}`;
    } else {
      content = body;
    }

    if (!content.trim()) { await reply(ctx, ct(ctx, "noteUsage")); return; }
    const result = await (services.knowledgeCapture ?? knowledgeCapture)(options, {
      content,
      ...(title ? { title } : {}),
      mode,
    });
    if (result.kind !== "ok") {
      const keyName = result.error === "uncertain" ? "noteUncertain"
        : result.error === "sensitive_content" ? "noteSensitive"
        : (result.error === "invalid_input" || result.error === "budget") ? "noteInvalid" : "noteFailed";
      await reply(ctx, ct(ctx, keyName));
      return;
    }
    await reply(ctx, ct(ctx, result.mode === "append" && !result.created ? "noteAppended" : "noteSaved", { path: result.path }));
  }));

  bot.command("send", safe(async ctx => {
    const body = argument(ctx);
    if (!body) { await reply(ctx, ct(ctx, "sendUsage")); return; }
    await sendFiles(key(ctx), [parseOutboundRequest(body)], 0);
  }));
}
