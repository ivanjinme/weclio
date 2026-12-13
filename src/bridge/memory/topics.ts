import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { optionalStat } from "../../core/safe-fs.js";
import { cleanMemoryText, MAX_MEMORY_BYTES, memoryLocation, readMemoryFile, scanMemory, truncateUtf8Lines,
  type MemoryOptions, type MemoryWarning } from "./memory.js";

export const TOPIC_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const MAX_TOPIC_INDEX_BYTES = 2048, MAX_AUTO_LOADED_TOPIC_BYTES = 8192;
export function validTopicSlug(value: unknown): value is string {
  return typeof value === "string" && TOPIC_NAME_RE.test(value);
}
export interface TopicMemorySummary { topic: string; bytes: number; summary: string }
interface LoadedTopic { topic: string; bytes: number; limit: number; text: string; truncated: boolean; warnings?: MemoryWarning[] }

export function listTopicMemories(options: MemoryOptions) {
  const topics: TopicMemorySummary[] = [];
  let skipped = false, truncated = false;
  try {
    const dir = dirname(memoryLocation(options, "index"));
    if (optionalStat(dir)) {
      const files = readdirSync(dir).filter(name => name.endsWith(".md")).sort();
      truncated = files.length > 256;
      for (const name of files.slice(0, 256)) {
        const topic = name.slice(0, -3);
        if (!validTopicSlug(topic)) { skipped = true; continue; }
        try {
          const raw = readMemoryFile(memoryLocation(options, topic));
          if (!raw.exists) continue;
          const first = cleanMemoryText(raw.text.split(/\r?\n/, 1)[0]!).replace(/^#+\s+/, "");
          const summary = scanMemory(raw.text).length ? "[unsafe reference omitted]" : Array.from(first).slice(0, 120).join("");
          topics.push({ topic, bytes: raw.data.length, summary });
        } catch { skipped = true; }
      }
    }
  } catch { skipped = true; }
  return { topics, skipped, truncated };
}

export function buildTopicMemoryContext(options: MemoryOptions & { firstUserText?: string }) {
  const listed = listTopicMemories(options), loaded: LoadedTopic[] = [];
  let skipped = listed.skipped, index = "", count = 0;
  for (const { topic, summary } of listed.topics) {
    const line = "- memory/" + topic + ".md" + (summary ? " — " + summary : "") + "\n";
    if (count === 32 || Buffer.byteLength(index + line) > MAX_TOPIC_INDEX_BYTES - 48) break;
    index += line; count++;
  }
  const omitted = listed.topics.length - count;
  if (omitted || listed.truncated) index += "[… " + omitted + (listed.truncated ? "+" : "") + " more topics omitted]";
  // Look up explicit mentions independently of the index cap. Never infer a topic from a cwd or forum.
  const mentions = /(?:^|[^\w./\\-])memory\/([a-z0-9][a-z0-9_-]{0,47})\.md(?![\w/\\-]|\.\w)/g;
  const seen = new Set<string>();
  for (const [, topic] of (options.firstUserText ?? "").matchAll(mentions)) {
    if (!topic || seen.has(topic)) continue;
    if (loaded.length >= 2 || seen.size >= 32) break;
    seen.add(topic);
    try {
      const raw = readMemoryFile(memoryLocation(options, topic));
      if (!raw.exists) continue;
      const text = cleanMemoryText(raw.text), warnings = scanMemory(raw.text);
      if (warnings.includes("credential_pattern")) { skipped = true; continue; }
      const truncated = Buffer.byteLength(text) > MAX_AUTO_LOADED_TOPIC_BYTES;
      loaded.push({ topic, text: truncated ? truncateUtf8Lines(text, MAX_AUTO_LOADED_TOPIC_BYTES) : text,
        bytes: raw.data.length, limit: MAX_MEMORY_BYTES, truncated, warnings });
    } catch { skipped = true; }
  }
  return { index: index.trim() || undefined, loaded, skipped };
}
