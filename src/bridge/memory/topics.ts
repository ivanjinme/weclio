import { accessSync, constants, readdirSync, realpathSync, type Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import { getSecretRegistryRevision } from "../../core/secrets.js";
import { optionalStat } from "../../core/safe-fs.js";
import { redactHistory } from "../../core/text-redaction.js";
import { truncateUtf8Lines } from "../../core/utf8.js";
import { TOPIC_NAME_RE, cleanMemoryText, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, readMemoryFile, scanMemory, topicLocations,
  type MemoryOptions, type MemoryWarning } from "./memory.js";

export const MAX_TOPIC_INDEX_BYTES = 2048, MAX_AUTO_LOADED_TOPIC_BYTES = 8192;
export function validTopicSlug(value: unknown): value is string {
  return typeof value === "string" && TOPIC_NAME_RE.test(value);
}

// Persisted identifiers use syntax alone. At output boundaries omit credentials, not prose injection matches.
function displayableTopic(topic: string) {
  return validTopicSlug(topic) && redactHistory(topic) === topic;
}
export interface TopicMemorySummary { topic: string; bytes: number; summary: string; updatedAt: string }
interface LoadedTopic { topic: string; bytes: number; limit: number; text: string; truncated: boolean; warnings?: MemoryWarning[] }

type VisitTopic = (topic: string, text: string, bytes: number, warnings: MemoryWarning[]) => void;

// One bounded inventory across profiles. Never retain bodies, raw headings with warnings,
// or objects returned to callers. A body visitor always gets a fresh read and warning scan.
const MAX_TOPIC_FILES = 256;
const summaries = new Map<string, Readonly<{ scope: string; identity: string; summary: string; version: string }>>();
function identity(stat: Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, stat.nlink].join(":");
}
function cachedSummary(path: string, scope: string) {
  const cached = summaries.get(path);
  if (cached?.scope !== scope) return;
  // A topic can be replaced after ranking, e.g. while visiting another body.
  const stat = optionalStat(path);
  if (!stat?.isFile() || identity(stat) !== cached.identity || realpathSync(path) !== path) return;
  accessSync(path, constants.R_OK);
  summaries.delete(path);
  summaries.set(path, cached);
  return { summary: cached.summary, bytes: stat.size, updatedAt: stat.mtime.toISOString(), version: cached.version };
}

function topicSummary(text: string, warnings: MemoryWarning[]) {
  const omitted = "[unsafe reference omitted]";
  if (warnings.length) return omitted;
  const first = cleanMemoryText(text.split(/\r\n|\r|\n/, 1)[0]!).replace(/^#+\s+/, "");
  // Cleaning can join a split credential. Check before clipping and again if clipping changes the boundary.
  if (scanMemory(first).length) return omitted;
  const summary = Array.from(first).slice(0, 120).join("");
  return summary !== first && scanMemory(summary).length ? omitted : summary;
}

function readTopic(options: MemoryOptions, topic: string, visit: VisitTopic) {
  if (optionalStat(topicLocations(options, true)(topic))) return;
  const raw = readMemoryFile(memoryLocation(options, topic));
  if (raw.exists) visit(topic, raw.text, raw.data.length, scanMemory(raw.text));
}

export interface DormantTopicSummary extends TopicMemorySummary { slug: string; title: string; version: string }

export function scanTopics(options: MemoryOptions, visit?: VisitTopic, needsBody?: (topic: string) => boolean) {
  return inventory(options, false, item => item, visit, needsBody);
}

export function scanDormantTopics(options: MemoryOptions) {
  return inventory(options, true, (item, version): DormantTopicSummary => ({
    ...item, slug: item.topic, title: item.summary || item.topic, version,
  }));
}

function inventory<T extends TopicMemorySummary>(options: MemoryOptions, dormant: boolean,
  project: (item: TopicMemorySummary, version: string) => T, visit?: VisitTopic, needsBody?: (topic: string) => boolean) {
  const topics: T[] = [];
  let conflict = false, opposite: string | undefined;
  let files: string[], locate: ReturnType<typeof topicLocations>;
  try {
    locate = topicLocations(options, dormant);
    const dir = dirname(locate("index"));
    files = optionalStat(dir) ? readdirSync(dir) : [];
    const other = dormant ? dirname(dir) : resolve(dir, ".dormant");
    if (optionalStat(other)?.isDirectory()) opposite = other;
  } catch {
    return { topics, total: 0, skipped: true, truncated: false, unavailable: true, unreadable: 0, conflict };
  }

  // File mtime approximates activity. Rank metadata before opening any bodies, even in large directories.
  type Candidate = { topic: string; path: string; mtimeMs: number };
  const candidates: Candidate[] = [];
  const newest = (a: Candidate, b: Candidate) => b.mtimeMs - a.mtimeMs || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0);
  let unreadable = 0, total = 0;
  for (const name of files) {
    if (!name.endsWith(".md")) continue;
    const topic = name.slice(0, -3);
    if (!displayableTopic(topic)) { unreadable++; continue; }
    try {
      const path = locate(topic), stat = optionalStat(path);
      if (!stat) continue;
      if (opposite && optionalStat(resolve(opposite, name))) { conflict = true; continue; }
      // Match readMemoryFile's read-only hardlink policy; reject invalid leaves before ranking.
      if (!stat.isFile() || !(stat.mode & 0o444) || stat.size > MAX_MEMORY_FILE_BYTES) { unreadable++; continue; }
      candidates.push({ topic, path, mtimeMs: stat.mtimeMs });
      total++;
      // Keep at most two batches of metadata while selecting the global top 256.
      if (candidates.length === 2 * MAX_TOPIC_FILES) {
        candidates.sort(newest);
        candidates.length = MAX_TOPIC_FILES;
      }
    } catch { unreadable++; }
  }
  const selected = candidates.sort(newest).slice(0, MAX_TOPIC_FILES);
  const truncated = total > selected.length;
  const scope = JSON.stringify([options.allowedRoots, options.stateFile, getSecretRegistryRevision()]);
  for (const { topic, path } of selected) {
    try {
      const visitor = needsBody && !needsBody(topic) ? undefined : visit;
      const hit = !dormant && !visitor && cachedSummary(path, scope);
      if (hit) {
        const { version, ...summary } = hit;
        topics.push(project({ topic, ...summary }, version));
        continue;
      }
      const raw = readMemoryFile(path, dormant);
      if (!raw.exists || !raw.stat) continue;
      const warnings = scanMemory(raw.text);
      const summary = topicSummary(raw.text, warnings);
      const bytes = raw.data.length;
      if (!dormant && bytes === raw.stat.size) {
        summaries.delete(path);
        summaries.set(path, Object.freeze({ scope, identity: identity(raw.stat), summary, version: raw.version }));
      }
      const item = { topic, bytes, summary, updatedAt: raw.stat.mtime.toISOString() };
      topics.push(project(item, raw.version));
      visitor?.(topic, raw.text, bytes, warnings);
    } catch { unreadable++; }
  }
  // Evict after visiting hits: one new leading topic must not displace every warm entry in turn.
  while (summaries.size > MAX_TOPIC_FILES) summaries.delete(summaries.keys().next().value!);
  return { topics, total, conflict, skipped: conflict || unreadable > 0, truncated, unavailable: false, unreadable,
    scanned: truncated && needsBody ? new Set(selected.map(item => item.topic)) : undefined };
}

