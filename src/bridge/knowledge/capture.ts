import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { z } from "zod";
import { hash } from "../../core/canonical-hash.js";
import { acquireLock, LockError } from "../../core/file-lock.js";
import { optionalStat, writeFileAtomic } from "../../core/safe-fs.js";
import { containsHighRiskSecret } from "../../core/text-redaction.js";
export { containsHighRiskSecret };
import { isNamedBotStateLayout } from "../../profiles.js";
import { openKnowledgeContext, readNote, probeInbox, type KnowledgeBaseOptions } from "./fs.js";

export type KnowledgeCaptureMode = "note" | "append";
export type KnowledgeCaptureOptions = KnowledgeBaseOptions & {
  defaultCwd?: string;
  now?: Date | (() => Date);
};

export interface KnowledgeCaptureInput {
  content: string;
  title?: string;
  mode?: KnowledgeCaptureMode;
  tags?: string[];
  source?: string;
}

export type KnowledgeCaptureResult = { kind: "error"; error: string; message: string; stopRetry?: boolean } | {
  kind: "ok";
  path: string;
  mode: KnowledgeCaptureMode;
  created: boolean;
  inbox: string;
  inboxSource: "configured" | "detected" | "created_default";
  bytes: number;
};

export const KNOWLEDGE_CAPTURE_LIMITS = {
  maxContentBytes: 16 * 1024,
  maxAppendFileBytes: 256 * 1024,
  maxTitleChars: 120,
  maxTags: 8,
  maxTagChars: 48,
  maxSourceChars: 512,
  maxSlugChars: 60,
  maxCollisions: 99,
} as const;

const failure = (error: string, message: string): KnowledgeCaptureResult => ({ kind: "error", error, message });

