import { useState } from "react";
import type { CodemodeToolDetails } from "@earendil-works/pi-coding-agent";
import { useI18n } from "@/hooks/useI18n";

type Call = CodemodeToolDetails["calls"][number];

const STATUS = {
  running: { icon: "…", color: "#d97706" },
  ok: { icon: "✓", color: "#16a34a" },
  error: { icon: "✗", color: "#f87171" },
  cancelled: { icon: "⊘", color: "var(--text-dim)" },
} satisfies Record<Call["status"], { icon: string; color: string }>;

export function CodemodeCallList({ calls }: { calls: readonly Call[] }) {
  const { t } = useI18n();
  const [showEarlier, setShowEarlier] = useState(false);
  const earlierCount = Math.max(0, calls.length - 20);
  const shown = earlierCount > 0 && !showEarlier ? calls.slice(earlierCount) : calls;

  return (
    <div style={{ padding: "6px 10px", borderTop: "1px solid var(--border)", background: "var(--bg-subtle)" }}>
      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>{t("codemode.calls")}</div>
      {earlierCount > 0 && (
        <button type="button" aria-expanded={showEarlier} onClick={() => setShowEarlier((value) => !value)}
          style={{ padding: 0, background: "none", border: 0, color: "var(--accent)", font: "inherit", cursor: "pointer" }}>
          {t(showEarlier ? "codemode.hideEarlierCalls" : "codemode.showEarlierCalls", { count: earlierCount })}
        </button>
      )}
      <ul role="list" style={{ padding: 0, margin: 0, listStyle: "none", fontFamily: "var(--font-mono)", lineHeight: 1.5 }}>
        {shown.map((call, index) => {
          const { icon, color } = STATUS[call.status];
          const status = t(`codemode.status.${call.status}`);
          const ms = call.durationMs;
          return (
            <li key={calls.length - shown.length + index}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 }}>
                <span role="img" aria-label={status} title={status} style={{ width: 12, flexShrink: 0, textAlign: "center", color }}>{icon}</span>
                <span title={call.name} style={{ color: "var(--text-muted)", fontWeight: 600, maxWidth: "45%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{call.name}</span>
                <span title={call.args} style={{ minWidth: 0, flex: 1, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{call.args}</span>
                {ms !== undefined && (
                  <span style={{ color: "var(--text-muted)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>
                    {ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`}
                  </span>
                )}
              </div>
              {call.error && <div style={{ paddingLeft: 18, color: "#f87171", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{call.error}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