export function listTopicMemories(options: MemoryOptions) {
  const { topics, skipped, truncated } = scanTopics(options);
  return { topics, skipped, truncated };
}

export function fitTopicIndex(topics: readonly { topic: string; summary: string; bytes?: number; updatedAt?: string }[]) {
  let index = "", count = 0;
  for (const { topic, summary, updatedAt } of topics) {
    if (count === 32) break;
    if (!displayableTopic(topic)) continue;
    const date = updatedAt ? " (" + updatedAt.slice(0, 10) + ")" : "";
    const line = "- memory/" + topic + ".md" + date + (summary ? " — " + summary : "") + "\n";
    if (Buffer.byteLength(index + line) > MAX_TOPIC_INDEX_BYTES - 48) break;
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
  // Activity order may visit a lower-priority unsafe mention before both winners.
  const cutoff = () => loaded.length === 2 ? order.get(loaded[1]!.topic)! : order.size;
  let firstSkipped = Infinity;
  const load: VisitTopic = (topic, body, bytes, warnings) => {
    const rank = order.get(topic);
    if (rank === undefined || rank > cutoff()) return;
    const text = cleanMemoryText(body);
    if (warnings.includes("credential_pattern") || (text !== body && scanMemory(text).includes("credential_pattern"))) {
      firstSkipped = Math.min(firstSkipped, rank);
      return;
    }
    const truncated = Buffer.byteLength(text) > MAX_AUTO_LOADED_TOPIC_BYTES;
    loaded.push({ topic, text: truncated ? truncateUtf8Lines(text, MAX_AUTO_LOADED_TOPIC_BYTES) : text,
      bytes, limit: MAX_MEMORY_BYTES, truncated, warnings });
    loaded.sort((a, b) => order.get(a.topic)! - order.get(b.topic)!);
    if (loaded.length > 2) loaded.pop();
  };
  const listed = scanTopics(options, load, topic => (order.get(topic) ?? Infinity) <= cutoff());
  // Explicit references outside the directory scan cap are still addressable.
  if (listed.scanned) {
    for (const [topic, rank] of order) {
      if (rank > cutoff()) break;
      if (listed.scanned.has(topic) || !displayableTopic(topic)) continue;
      try { readTopic(options, topic, load); } catch { firstSkipped = Math.min(firstSkipped, rank); }
    }
  }
  let { index, omitted } = fitTopicIndex(listed.topics);
  if (omitted || listed.truncated) index += "[… " + omitted + (listed.truncated ? "+" : "") + " more topics omitted]";
  return { index: index.trim() || undefined, loaded, skipped: listed.skipped || firstSkipped < cutoff() };
}
