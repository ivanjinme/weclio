import { accessSync, constants, readdirSync, realpathSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import { getSecretRegistryRevision } from "../../core/secrets.js";
import { optionalStat } from "../../core/safe-fs.js";
import { truncateUtf8Lines } from "../../core/utf8.js";
import { TOPIC_NAME_RE, cleanMemoryText, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, readMemoryFile, scanMemory, topicLocations,
  type MemoryOptions, type MemoryWarning } from "./memory.js";

export const MAX_TOPIC_INDEX_BYTES = 2048, MAX_AUTO_LOADED_TOPIC_BYTES = 8192;
export function validTopicSlug(value: unknown): value is string {
  return typeof value === "string" && TOPIC_NAME_RE.test(value);
}
export interface TopicMemorySummary { topic: string; bytes: number; summary: string }
interface LoadedTopic { topic: string; bytes: number; limit: number; text: string; truncated: boolean; warnings?: MemoryWarning[] }

type VisitTopic = (topic: string, text: string, bytes: number, warnings: MemoryWarning[]) => void;

// One bounded inventory across profiles. Never retain bodies, raw headings with warnings,
// or objects returned to callers. A body visitor always gets a fresh read and warning scan.
const MAX_TOPIC_FILES = 256;
const summaries = new Map<string, Readonly<{ scope: string; identity: string; summary: string }>>();
function identity(stat: Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, stat.nlink].join(":");
}
function cachedSummary(path: string, scope: string) {
  const cached = summaries.get(path);
  if (cached?.scope !== scope) return;
  const stat = optionalStat(path);
  // Match readMemoryFile's read-only hardlink policy. Never follow a replaced leaf or ancestor.
  if (!stat?.isFile() || !(stat.mode & 0o444) || stat.size > MAX_MEMORY_FILE_BYTES ||
      realpathSync(path) !== path || identity(stat) !== cached.identity) return;
  accessSync(path, constants.R_OK);
  return { summary: cached.summary, bytes: stat.size };
}

function readTopic(options: MemoryOptions, topic: string, visit: VisitTopic) {
  const raw = readMemoryFile(memoryLocation(options, topic));
  if (raw.exists) visit(topic, raw.text, raw.data.length, scanMemory(raw.text));
}

export function scanTopics(options: MemoryOptions, visit?: VisitTopic, needsBody?: (topic: string) => boolean) {
  const topics: TopicMemorySummary[] = [];
  let files: string[], locate: ReturnType<typeof topicLocations>;
  try {
    locate = topicLocations(options);
    const dir = dirname(locate("index"));
    files = optionalStat(dir) ? readdirSync(dir).filter(name => name.endsWith(".md")).sort() : [];
  } catch {
    return { topics, skipped: true, truncated: false, unavailable: true, unreadable: 0 };
  }
  let unreadable = 0, skipped = false;
  const scope = JSON.stringify([options.allowedRoots, options.stateFile, getSecretRegistryRevision()]);
  for (const name of files.slice(0, MAX_TOPIC_FILES)) {
    const topic = name.slice(0, -3);
    if (!validTopicSlug(topic)) { unreadable++; skipped = true; continue; }
    try {
      const path = locate(topic);
      const visitor = needsBody && !needsBody(topic) ? undefined : visit;
      const hit = !visitor && cachedSummary(path, scope);
      if (hit) { topics.push({ topic, ...hit }); continue; }
      const raw = readMemoryFile(path);
      if (!raw.exists || !raw.stat) continue;
      const warnings = scanMemory(raw.text);
      const first = cleanMemoryText(raw.text.split(/\r?\n/, 1)[0]!).replace(/^#+\s+/, "");
      const summary = warnings.length ? "[unsafe reference omitted]" : Array.from(first).slice(0, 120).join("");
      const bytes = raw.data.length;
      if (bytes === raw.stat.size) {
        summaries.set(path, Object.freeze({ scope, identity: identity(raw.stat), summary }));
        if (summaries.size > MAX_TOPIC_FILES) summaries.delete(summaries.keys().next().value!);
      }
      topics.push({ topic, bytes, summary });
      visitor?.(topic, raw.text, bytes, warnings);
    } catch { unreadable++; skipped = true; }
  }
  return { topics, skipped, truncated: files.length > MAX_TOPIC_FILES, unavailable: false, unreadable, lastCandidate: files[MAX_TOPIC_FILES - 1] };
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
  const listed = scanTopics(options, load, topic => (order.get(topic) ?? Infinity) <= cutoff());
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
