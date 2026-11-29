import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api-fetch";
import type { TrajectoryRow, TrajectoryToolSchema } from "@/lib/trajectory";
import { describeDuration, durationOf, type RecordEntry } from "./layout";
import type { Labels } from "./labels";
import css from "./TrajectoryView.module.css";

const PREVIEW_LIMIT = 1600;

function TextDetail({ heading, text, labels }: { heading?: string; text: string; labels: Labels }) {
  const [expanded, setExpanded] = useState(false);
  const limit = Math.min(PREVIEW_LIMIT, text.split("\n", 13).slice(0, 12).join("\n").length);
  const more = limit < text.length;
  return (
    <section className={css.detailSection}>
      {heading && <h4>{heading}</h4>}
      <pre>{more && !expanded ? `${text.slice(0, limit)}…` : text}</pre>
      {more && <button className={css.textButton} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? labels.lessText : labels.fullText}
      </button>}
    </section>
  );
}

function SchemaDetail({ schema, labels }: { schema: TrajectoryToolSchema; labels: Labels }) {
  const { name, description, parameters } = schema;
  const text = useMemo(() => JSON.stringify(parameters, null, 2), [parameters]);
  return <>
    <section className={css.detailSection}>
      <h4>{name}</h4>
      {description && <p>{description}</p>}
    </section>
    <TextDetail heading={labels.schemaParameters} text={text} labels={labels} />
  </>;
}

function DeferredThinkingDetail({ sessionId, entryId, blockIndex, labels }: {
  sessionId: string; entryId: string; blockIndex: number; labels: Labels;
}) {
  const [state, setState] = useState<{ status: "idle" | "loading" | "error" } | { status: "loaded"; text: string }>({ status: "idle" });

  const load = async () => {
    setState({ status: "loading" });
    try {
      const response = await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { thinking?: unknown };
      if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
      setState({ status: "loaded", text: data.thinking });
    } catch {
      setState({ status: "error" });
    }
  };

  return (
    <details className={css.detailSection} onToggle={(event) => {
      if (event.currentTarget.open && state.status === "idle") void load();
    }}>
      <summary className={css.textButton}>{labels.thinkingBlock} {blockIndex + 1}</summary>
      {state.status === "loading" && <p role="status">{labels.loadingThinking}</p>}
      {state.status === "error" && <>
        <p role="status">{labels.thinkingUnavailable}</p>
        <button className={css.textButton} type="button" onClick={() => void load()}>{labels.retry}</button>
      </>}
      {state.status === "loaded" && (state.text.trim()
        ? <TextDetail text={state.text} labels={labels} />
        : <p role="status">{labels.thinkingUnavailable}</p>)}
    </details>
  );
}

function UsageDetail({ usage, labels, locale }: { usage: NonNullable<TrajectoryRow["usage"]>; labels: Labels; locale: string }) {
  const { tokens, cost, costFromProvider } = usage;
  const format = new Intl.NumberFormat(locale, { maximumSignificantDigits: 15 });
  const groups = [
    tokens && [labels.usageTokens, [
      [labels.input, tokens.input], [labels.output, tokens.output],
      [labels.usageCacheRead, tokens.cacheRead], [labels.usageCacheWrite, tokens.cacheWrite],
      [labels.usageCacheWrite1h, tokens.cacheWrite1h], [labels.usageReasoning, tokens.reasoning],
      [labels.usageTotal, tokens.totalTokens],
    ]] as const,
    cost && [labels.usageCost, [
      [labels.input, cost.input], [labels.output, cost.output],
      [labels.usageCacheRead, cost.cacheRead], [labels.usageCacheWrite, cost.cacheWrite],
      [costFromProvider === true ? labels.billedTotal : costFromProvider === false ? labels.estimatedTotal : labels.usageTotal, cost.total],
    ]] as const,
  ];

  return groups.map((group) => {
    if (!group) return null;
    const [heading, fields] = group;
    return <section className={css.detailSection} key={heading}>
      <h4>{heading}</h4>
      <dl className={css.metadata}>
        {fields.map(([label, value]) => value !== undefined && (
          <Fragment key={label}><dt>{label}</dt><dd>{format.format(value)}</dd></Fragment>
        ))}
      </dl>
    </section>;
  });
}

