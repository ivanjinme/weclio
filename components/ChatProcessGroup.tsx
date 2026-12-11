"use client";

import { useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ChatProcessCategory, ChatProcessStep } from "@/lib/chat-process";
import { ChatWorkIcon } from "./ChatWorkIcon";
import { ChatTextShimmer } from "./ChatTextShimmer";
import "./ChatProcessGroup.css";

const PROCESS_TITLE_MINIMUM_MS = 150;
type Translate = ReturnType<typeof useI18n>["t"];
type Activity = ChatProcessCategory;
type LiveProcess = { category: ChatProcessCategory; detail?: string };

const ICONS: Record<Activity, ComponentProps<typeof ChatWorkIcon>["glyph"]> = {
  analysis: "thought", read: "file", readImage: "image", search: "search",
  write: "write", edit: "edit", commands: "terminal", code: "code", webSearch: "web",
  webFetch: "link", subagents: "agents", plan: "list", questions: "question", tools: "tool",
};

function rankedCategories(steps: readonly ChatProcessStep[]): ChatProcessCategory[] {
  const counts = new Map<ChatProcessCategory, number>();
  // 标题只统计实际调用；分析行保留在展开内容里，不参与分类排名。
  for (const { category } of steps) {
    if (category === "analysis") continue;
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([category]) => category);
}

function completedTitle(categories: readonly ChatProcessCategory[], t: Translate): string {
  const [first, second, third] = categories.slice(0, 3).map((category) => t(`chat.process.done.${category}`));
  if (first === undefined) return t("chat.process.done.analysis");
  if (second === undefined) return first;
  const continuation = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);
  if (third === undefined) {
    const prefix = t("chat.process.sharedPrefix");
    const shared = prefix !== "" && first.startsWith(prefix) && second.startsWith(prefix);
    return t("chat.process.joinTwo", { first, second: continuation(shared ? second.slice(prefix.length) : second) });
  }
  const title = [first, continuation(second), continuation(third)].join(t("chat.process.comma"));
  return categories.length > 3 ? t("chat.process.more", { title }) : title;
}

function useRollingTitle(category: ChatProcessCategory | undefined, label: string) {
  const [displayed, setDisplayed] = useState({ category, label });
  const displayedSince = useRef<number | undefined>(undefined);
  // 切换运行阶段时立即更换标题，仅同一运行阶段中的变化参与节流。
  if ((category === undefined) !== (displayed.category === undefined)) {
    setDisplayed({ category, label });
  }
  useLayoutEffect(() => {
    if (category === undefined) {
      displayedSince.current = undefined;
      return;
    }
    const now = Date.now();
    if (displayed.category === category && displayed.label === label) {
      displayedSince.current ??= now;
      return;
    }
    const wait = displayedSince.current === undefined ? 0 : Math.max(0, PROCESS_TITLE_MINIMUM_MS - (now - displayedSince.current));
    const timer = setTimeout(() => {
      displayedSince.current = Date.now();
      setDisplayed({ category, label });
    }, wait);
    return () => clearTimeout(timer);
  }, [category, label, displayed]);
  return category !== undefined && displayed.category !== undefined ? displayed : { category, label };
}

function ProcessHeading({ label, expanded, controls, onClick, activity, live }: {
  label: string;
  expanded: boolean;
  controls: string;
  onClick: () => void;
  activity: Activity;
  live?: boolean;
}) {
  return (
    <button type="button" className="chat-process-title" aria-expanded={expanded} aria-controls={controls}
      data-process-activity={activity} data-live={live || undefined} onClick={(event) => {
        event.currentTarget.focus();
        onClick();
      }}>
      <span className="chat-process-leading" aria-hidden="true">
        <span className="chat-process-icon"><ChatWorkIcon glyph={ICONS[activity]} /></span>
        <span className="chat-process-chevron">
          <ChatWorkIcon glyph={expanded ? "up" : "down"} />
        </span>
      </span>
      <ChatTextShimmer text={label} active={live === true} title={label} />
    </button>
  );
}

function syncScrollEdges(body: HTMLDivElement) {
  const atBottom = body.scrollHeight - body.clientHeight - body.scrollTop < 1;
  body.toggleAttribute("data-scroll-up", body.scrollTop > 1);
  body.toggleAttribute("data-scroll-down", !atBottom);
  return atBottom;
}

export function ChatProcessGroup({ steps, live, id, expanded: controlled, onExpandedChange }: {
  steps: readonly ChatProcessStep[];
  live?: LiveProcess;
  id?: string;
  /** 受控展开状态让同一组从运行尾移到答复前时不会收起。 */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const { t } = useI18n();
  const autoId = useId();
  const bodyId = `${id ?? autoId}-body`;
  const [localExpanded, setLocalExpanded] = useState(false);
  const expanded = controlled ?? localExpanded;
  const setExpanded = (next: boolean) => {
    if (controlled === undefined) setLocalExpanded(next);
    onExpandedChange?.(next);
  };
  const bodyRef = useRef<HTMLDivElement>(null);
  const followBottom = useRef(false);
  const opening = useRef(false);
  const categories = useMemo(() => rankedCategories(steps), [steps]);
  const closedTitle = completedTitle(categories, t);
  const liveCategory = live?.category;
  const isLive = liveCategory !== undefined;
  let liveTitle = "";
  if (live) {
    const work = live.category === "analysis" ? categories.filter((category) => category !== "analysis") : [];
    liveTitle = work.length ? t("chat.process.nextStep", { title: completedTitle(work, t) }) : t(`chat.process.live.${live.category}`);
    if (live.detail) liveTitle = t("chat.process.detail", { label: liveTitle, detail: live.detail });
  }
  const visible = useRollingTitle(liveCategory, liveTitle);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!expanded || !body) return;
    if (opening.current) {
      followBottom.current = isLive;
      body.scrollTop = 0;
      opening.current = false;
    }
    if (isLive && followBottom.current) body.scrollTop = body.scrollHeight;
    syncScrollEdges(body);
  }, [expanded, isLive, steps]);

  return (
    <div className="chat-process-group" data-chat-process data-live={isLive || undefined} id={id}>
      <ProcessHeading label={isLive ? visible.label : closedTitle} activity={(isLive ? visible.category : categories[0]) ?? "analysis"}
        live={isLive} expanded={expanded} controls={bodyId} onClick={() => {
          opening.current = !expanded;
          setExpanded(!expanded);
        }} />
      <div className="chat-process-body" data-chat-process-body id={bodyId} hidden={!expanded} ref={bodyRef}
        onScroll={(event) => { followBottom.current = syncScrollEdges(event.currentTarget); }}>
        {expanded && <ul className="chat-process-steps" role="list">
          {steps.map(({ id: stepId, category, detail, status }) => {
            const label = t(`chat.process.${status === "running" ? "live" : "done"}.${category}`);
            return <li key={stepId} className="chat-process-row" data-chat-process-row
              data-process-activity={category} data-process-status={status}>
              <span className="chat-process-leading"><ChatWorkIcon glyph={ICONS[category]} /></span>
              <span className="chat-process-label" title={detail}>{detail ? t("chat.process.detail", { label, detail }) : label}</span>
              {status && <span className="chat-process-status">{t(`chat.process.status.${status}`)}</span>}
            </li>;
          })}
        </ul>}
      </div>
    </div>
  );
}
