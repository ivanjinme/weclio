import type { TrajectoryRow, TrajectoryTurn } from "@/lib/trajectory";
import type { Labels } from "./labels";

export type RecordEntry = {
  row: TrajectoryRow;
  turnKey: string;
  turn: number;
  step: string;
  depth: number;
  foldKey: string;
  parents: string[];
};
export type Range = { start: number; end: number };
type RangePoint = { id: string; fraction: number };
export type RangeAnchor = { start: RangePoint; end: RangePoint };

export const ROW_HEIGHT = 30;
const OVERSCAN = 10;

export function flattenTurns(turns: TrajectoryTurn[], offset = 0): RecordEntry[] {
  const entries: RecordEntry[] = [];
  turns.forEach((turn, index) => {
    const turnKey = `turn:${turn.id}`;
    const visit = (rows: TrajectoryRow[], parents: string[], prefix: string) => {
      rows.forEach((row, position) => {
        const step = `${prefix}${position + 1}`;
        const foldKey = `row:${row.id}`;
        entries.push({ row, turnKey, turn: offset + index + 1, step, depth: parents.length - 1, foldKey, parents });
        if (row.children?.length) visit(row.children, [...parents, foldKey], `${step}.`);
      });
    };
    visit(turn.rows, [turnKey], "");
  });
  return entries;
}

export function durationOf(row: TrajectoryRow): number | undefined {
  const duration = row.durationMs;
  return duration !== undefined && Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

export function buildOverview(entries: RecordEntry[], timed: boolean) {
  // 没有明确起点，按执行顺序排布；未知时长只占一个标记槽，不当作实测值。
  const hasTiming = entries.some(({ row }) => durationOf(row) !== undefined);
  const unknownSlot = 60;
  let position = 0;
  const spans = entries.map((entry) => {
    const duration = durationOf(entry.row);
    const start = position;
    position += !timed || !hasTiming ? 1 : duration === undefined ? unknownSlot : Math.max(1, duration);
    return { entry, start, end: position, duration };
  });
  const byId = new Map(spans.map((span) => [span.entry.row.id, span]));
  return { spans, byId, end: position, hasTiming };
}

export type Overview = ReturnType<typeof buildOverview>;

export function overlaps(span: Range, range: Range) {
  return span.start < range.end && span.end > range.start;
}

export function anchorRange(range: Range, overview: Overview): RangeAnchor | null {
  if (range.start >= range.end) return null;
  const start = overview.spans.find((span) => span.end > range.start);
  // 右边界不包含下一条记录，贴边时锚在上一条的末尾。
  const end = overview.spans.find((span) => span.end >= range.end) ?? overview.spans.at(-1);
  if (!start || !end) return null;
  return {
    start: { id: start.entry.row.id, fraction: (range.start - start.start) / (start.end - start.start) },
    end: { id: end.entry.row.id, fraction: (range.end - end.start) / (end.end - end.start) },
  };
}

export function resolveRange(anchor: RangeAnchor | null, overview: Overview): Range | null {
  if (!anchor) return null;
  const resolve = ({ id, fraction }: RangePoint) => {
    const span = overview.byId.get(id);
    return span && (fraction === 1 ? span.end : span.start + fraction * (span.end - span.start));
  };
  const start = resolve(anchor.start);
  const end = resolve(anchor.end);
  return start !== undefined && end !== undefined && start < end ? { start, end } : null;
}

export function keepMatches(entries: RecordEntry[], search: ReadonlySet<string> | null, inRange: ReadonlySet<string> | null) {
  if (!search && !inRange) return entries;
  const keep = new Set<string>();
  for (const entry of entries) {
    if ((search && !search.has(entry.row.id)) || (inRange && !inRange.has(entry.row.id))) continue;
    keep.add(entry.foldKey);
    for (const parent of entry.parents) keep.add(parent);
  }
  return entries.filter((entry) => keep.has(entry.foldKey));
}

export function matchSearch(entries: RecordEntry[], query: string, labels: Labels) {
  const value = query.trim().toLocaleLowerCase();
  if (!value) return null;
  return new Set(entries.filter(({ row, turn, step }) => [
    row.label, row.kind, labels[row.kind], row.input, row.output, row.thinking, row.model,
    row.status, row.status && labels[row.status], `${labels.turn} ${turn}`, `${labels.step} ${step}`,
  ].some((field) => field?.toLocaleLowerCase().includes(value))).map(({ row }) => row.id));
}

export function windowRows(size: number, scroll: number, height: number, before: number) {
  const start = Math.min(size, Math.max(0, Math.floor((scroll - before) / ROW_HEIGHT) - OVERSCAN));
  const end = Math.min(size, Math.max(start, Math.ceil((scroll + height - before) / ROW_HEIGHT) + OVERSCAN));
  return { start, end };
}

export function describeDuration(duration: number, locale: string) {
  const asSeconds = duration >= 1000;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(asSeconds ? duration / 1000 : duration)} ${asSeconds ? "s" : "ms"}`;
}

export function preview(text?: string) {
  return text?.slice(0, 260).replace(/\s+/g, " ").trim();
}