export function TrajectoryDetails({ entry, labels, locale, sessionId, toolSchema, onClose }: {
  entry: RecordEntry; labels: Labels; locale: string; sessionId?: string; toolSchema?: TrajectoryToolSchema; onClose: () => void;
}) {
  const id = useId();
  const [active, setActive] = useState("summary");
  const { row, turn, step } = entry;
  const duration = durationOf(row);
  const timestamp = row.timestamp !== undefined && Number.isFinite(new Date(row.timestamp).getTime()) ? row.timestamp : undefined;
  const timing = (
    <dl className={css.metadata}>
      {timestamp !== undefined && <><dt>{labels.timestamp}</dt><dd>{new Date(timestamp).toLocaleString(locale)}</dd></>}
      {duration !== undefined && <><dt>{labels.duration}</dt><dd>{describeDuration(duration, locale)}</dd></>}
    </dl>
  );
  const deferred = sessionId && row.deferredThinking;
  const sections = {
    input: row.input && <TextDetail heading={labels.input} text={row.input} labels={labels} />,
    output: row.output && <TextDetail heading={row.status === "error" ? `${labels.output} · ${labels.error}` : labels.output} text={row.output} labels={labels} />,
    thinking: (row.thinking || deferred) && <>
      {row.thinking && <TextDetail heading={labels.thinking} text={row.thinking} labels={labels} />}
      {sessionId && deferred && deferred.blockIndices.map((blockIndex) => (
        <DeferredThinkingDetail key={JSON.stringify([sessionId, deferred.entryId, blockIndex])}
          sessionId={sessionId} entryId={deferred.entryId} blockIndex={blockIndex} labels={labels} />
      ))}
    </>,
    usage: row.usage && <UsageDetail usage={row.usage} locale={locale} labels={labels} />,
  };
  const tabs: { id: string; label: string; content: ReactNode }[] = [{
    id: "summary", label: labels.summary, content: <>
      {(row.model || row.status) && (
        <dl className={css.metadata}>
          {row.model && <><dt>{labels.model}</dt><dd>{row.model}</dd></>}
          {row.status && <><dt>{labels.status}</dt><dd data-status={row.status}>{labels[row.status]}</dd></>}
        </dl>
      )}
      {sections.input}{sections.output}{sections.thinking}{sections.usage}{timing}
    </>,
  }];
  if (sections.input) tabs.push({ id: "input", label: row.kind === "tool" ? labels.payload : labels.input, content: sections.input });
  if (sections.output) tabs.push({ id: "output", label: row.kind === "tool" ? labels.result : labels.output, content: sections.output });
  if (toolSchema) tabs.push({ id: "schema", label: labels.schema, content: <SchemaDetail schema={toolSchema} labels={labels} /> });
  if (sections.thinking) tabs.push({ id: "thinking", label: labels.thinking, content: sections.thinking });
  if (sections.usage) tabs.push({ id: "usage", label: labels.usage, content: sections.usage });
  if (duration !== undefined || timestamp !== undefined) tabs.push({ id: "timing", label: labels.timing, content: timing });
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];

  return (
    <aside className={css.details} aria-label={labels.details}>
      <div className={css.detailsHeader}>
        <span className={css.kind} data-kind={row.kind}>{labels[row.kind]}</span>
        <span className={css.detailsLocation} title={row.label}>{labels.turn} {turn} · {labels.step} {step} · {row.label}</span>
        <button className={css.detailClose} type="button" title={labels.close} aria-label={labels.close} onClick={onClose}>×</button>
      </div>
      <div className={css.detailTabs} role="tablist" aria-label={labels.details}
        onKeyDown={(event) => {
          const position = tabs.indexOf(current);
          const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
            : event.key === "ArrowLeft" ? (position - 1 + tabs.length) % tabs.length
              : event.key === "ArrowRight" ? (position + 1) % tabs.length : -1;
          if (target === -1) return;
          event.preventDefault();
          setActive(tabs[target].id);
          event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[target]?.focus();
        }}>
        {tabs.map((tab) => <button className={css.detailTab} key={tab.id} id={`${id}-${tab.id}`} type="button" role="tab" aria-controls={`${id}-panel`}
          aria-selected={current.id === tab.id} tabIndex={current.id === tab.id ? 0 : -1} onClick={() => setActive(tab.id)}>{tab.label}</button>)}
      </div>
      <div className={css.detailBody} id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${current.id}`} tabIndex={0} key={current.id}>
        {current.content}
      </div>
    </aside>
  );
}
