import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { anchorRange, describeDuration, overlaps, resolveRange, type Overview, type Range, type RangeAnchor } from "./layout";
import type { Labels } from "./labels";
import css from "./TrajectoryView.module.css";

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

interface Props {
  overview: Overview;
  timed: boolean;
  range: Range | null;
  search: ReadonlySet<string> | null;
  selected: string | null;
  labels: Labels;
  locale: string;
  hasOlder: boolean;
  onLoadOlder: () => void;
  onSelect: (range: Range | null) => void;
  onLocate: (id: string) => void;
}

export function TrajectoryTimeline({ overview, timed, range, search, selected, labels, locale, hasOlder, onLoadOlder, onSelect, onLocate }: Props) {
  const track = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ pointer: number; x: number; at: number; start: number; id?: string; pan: boolean } | null>(null);
  const [draft, setDraft] = useState<Range | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const [viewport, setViewport] = useState<RangeAnchor | null>(null);
  const activeRange = draft ?? range;
  const resolved = resolveRange(viewport, overview);
  const size = Math.min(overview.end, resolved ? resolved.end - resolved.start : overview.end);
  const start = clamp(resolved?.start ?? 0, 0, overview.end - size);
  const end = start + size;
  const minSize = Math.min(overview.end, timed ? 20 : 4);
  const percent = (value: number) => 100 * (value - start) / (size || 1);
  const fraction = (x: number, rect: DOMRect) => clamp((x - rect.left) / Math.max(rect.width, 1), 0, 1);

  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      if (!overview.end) return;
      event.preventDefault();
      if (event.deltaX || event.shiftKey) {
        const left = clamp(start + (event.deltaX || event.deltaY) * size / 600, 0, overview.end - size);
        setViewport(anchorRange({ start: left, end: left + size }, overview));
        return;
      }
      const position = fraction(event.clientX, el.getBoundingClientRect());
      const nextSize = clamp(size * Math.exp(event.deltaY * 0.0015), minSize, overview.end);
      const left = clamp(start + (size - nextSize) * position, 0, overview.end - nextSize);
      setViewport(nextSize >= overview.end * 0.999 ? null : anchorRange({ start: left, end: left + nextSize }, overview));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [overview, minSize, size, start]);

  useEffect(() => {
    if (!selected || !resolved || !size) return;
    const span = overview.byId.get(selected);
    if (!span || overlaps(span, { start, end })) return;
    const left = clamp(span.start < start ? span.start : span.end - size, 0, overview.end - size);
    setViewport(anchorRange({ start: left, end: left + size }, overview));
    // 只在账本选择变化时定位，不对手动平移作出反应。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const visible = overview.spans.filter((span) => overlaps(span, { start, end }));
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "+" || event.key === "=" || event.key === "-") {
      event.preventDefault();
      const nextSize = clamp(size * (event.key === "-" ? 1.45 : 0.7), minSize, overview.end);
      const left = clamp(start + (size - nextSize) * 0.5, 0, overview.end - nextSize);
      setViewport(nextSize === overview.end ? null : anchorRange({ start: left, end: left + nextSize }, overview));
    } else if (event.key === "Home" && event.target === event.currentTarget) {
      event.preventDefault();
      setViewport(null);
    } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-record]:not(:disabled)"));
      if (!items.length) return;
      event.preventDefault();
      const index = items.findIndex((item) => item === event.target);
      const shift = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
      items[index === -1 ? (shift < 0 ? items.length - 1 : 0) : clamp(index + shift, 0, items.length - 1)]?.focus();
    }
  }

  function getPoint(event: PointerEvent<HTMLDivElement>) {
    return start + size * fraction(event.clientX, event.currentTarget.getBoundingClientRect());
  }

  return (
    <section className={css.timeline} aria-label={labels.overview}>
      <div className={css.lanes}>
        <span aria-hidden="true">{labels.input}</span><span aria-hidden="true">{labels.model}</span><span aria-hidden="true">{labels.tools}</span>
        {range && <button type="button" className={css.clearRange} aria-label={labels.selection} title={labels.selection} onClick={() => onSelect(null)}>×</button>}
        {hasOlder && start === 0 && <button type="button" className={css.earlier} aria-label={labels.load} title={labels.load} onClick={onLoadOlder}>…</button>}
      </div>
      <div ref={track} className={css.track} data-panning={panning || undefined} tabIndex={0} title={labels.zoomHelp}
        onKeyDown={keyDown}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (!overview.end || (event.button !== 0 && event.button !== 2 && event.button !== 1)) return;
          const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
          if (target && !target.hasAttribute("data-record")) return;
          const pan = event.button !== 0;
          const point = getPoint(event);
          gesture.current = { pointer: event.pointerId, x: event.clientX, at: point, start, id: target?.dataset.record, pan };
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          setPanning(pan);
        }}
        onPointerMove={(event) => {
          const point = getPoint(event);
          const active = gesture.current;
          if (!active) {
            setHover(point);
          } else if (active.pan) {
            const left = clamp(active.start + size * (active.x - event.clientX) / Math.max(1, event.currentTarget.clientWidth), 0, overview.end - size);
            setViewport(anchorRange({ start: left, end: left + size }, overview));
          } else if (Math.abs(event.clientX - active.x) >= 4) {
            setDraft({ start: Math.min(active.at, point), end: Math.max(active.at, point) });
          }
        }}
        onPointerUp={(event) => {
          const active = gesture.current;
          if (!active || active.pointer !== event.pointerId) return;
          gesture.current = null;
          const point = getPoint(event);
          const dragged = Math.abs(event.clientX - active.x) >= 4;
          setDraft(null);
          setPanning(false);
          if (active.pan) return;
          if (dragged) onSelect({ start: Math.min(active.at, point), end: Math.max(active.at, point) });
          else if (active.id) onLocate(active.id);
          else onSelect(null);
        }}
        onLostPointerCapture={() => { gesture.current = null; setDraft(null); setPanning(false); }}
        onPointerLeave={() => setHover(null)}>
        {!overview.end && <span className={css.timelineEmpty}>{labels.noTiming}</span>}
        {activeRange && (activeRange.end > start && activeRange.start < end) && (
          <span className={css.range} data-draft={Boolean(draft)} style={{
            left: `${clamp(percent(activeRange.start), 0, 100)}%`,
            right: `${100 - clamp(percent(activeRange.end), 0, 100)}%`,
          }} />
        )}
        {visible.map((span) => {
          const { row, step, turn } = span.entry;
          const isSelected = selected === row.id;
          const inRange = !activeRange || overlaps(span, activeRange);
          const match = !search || search.has(row.id);
          const label = `${labels.turn} ${turn}, ${labels.step} ${step} · ${row.label} · ${row.status ? `${labels[row.status]} · ` : ""}${span.duration === undefined ? labels.unknown : describeDuration(span.duration, locale)}`;
          const lane = row.kind === "tool" ? 2 : row.kind === "assistant" ? 1 : 0;
          return (
            <button key={row.id} className={css.block} type="button" data-record={row.id} data-kind={row.kind}
              data-status={row.status} data-current={isSelected || undefined} data-unknown={span.duration === undefined || undefined}
              data-dim={!match || !inRange || undefined} tabIndex={-1} aria-label={label} title={label} aria-pressed={isSelected}
              disabled={!match || Boolean(range && !overlaps(span, range))}
              style={{ top: 7 + lane * 14, left: `${percent(span.start)}%`, "--block-width": `${percent(span.end) - percent(span.start)}%` } as CSSProperties}
              onClick={() => onLocate(row.id)} />
          );
        })}
        {visible.filter(({ entry }) => entry.step === "1").map((span) => (
          <span key={span.entry.turnKey} className={css.boundary} style={{ left: `${percent(span.start)}%` }} />
        ))}
        {hover !== null && !draft && !panning && <span className={css.hoverLine} style={{ left: `${percent(hover)}%` }} />}
      </div>
    </section>
  );
}
