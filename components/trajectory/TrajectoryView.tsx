"use client";

import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { TrajectoryRow, TrajectoryToolSchema, TrajectoryTurn } from "@/lib/trajectory";
import { VISIBLE_PAGE_SIZE } from "@/lib/chat-lazy-load";
import { TrajectoryDetails } from "./TrajectoryDetails";
import { TrajectoryTimeline } from "./TrajectoryTimeline";
import { trajectoryLabels } from "./labels";
import { anchorRange, buildOverview, describeDuration, durationOf, flattenTurns, keepMatches, matchSearch, overlaps, preview, resolveRange, ROW_HEIGHT, windowRows, type Range, type RangeAnchor, type RecordEntry } from "./layout";
import css from "./TrajectoryView.module.css";

interface Props {
  turns: TrajectoryTurn[];
  sessionId?: string;
  findToolSchema?: (source: TrajectoryRow["schemaSource"]) => TrajectoryToolSchema | undefined;
}

const COLUMNS = 6;
const TAIL_GAP = 28;
const empty = new Set<string>();
const paths = {
  user: "M8 7.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5ZM3.25 13c.2-2.1 2-3.5 4.75-3.5s4.55 1.4 4.75 3.5",
  assistant: "M8 2.5c.55 3.1 2.4 4.95 5.5 5.5-3.1.55-4.95 2.4-5.5 5.5-.55-3.1-2.4-4.95-5.5-5.5C5.6 7.45 7.45 5.6 8 2.5Z",
  tool: "M9.6 3.15a3.3 3.3 0 0 0-4.2 4.2l-2.5 2.5a1.8 1.8 0 1 0 2.55 2.55l2.5-2.5a3.3 3.3 0 0 0 4.2-4.2l-2 2-2.55-2.55 2-2Z",
  other: "M8 7.25V11M8 5v.1M13.25 8a5.25 5.25 0 1 1-10.5 0 5.25 5.25 0 0 1 10.5 0Z",
  duration: "M13.25 8a5.25 5.25 0 1 1-10.5 0 5.25 5.25 0 0 1 10.5 0ZM8 4.75V8l2.25 1.5",
  search: "M10.8 10.8 14 14M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z",
};

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" className={css.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function scrollRowIntoView(pane: HTMLDivElement, rowIndex: number, rowsOffset: number): void {
  const rowTop = rowsOffset + rowIndex * ROW_HEIGHT;
  const rowBottom = rowTop + ROW_HEIGHT;
  if (rowTop < pane.scrollTop + ROW_HEIGHT) {
    pane.scrollTop = rowTop - ROW_HEIGHT;
  } else if (rowBottom > pane.scrollTop + pane.clientHeight) {
    pane.scrollTop = rowBottom - pane.clientHeight;
  }
}