const limits = KNOWLEDGE_CAPTURE_LIMITS;
const field = z.string().refine(s => s.isWellFormed() && !s.includes("\0"));
const schema = z.strictObject({
  content: field.transform(s => s.replace(/\r\n?/g, "\n").trim()).refine(s => !!s && Buffer.byteLength(s) <= limits.maxContentBytes),
  title: field.transform(s => s.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim()).refine(s => s.length <= limits.maxTitleChars).optional(),
  mode: z.enum(["note", "append"]).default("note"),
  tags: z.array(field.transform(s => s.trim().replace(/^#+/, "")).refine(s =>
    !!s && s.length <= limits.maxTagChars && !/[\p{Cc}\p{Cf}\s"'\\[\]{},#]/u.test(s)))
    .max(limits.maxTags).transform(tags => [...new Set(tags)]).optional(),
  source: field.transform(s => s.trim()).refine(s => !s || s.length <= limits.maxSourceChars &&
    /^https?:\/\//i.test(s) && !/[\p{Cc}\p{Cf}\s]/u.test(s) && URL.canParse(s)).optional(),
});

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localTimestamp(date: Date): { dateStr: string; timeStr: string; compactTime: string; isoLocal: string } {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const tz = `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    timeStr: `${hh}:${min}`,
    compactTime: `${hh}${min}${ss}`,
    isoLocal: `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}${tz}`,
  };
}

function buildSlug(title: string | undefined, content: string, fallbackTime: string): string {
  const firstLine = content.split("\n").find(l => l.trim()) ?? "";
  const raw = (title || firstLine)
    .replace(/^#+\s*/, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/[/\\:*?"<>|#[\]`~^]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  const clipped = Array.from(raw).slice(0, KNOWLEDGE_CAPTURE_LIMITS.maxSlugChars).join("").replace(/-+$/g, "");
  return clipped || `${fallbackTime}-note`;
}

export function resolveCaptureLockDir(stateFile: string): string {
  const named = isNamedBotStateLayout(stateFile);
  if (named) return resolve(named.wandaHome, "state", "locks");
  return resolve(dirname(stateFile), "locks");
}

function renderNoteMarkdown(args: KnowledgeCaptureInput, isoLocal: string): string {
  const fm: string[] = ["---"];
  if (args.title) fm.push(`title: ${JSON.stringify(args.title)}`);
  fm.push(`captured: ${JSON.stringify(isoLocal)}`);
  if (args.source) fm.push(`source: ${JSON.stringify(args.source)}`);
  if (args.tags?.length) fm.push(`tags: [${args.tags.map(t => JSON.stringify(t)).join(", ")}]`);
  fm.push("---", "");
  const parts = [...fm];
  if (args.title && !args.content.startsWith("# ")) parts.push(`# ${args.title}`, "");
  parts.push(args.content, "");
  return parts.join("\n");
}

function renderAppendSection(args: KnowledgeCaptureInput, timeStr: string): string {
  const lines: string[] = [`## ${timeStr}${args.title ? ` ${args.title}` : ""}`];
  const meta: string[] = [];
  if (args.source) meta.push(`Source: ${args.source}`);
  if (args.tags?.length) meta.push(`Tags: ${args.tags.map(t => `#${t}`).join(" ")}`);
  if (meta.length) lines.push(meta.join(" · "));
  lines.push("", args.content, "");
  return lines.join("\n");
}

function renderDailyHeader(dateStr: string): string {
  return [
    "---",
    `title: ${JSON.stringify(`${dateStr} Captures`)}`,
    `date: ${JSON.stringify(dateStr)}`,
    `tags: ["inbox", "capture"]`,
    "---",
    "",
    `# ${dateStr} Captures`,
    "",
  ].join("\n");
}

export function knowledgeCapture(options: KnowledgeCaptureOptions, input: unknown): KnowledgeCaptureResult {
  if (!options.knowledgeRoot) return failure("unavailable", "Knowledge capture unavailable or disabled.");
  const args = schema.safeParse(input).data;
  if (!args) return failure("invalid_input", "Invalid knowledge capture arguments.");
  if ([args.title, args.source, args.content, ...(args.tags ?? [])].some(s => s && containsHighRiskSecret(s)))
    return failure("sensitive_content", "Capture rejected: remove credentials before saving.");
  try {
    const ctx = openKnowledgeContext(options), inbox = probeInbox(ctx, options.stateFile, options.knowledgeInbox);
    if (!inbox) return failure("unavailable", "Unsafe inbox path.");
    const { absPath, path, source } = inbox;
    mkdirSync(absPath, { recursive: true, mode: 0o700 });
    ctx.check(absPath, true);
    const { mode } = args, inboxSource = source === "default" ? "created_default" : source;
    const done = (file: string, bytes: number, created: boolean): KnowledgeCaptureResult =>
      ({ kind: "ok", path: relative(ctx.root, file), mode, created, inbox: path, inboxSource, bytes });
    const now = typeof options.now === "function" ? options.now() : options.now ?? new Date();
    const { dateStr, timeStr, compactTime, isoLocal } = localTimestamp(now);
    // A note called "captures" and the daily append may target the same path across profiles.
    const key = hash("inbox:" + absPath).slice(0, 16);
    const lock = acquireLock(resolve(resolveCaptureLockDir(options.stateFile), "capture-" + key + ".lock"));
    try {
      if (mode === "note") {
        const slug = buildSlug(args.title, args.content, compactTime), data = Buffer.from(renderNoteMarkdown(args, isoLocal));
        for (let n = 1; n <= limits.maxCollisions; n++) {
          const file = resolve(absPath, dateStr + "-" + slug + (n > 1 ? "-" + n : "") + ".md");
          if (ctx.blocked(file)) break;
          let fd;
          try { fd = openSync(file, "wx", 0o600); }
          catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") continue; throw e; }
          let written = false;
          try {
            try {
              writeFileSync(fd, data);
              written = true;
              fsyncSync(fd);
            } finally { closeSync(fd); }
          } catch (error) {
            // A late close error has the same retry risk as a failed sync.
            if (written) return { kind: "error", error: "uncertain", stopRetry: true,
              message: "Note was written but durability is uncertain. Check the file before retrying." };
            unlinkSync(file);
            throw error;
          }
          return done(file, data.length, true);
        }
        return failure("conflict", "Use a distinct note title.");
      }
      const file = resolve(absPath, dateStr + "-captures.md");
      if (ctx.blocked(file)) return failure("unavailable", "Unsafe daily capture path.");
      const stat = optionalStat(file);
      const loaded = stat && readNote(ctx, file, limits.maxAppendFileBytes);
      if (loaded && loaded.kind !== "ok") return failure("unavailable", "Daily capture file could not be read safely.");
      const old = loaded?.value.raw ?? renderDailyHeader(dateStr);
      const data = Buffer.from(old + (old.endsWith("\n\n") ? "" : old.endsWith("\n") ? "\n" : "\n\n") + renderAppendSection(args, timeStr));
      if (data.length > limits.maxAppendFileBytes) return failure("budget", "Daily capture file is full; use note mode.");
      const written = writeFileAtomic(file, data, { expectedStat: stat ?? null, maxBytes: limits.maxAppendFileBytes });
      if (written.uncertain) return { kind: "error", error: "uncertain", stopRetry: true,
        message: "Daily capture was replaced but durability is uncertain. Check the file before retrying." };
      return done(file, data.length, !stat);
    } finally { lock.release(); }
  } catch (e) {
    return e instanceof LockError ? failure("lock_timeout", "Knowledge capture lock unavailable; retry later.") :
      failure("unavailable", "Knowledge capture could not safely write to the inbox.");
  }
}
