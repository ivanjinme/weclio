import { Fragment, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ChatWorkIcon } from "./ChatWorkIcon";
import "./ChatTurnStatus.css";

export type ChatTurnOutcome = "completed" | "failed" | "stopped";

function durationParts(ms: number, t: ReturnType<typeof useI18n>["t"]) {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  const parts: Array<readonly [number, string]> = [];
  if (seconds >= 3600) parts.push([Math.floor(seconds / 3600), t("chat.durationHours")]);
  if (seconds >= 60) parts.push([Math.floor(seconds / 60) % 60, t("chat.durationMinutes")]);
  parts.push([seconds % 60, t("chat.durationSeconds")]);
  return parts;
}

export function ChatTurnStatus({ outcome, elapsedMs, open, onToggle }: {
  outcome: ChatTurnOutcome;
  elapsedMs: number | undefined;
  open: boolean;
  onToggle?: () => void;
}) {
  const { t } = useI18n();
  const timed = outcome === "completed" && elapsedMs !== undefined;
  const label = outcome === "failed" ? t("chat.turnFailed") : outcome === "stopped" ? t("chat.turnStopped")
    : timed ? t("chat.turnCompletedPrefix") : t("chat.turnCompleted");
  return (
    <button type="button" className="chat-turn-status" data-chat-settled={outcome} disabled={!onToggle}
      aria-expanded={onToggle ? open : undefined} onClick={onToggle ? (event) => {
        event.currentTarget.focus();
        onToggle();
      } : undefined}>
      <span className="chat-turn-status-label">{label}{timed && durationParts(elapsedMs, t).map(([value, unit]) =>
        <Fragment key={unit}><span className="chat-turn-duration-number">{value}</span>{unit}</Fragment>
      )}</span>
      {onToggle && <ChatWorkIcon glyph="down" />}
    </button>
  );
}

export function ChatRunningTail({ startedAt, divided, holding = false }: {
  startedAt?: number; divided: boolean; holding?: boolean;
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined || holding) return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [startedAt, holding]);
  const duration = startedAt === undefined ? undefined : durationParts(now - startedAt, t).map(([value, unit]) => `${value}${unit}`).join("");
  const label = duration === undefined ? t("chat.turnRunning") : t("chat.turnRunningFor", { duration });
  return (
    <div className="chat-running-tail" data-chat-running data-divided={divided || undefined}
      data-holding={holding || undefined} aria-hidden={holding || undefined}>
      {!holding && <span className="sr-only" role="status">{t("chat.turnRunning")}</span>}
      <ChatWorkIcon glyph="sparkle" className="chat-running-sparkle" />
      <span className="chat-running-label">{label}</span>
    </div>
  );
}

export function ChatTurnProblem({ message, terminal = false }: { message: string; terminal?: boolean }) {
  const { t } = useI18n();
  return terminal ? (
    <div className="chat-turn-error" role="alert">
      <span className="chat-turn-error-dot" aria-hidden="true" />
      <div><strong>{t("chat.turnError")}</strong>{message}</div>
    </div>
  ) : (
    <details className="chat-turn-attempt">
      <summary><span className="chat-attempt-icon"><ChatWorkIcon glyph="retry" /></span>
        <span className="chat-attempt-chevron"><ChatWorkIcon glyph="down" /></span>{t("chat.modelAttemptFailed")}</summary>
      <div>{message}</div>
    </details>
  );
}