export function TrajectoryView({ turns, sessionId, findToolSchema }: Props) {
  const { locale } = useI18n();
  const labels = trajectoryLabels[locale];
  const [durationMode, setDurationMode] = useState(false);
  const [query, setQuery] = useState("");
  const [firstTurn, setFirstTurn] = useState(() => Math.max(0, turns.length - VISIBLE_PAGE_SIZE));
  const [locatedWindow, setLocatedWindow] = useState<{ start: number; end: number } | null>(null);
  const [selection, setSelection] = useState<RangeAnchor | null>(null);
  const [folds, setFolds] = useState<ReadonlySet<string>>(empty);
  const [filteredFolds, setFilteredFolds] = useState<ReadonlySet<string>>(empty);
  const [selected, setSelected] = useState<string | null>(null);
  const [activeRow, setActiveRow] = useState<string | null>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 420 });
  const pane = useRef<HTMLDivElement>(null);
  const rowNodes = useRef(new Map<string, HTMLTableRowElement>());
  const followTail = useRef(true);
  const focusNext = useRef<string | null>(null);
  const scrollNext = useRef<string | null>(null);
  const lastScroll = useRef(0);
  const oldLayout = useRef<{ shown: RecordEntry[]; before: number } | null>(null);

  // 账本搜索整个当前分支；时间轴仍使用浏览窗口，除非显式定位到窗口外。
  const browseStart = Math.min(firstTurn, Math.max(0, turns.length - 1));
  const startIndex = locatedWindow?.start ?? browseStart;
  const endIndex = locatedWindow?.end ?? turns.length;
  const hasOlder = startIndex > 0;
  const searching = Boolean(query.trim());
  const entries = useMemo(() => flattenTurns(turns.slice(startIndex, endIndex), startIndex), [turns, startIndex, endIndex]);
  const searchEntries = useMemo(() => searching ? flattenTurns(turns) : null, [turns, searching]);
  const ledgerEntries = searchEntries ?? entries;
  const overview = useMemo(() => buildOverview(entries, durationMode), [entries, durationMode]);
  const timed = durationMode && overview.hasTiming;
  const range = resolveRange(selection, overview);
  const search = useMemo(() => matchSearch(ledgerEntries, query, labels), [ledgerEntries, query, labels]);
  const ledgerHasOlder = hasOlder && !searching;
  const rangeStart = range?.start;
  const rangeEnd = range?.end;
  const rangeMatchIds = useMemo(() => {
    if (rangeStart === undefined || rangeEnd === undefined) return null;
    const bounds = { start: rangeStart, end: rangeEnd };
    return new Set(overview.spans.filter((span) => overlaps(span, bounds)).map(({ entry }) => entry.row.id));
  }, [overview, rangeStart, rangeEnd]);
  const filtered = Boolean(search || rangeMatchIds);
  const collapsed = filtered ? filteredFolds : folds;
  const setCollapsed = filtered ? setFilteredFolds : setFolds;
  const matched = useMemo(() => keepMatches(ledgerEntries, search, rangeMatchIds), [ledgerEntries, search, rangeMatchIds]);
  const groups = useMemo(() => ({
    turns: [...new Set(matched.map(({ turnKey }) => turnKey))],
    calls: matched.filter(({ row }) => row.kind === "assistant" && row.children?.length).map(({ foldKey }) => foldKey),
    subCalls: matched.filter(({ row }) => row.kind === "tool" && row.children?.length).map(({ foldKey }) => foldKey),
  }), [matched]);
  const shown = useMemo(() => {
    const seenTurns = new Set<string>();
    return matched.filter((entry) => {
      if (seenTurns.has(entry.turnKey) && collapsed.has(entry.turnKey)) return false;
      seenTurns.add(entry.turnKey);
      return !entry.parents.slice(1).some((id) => collapsed.has(id));
    });
  }, [matched, collapsed]);
  const byId = useMemo(() => new Map(shown.map((entry, index) => [entry.row.id, index])), [shown]);
  const before = ROW_HEIGHT + (ledgerHasOlder ? ROW_HEIGHT : 0);
  const rowWindow = windowRows(shown.length, scroll.top, scroll.height, before);
  const selectedIndex = selected === null ? undefined : byId.get(selected);
  const detail = selectedIndex === undefined ? null : shown[selectedIndex];
  const schemaAssistantIndex = detail?.row.schemaSource?.assistantIndex;
  const schemaToolName = detail?.row.schemaSource?.toolName;
  const toolSchema = useMemo(() => schemaAssistantIndex === undefined || schemaToolName === undefined ? undefined
    : findToolSchema?.({ assistantIndex: schemaAssistantIndex, toolName: schemaToolName }),
  [findToolSchema, schemaAssistantIndex, schemaToolName]);
  const activeIndex = activeRow === null ? undefined : byId.get(activeRow);
  const activeInWindow = activeIndex !== undefined && activeIndex >= rowWindow.start && activeIndex < rowWindow.end;
  const fallbackActiveIndex = Math.min(shown.length - 1, Math.max(0, Math.floor((scroll.top + ROW_HEIGHT - before) / ROW_HEIGHT)));
  const activeId = activeInWindow ? activeRow : shown[fallbackActiveIndex]?.row.id;
  const viewportHeight = scroll.height;

  function reportScroll(el: HTMLDivElement) {
    lastScroll.current = el.scrollTop;
    setScroll((previous) => previous.top === el.scrollTop && previous.height === el.clientHeight
      ? previous : { top: el.scrollTop, height: el.clientHeight });
  }

  useLayoutEffect(() => {
    const el = pane.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (followTail.current) el.scrollTop = el.scrollHeight;
      reportScroll(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = pane.current;
    if (!el) return;
    const previous = oldLayout.current;
    const target = scrollNext.current;
    oldLayout.current = { shown, before };
    if (target !== null) {
      const index = byId.get(target);
      if (index !== undefined) scrollRowIntoView(el, index, before);
      scrollNext.current = null;
    } else if (followTail.current && !filtered) {
      el.scrollTop = el.scrollHeight;
    } else if (previous && (previous.shown !== shown || previous.before !== before)) {
      // 用记录 ID 而非高度差来补偿前翻；折叠、详情和窗口裁剪不改变这个锚点。
      const at = lastScroll.current + ROW_HEIGHT - previous.before;
      const index = Math.max(0, Math.floor(at / ROW_HEIGHT));
      const anchor = previous.shown[index]?.row.id;
      const nextIndex = anchor === undefined ? undefined : byId.get(anchor);
      if (nextIndex !== undefined) {
        if (nextIndex !== index || previous.before !== before) el.scrollTop = before + nextIndex * ROW_HEIGHT + at - index * ROW_HEIGHT - ROW_HEIGHT;
      } else if (filtered) {
        el.scrollTop = 0;
      }
    }
    reportScroll(el);
  }, [before, byId, filtered, shown, activeRow]);

  useLayoutEffect(() => {
    if (!focusNext.current) return;
    const row = rowNodes.current.get(focusNext.current);
    if (row) {
      row.focus({ preventScroll: true });
      focusNext.current = null;
    }
  });

  function loadEarlier() {
    if (!hasOlder) return;
    followTail.current = false;
    const start = Math.max(0, startIndex - VISIBLE_PAGE_SIZE);
    if (locatedWindow) setLocatedWindow({ ...locatedWindow, start });
    else setFirstTurn(start);
  }

  function setRange(next: Range | null) {
    followTail.current = false;
    setSelection(next && anchorRange(next, overview));
    setFilteredFolds(empty);
    setSelected(null);
  }

  function setSearch(next: string) {
    followTail.current = false;
    setQuery(next);
    if (next.trim()) {
      setSelected(null);
    } else {
      scrollNext.current = selected;
      if (detail && !rangeMatchIds) {
        setFolds((current) => new Set([...current].filter((key) => !detail.parents.includes(key))));
      }
    }
    setFilteredFolds(empty);
  }

  function toggle(keys: readonly string[]) {
    followTail.current = false;
    const open = keys.every((key) => collapsed.has(key));
    setCollapsed((current) => {
      const next = new Set(current);
      for (const key of keys) if (open) next.delete(key); else next.add(key);
      return next;
    });
  }

  function focusRow(id: string) {
    followTail.current = false;
    const index = id === activeRow ? byId.get(id) : undefined;
    if (index !== undefined) {
      const el = pane.current;
      const node = rowNodes.current.get(id);
      if (el && node) {
        scrollRowIntoView(el, index, before);
        reportScroll(el);
        node.focus({ preventScroll: true });
        return;
      }
    }
    setActiveRow(id);
    focusNext.current = id;
    scrollNext.current = id;
  }

  function locate(id: string) {
    const entry = overview.byId.get(id)?.entry;
    if (!entry || (search && !search.has(id)) || (rangeMatchIds && !rangeMatchIds.has(id))) return;
    setCollapsed((current) => new Set([...current].filter((key) => !entry.parents.includes(key))));
    setSelected(id);
    focusRow(id);
  }

  function showDetails(entry: RecordEntry) {
    followTail.current = false;
    const id = entry.row.id;
    if (!overview.byId.has(id)) {
      const turnIndex = entry.turn - 1;
      if (turnIndex >= browseStart) {
        setLocatedWindow(null);
      } else {
        const start = Math.max(0, turnIndex - Math.floor(VISIBLE_PAGE_SIZE / 2));
        setLocatedWindow({ start, end: start + VISIBLE_PAGE_SIZE });
      }
    }
    setSelected((current) => current === id ? null : id);
  }

  function rowKey(event: KeyboardEvent<HTMLTableRowElement>, entry: RecordEntry, position: number, firstInTurn: boolean) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      showDetails(entry);
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const key = entry.row.children?.length ? entry.foldKey : firstInTurn ? entry.turnKey : null;
      if (key && collapsed.has(key) === (event.key === "ArrowRight")) {
        event.preventDefault();
        toggle([key]);
      }
      return;
    }
    const page = Math.max(1, Math.floor(viewportHeight / ROW_HEIGHT) - 1);
    const positionByKey: Record<string, number> = { ArrowDown: position + 1, ArrowUp: position - 1, PageDown: position + page, PageUp: position - page, Home: 0, End: shown.length - 1 };
    const next = positionByKey[event.key];
    if (next === undefined) return;
    event.preventDefault();
    focusRow(shown[Math.max(0, Math.min(next, shown.length - 1))].row.id);
  }

  return (
    <div className={css.root} lang={locale} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      if (selection) {
        event.preventDefault();
        event.stopPropagation();
        setRange(null);
      } else if (detail && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        event.stopPropagation();
        setSelected(null);
        focusRow(detail.row.id);
      }
    }}>
      <div className={css.toolbar} role="toolbar" aria-label={labels.toolbar}>
        <div className={css.actions}>
          <button type="button" className={css.action} aria-label={labels.timed} title={overview.hasTiming ? (timed ? labels.equal : labels.timed) : labels.unknown}
            disabled={!overview.hasTiming} aria-pressed={timed} onClick={() => { setDurationMode(!durationMode); setRange(null); }}>
            <Icon name="duration" />{labels.duration}
          </button>
          {(["turns", "calls", "subCalls"] as const).map((group) => {
            const keys = groups[group];
            if (group === "subCalls" && keys.length === 0) return null;
            const all = keys.length > 0 && keys.every((key) => collapsed.has(key));
            const label = `${all ? labels.expand : labels.collapse} ${labels[group]}`;
            return <button key={group} type="button" className={css.action} title={label} aria-label={label} aria-pressed={all}
              disabled={!keys.length} onClick={() => toggle(keys)}><span className={css.foldIcon} aria-hidden="true">{all ? "⊞" : "⊟"}</span>{labels[group]}</button>;
          })}
          {locatedWindow && <button type="button" className={css.action} onClick={() => {
            setLocatedWindow(null);
            setRange(null);
            followTail.current = !searching;
          }}>{labels.backToRecent}</button>}
        </div>
        <label className={css.search}>
          <Icon name="search" />
          <input type="search" aria-label={labels.search} placeholder={labels.searchHint} value={query} onChange={(event) => setSearch(event.currentTarget.value)} />
        </label>
      </div>
      <TrajectoryTimeline key={String(timed)} overview={overview} timed={timed} selected={detail?.row.id ?? null} range={range} search={search}
        labels={labels} locale={locale} hasOlder={hasOlder} onLoadOlder={loadEarlier} onSelect={setRange} onLocate={locate} />
      <div className={css.ledger}>
        <div className={css.pane} ref={pane} onScroll={(event) => {
          const el = event.currentTarget;
          if (el.scrollTop === lastScroll.current) return;
          const upward = el.scrollTop < lastScroll.current;
          followTail.current = !filtered && !locatedWindow && el.scrollHeight - el.clientHeight - el.scrollTop <= TAIL_GAP;
          reportScroll(el);
          if (ledgerHasOlder && upward && el.scrollTop < ROW_HEIGHT) loadEarlier();
        }}>
          <table className={css.table} aria-label={labels.overview} aria-rowcount={shown.length + before / ROW_HEIGHT}>
            <colgroup><col className={css.eventCol} /><col className={css.stepCol} /><col /><col /><col /><col className={css.timeCol} /></colgroup>
            <thead><tr>
              {[labels.event, labels.step, labels.input, labels.output, labels.thinking, labels.time].map((title) => <th key={title} scope="col">{title}</th>)}
            </tr></thead>
            <tbody>
              {ledgerHasOlder && <tr className={css.olderRow}><td colSpan={COLUMNS}>
                <button type="button" onClick={loadEarlier}>{labels.load}</button>
              </td></tr>}
              {rowWindow.start > 0 && <tr className={css.spacer} aria-hidden="true"><td colSpan={COLUMNS} style={{ height: rowWindow.start * ROW_HEIGHT }} /></tr>}
              {shown.slice(rowWindow.start, rowWindow.end).map((entry, index) => {
                const position = index + rowWindow.start;
                const { row, turn, turnKey, depth, step, foldKey } = entry;
                const firstInTurn = shown[position - 1]?.turnKey !== turnKey;
                const duration = durationOf(row);
                const timestamp = row.timestamp !== undefined && Number.isFinite(new Date(row.timestamp).getTime()) ? new Date(row.timestamp) : undefined;
                const time = duration === undefined ? timestamp?.toLocaleTimeString(locale) : describeDuration(duration, locale);
                const opened = detail?.row.id === row.id;
                const hasChildren = Boolean(row.children?.length);
                const turnClosed = collapsed.has(turnKey);
                const childClosed = collapsed.has(foldKey);
                const toolLabel = row.kind === "tool" || row.kind === "other" ? row.label : row.model;
                return <tr key={row.id} ref={(node) => { if (node) rowNodes.current.set(row.id, node); else rowNodes.current.delete(row.id); }}
                  className={css.record} tabIndex={activeId === row.id ? 0 : -1} aria-rowindex={position + before / ROW_HEIGHT + 1}
                  aria-label={`${labels.turn} ${turn}, ${labels.step} ${step}, ${row.label}${row.status ? `, ${labels[row.status]}` : ""}`}
                  data-selected={opened || undefined} data-status={row.status} data-turn-start={firstInTurn || undefined}
                  data-active-turn={detail?.turnKey === turnKey || undefined} data-record-id={row.id}
                  onFocus={() => setActiveRow(row.id)} onClick={() => showDetails(entry)} onKeyDown={(event) => rowKey(event, entry, position, firstInTurn)}>
                  <td className={css.event}>
                    {firstInTurn && <button type="button" className={css.turnTag} aria-label={`${turnClosed ? labels.expand : labels.collapse} ${labels.turn} ${turn}`}
                      aria-expanded={!turnClosed} onClick={(event) => { event.stopPropagation(); toggle([turnKey]); }}>
                      {labels.turn} {turn}{turnClosed ? " …" : ""}
                    </button>}
                    <span className={css.kind} data-kind={row.kind} title={labels[row.kind]}><Icon name={row.kind} /><span>{labels[row.kind]}</span></span>
                  </td>
                  <td title={toolLabel}>
                    <span className={css.step} style={{ "--depth": Math.min(depth, 5) } as CSSProperties}>
                      {hasChildren && <button className={css.disclosure} type="button" aria-label={`${childClosed ? labels.expand : labels.collapse} ${row.label}`}
                        aria-expanded={!childClosed} onClick={(event) => { event.stopPropagation(); toggle([foldKey]); }}>{childClosed ? "▸" : "▾"}</button>}
                      <span className={css.stepNumber}>{step}</span>{toolLabel && <span className={row.kind === "tool" ? css.toolName : css.truncate}>{toolLabel}</span>}
                    </span>
                  </td>
                  <td><span className={css.truncate}>{preview(row.input)}</span></td>
                  <td><span className={css.output}>
                    {row.status && row.status !== "success" && <span className={css.status} data-status={row.status}>{labels[row.status]}</span>}
                    <span className={css.truncate}>{preview(row.output)}</span>
                  </span></td>
                  <td><span className={css.truncate}>{preview(row.thinking)}</span></td>
                  <td className={css.time} title={timestamp?.toLocaleString(locale) ?? (duration === undefined ? labels.unknown : time)}>{time}</td>
                </tr>;
              })}
              {rowWindow.end < shown.length && <tr className={css.spacer} aria-hidden="true"><td colSpan={COLUMNS} style={{ height: (shown.length - rowWindow.end) * ROW_HEIGHT }} /></tr>}
            </tbody>
          </table>
          {!shown.length && <div className={css.empty} role="status">
            {ledgerEntries.length ? labels.noMatches : labels.empty}
            {filtered && <button type="button" className={css.textButton} onClick={() => { if (searching) setSearch(""); else setRange(null); }}>{labels.clear}</button>}
          </div>}
        </div>
        {detail && <TrajectoryDetails key={detail.row.id} entry={detail} sessionId={sessionId} locale={locale} labels={labels}
          toolSchema={toolSchema} onClose={() => { setSelected(null); focusRow(detail.row.id); }} />}
      </div>
    </div>
  );
}
