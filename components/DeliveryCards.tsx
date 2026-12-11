"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiFetch } from "@/lib/api-fetch";
import type { DeliveredFile, SessionDelivery } from "@/lib/deliverables";
import { encodeFilePathForApi, getFileName } from "@/lib/file-paths";
import { getFileIcon } from "./FileIcons";
import "./TurnTailCards.css";

const COLLAPSED_FILES = 4;

type OpenFile = (path: string, sessionId?: string) => void;

function DeliveryCard({ file, sessionId, onOpenFile }: {
  file: DeliveredFile;
  sessionId: string;
  onOpenFile: OpenFile;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "opening" | "unavailable">("idle");
  const pending = useRef<AbortController | null>(null);
  const name = getFileName(file.path);
  const detailId = useId();
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot + 1).toUpperCase();
  const detail = state === "opening" ? t("chat.deliveryOpening")
    : state === "unavailable" ? t("chat.deliveryUnavailable")
      : file.description?.trim() || extension || t("chat.deliveryFile");

  useEffect(() => () => { pending.current?.abort(); }, []);

  async function open() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState("opening");
    try {
      const params = new URLSearchParams({ type: "meta", sessionId });
      const res = await apiFetch(`/files/${encodeFilePathForApi(file.path)}?${params}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setState("unavailable");
        return;
      }
      onOpenFile(file.path, sessionId);
      setState("idle");
    } catch {
      // 卡片保留已交付记录；文件可能移动，也可能只是暂时无法连接 Service。
      if (!controller.signal.aborted) setState("unavailable");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return (
    <li className="turn-tail-delivery">
      <button
        type="button"
        title={file.path}
        disabled={state === "opening"}
        onClick={open}
        aria-label={t("chat.openDelivery", { name })}
        aria-describedby={detailId}
        className="turn-tail-card-row"
        data-previewable={state === "idle" || undefined}
      >
        <span className="turn-tail-tile" aria-hidden="true">{getFileIcon(name, 20)}</span>
        <span className="turn-tail-details">
          <span className="turn-tail-title" dir="auto">{name}</span>
          <span className="turn-tail-secondary">
            <span id={detailId} aria-live="polite" className="turn-tail-detail" data-unavailable={state === "unavailable" || undefined}>{detail}</span>
            <span className="turn-tail-preview-hint" aria-hidden="true">{t("chat.previewInSidebar")}</span>
          </span>
        </span>
      </button>
    </li>
  );
}

export function DeliveryCards({ delivery, sessionId, onOpenFile }: {
  delivery: SessionDelivery;
  sessionId: string;
  onOpenFile: OpenFile;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const count = delivery.files.length;
  const status = delivery.status === "stopped" ? "chat.deliveryBeforeStop"
    : delivery.status === "failed" ? "chat.deliveryBeforeFailure" : null;
  if (count === 0) return null;
  const files = expanded ? delivery.files : delivery.files.slice(0, COLLAPSED_FILES);

  return (
    <section aria-labelledby={status ? headingId : undefined} aria-label={status ? undefined : t("chat.deliveries")} className="turn-tail-deliveries">
      {status && <h3 id={headingId} className="turn-tail-delivery-status">{t(status)}</h3>}
      <ul id={listId} className="turn-tail-delivery-grid" data-single={count === 1 || undefined} role="list">
        {files.map((file) => <DeliveryCard key={file.path} file={file} sessionId={sessionId} onOpenFile={onOpenFile} />)}
      </ul>
      {count > COLLAPSED_FILES && (
        <button type="button" className="turn-tail-fold turn-tail-delivery-fold" aria-expanded={expanded} aria-controls={listId}
          aria-label={t(expanded ? "chat.collapseDeliveries" : "chat.expandDeliveries", { count })}
          onClick={() => setExpanded((value) => !value)}>
          {t(expanded ? "chat.collapseTailFiles" : "chat.allTailFiles", { count })}
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" data-expanded={expanded || undefined}>
            <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
    </section>
  );
}
