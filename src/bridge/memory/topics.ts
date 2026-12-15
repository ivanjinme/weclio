import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { optionalStat } from "../../core/safe-fs.js";
import { truncateUtf8Lines } from "../../core/utf8.js";
import { TOPIC_NAME_RE, cleanMemoryText, MAX_MEMORY_BYTES, memoryLocation, readMemoryFile, scanMemory,
  type MemoryOptions, type MemoryWarning } from "./memory.js";

export const MAX_TOPIC_INDEX_BYTES = 2048, MAX_AUTO_LOADED_TOPIC_BYTES = 8192;
export function validTopicSlug(value: unknown): value is string {
  return typeof value === "string" && TOPIC_NAME_RE.test(value);
}
export interface TopicMemorySummary { topic: string; bytes: number; summary: string }
interface LoadedTopic { topic: string; bytes: number; limit: number; text: string; truncated: boolean; warnings?: MemoryWarning[] }

type VisitTopic = (topic: string, text: string, bytes: number, warnings: MemoryWarning[]) => void;

function readTopic(options: MemoryOptions, topic: string, visit: VisitTopic) {
  const raw = readMemoryFile(memoryLocation(options, topic));
  if (raw.exists) visit(topic, raw.text, raw.data.length, scanMemory(raw.text));
}

// Visit bodies in place. Only compact, safe first-line summaries survive the scan.
export function scanTopics(options: MemoryOptions, visit?: VisitTopic) {
  const topics: TopicMemorySummary[] = [];
  let files: string[];
  try {
    const dir = dirname(memoryLocation(options, "index"));
    files = optionalStat(dir) ? readdirSync(dir).filter(name => name.endsWith(".md")).sort() : [];
  } catch {
    return { topics, skipped: true, truncated: false, unavailable: true, unreadable: 0 };
  }
  let unreadable = 0, skipped = false;
  for (const name of files.slice(0, 256)) {
    const topic = name.slice(0, -3);
    if (!validTopicSlug(topic)) { unreadable++; skipped = true; continue; }
    try {
      readTopic(options, topic, (slug, text, bytes, warnings) => {
        const first = cleanMemoryText(text.split(/\r?\n/, 1)[0]!).replace(/^#+\s+/, "");
        const summary = warnings.length ? "[unsafe reference omitted]" : Array.from(first).slice(0, 120).join("");
        topics.push({ topic: slug, bytes, summary });
        visit?.(slug, text, bytes, warnings);
      });
    } catch { unreadable++; skipped = true; }
  }
  return { topics, skipped, truncated: files.length > 256, unavailable: false, unreadable, lastCandidate: files[255] };
}

export function listTopicMemories(options: MemoryOptions) {
  const { topics, skipped, truncated } = scanTopics(options);
  return { topics, skipped, truncated };
}

export function fitTopicIndex(topics: TopicMemorySummary[]) {
  let index = "", count = 0;
  for (const { topic, summary } of topics) {
    const line = "- memory/" + topic + ".md" + (summary ? " — " + summary : "") + "\n";
    if (count === 32 || Buffer.byteLength(index + line) > MAX_TOPIC_INDEX_BYTES - 48) break;
    index += line; count++;
  }
  return { index, count, omitted: topics.length - count };
}

export function buildTopicMemoryContext(options: MemoryOptions & { firstUserText?: string }) {
  // Look up explicit mentions independently of the index cap. Never infer a topic from a cwd or forum.
  const mentions = /(?:^|[^\w./\\-])memory\/([a-z0-9][a-z0-9_-]{0,47})\.md(?![\w/\\-]|\.\w)/g;
  const order = new Map<string, number>();
  for (const [, topic] of (options.firstUserText ?? "").matchAll(mentions)) {
    if (topic && !order.has(topic)) order.set(topic, order.size);
    if (order.size === 32) break;
  }
  const loaded: LoadedTopic[] = [];
  // Directory order may visit a lower-priority unsafe mention before both winners.
  const cutoff = () => loaded.length === 2 ? order.get(loaded[1]!.topic)! : order.size;
  let firstSkipped = Infinity;
  const load: VisitTopic = (topic, body, bytes, warnings) => {
    const rank = order.get(topic);
    if (rank === undefined || rank > cutoff()) return;
    if (warnings.includes("credential_pattern")) { firstSkipped = Math.min(firstSkipped, rank); return; }
    const text = cleanMemoryText(body), truncated = Buffer.byteLength(text) > MAX_AUTO_LOADED_TOPIC_BYTES;
    loaded.push({ topic, text: truncated ? truncateUtf8Lines(text, MAX_AUTO_LOADED_TOPIC_BYTES) : text,
      bytes, limit: MAX_MEMORY_BYTES, truncated, warnings });
    loaded.sort((a, b) => order.get(a.topic)! - order.get(b.topic)!);
    if (loaded.length > 2) loaded.pop();
  };
  const listed = scanTopics(options, load);
  // Explicit references outside the directory scan cap are still addressable.
  if (listed.truncated) {
    for (const [topic, rank] of order) {
      if (rank > cutoff()) break;
      if (topic + ".md" <= listed.lastCandidate!) continue;
      try { readTopic(options, topic, load); } catch { firstSkipped = Math.min(firstSkipped, rank); }
    }
  }
  let { index, omitted } = fitTopicIndex(listed.topics);
  if (omitted || listed.truncated) index += "[… " + omitted + (listed.truncated ? "+" : "") + " more topics omitted]";
  return { index: index.trim() || undefined, loaded, skipped: listed.skipped || firstSkipped < cutoff() };
}
