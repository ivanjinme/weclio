import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { transcript } from "../transcript.js";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { SessionInfo } from "../types.js";
import { redact } from "../../logger.js";
import { canonicalPath } from "../../core/paths.js";
import { isPlainObject } from "../../core/values.js";
import { optionalStat, sameNode, writeFileAtomic } from "../../core/safe-fs.js";

export const MAX_SESSION_HEADER_BYTES = 64 * 1024;
export const MAX_SESSION_SCAN_BYTES = 256 * 1024;
const headerSchema = z.object({ type: z.literal("session"), version: z.number().int().positive().optional(),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), timestamp: z.string().refine(s => Number.isFinite(Date.parse(s))),
  cwd: z.string().refine(s => isAbsolute(s) && !/[\p{Cc}\p{Cf}]/u.test(s)),
});
export const piSessionDirectory = (stateFile: string): string => resolve(dirname(stateFile), "pi-sessions");
function fail(): never { throw new Error("unsafe_pi_sessions"); }
export function ensurePiSessionDirectory(stateFile: string): string {
  const path = piSessionDirectory(stateFile);
  let existing = path;
  while (!optionalStat(existing)) existing = dirname(existing);
  if (realpathSync(existing) !== existing) fail();
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync(path) !== path) fail();
  chmodSync(path, 0o700);
  return path;
}
// Pi initializes an existing empty file immediately, even before the first prompt.
export function createPiSessionSeed(sessionDir: string): string {
  if (realpathSync(sessionDir) !== sessionDir) fail();
  const file = resolve(sessionDir, `${Date.now()}_${randomUUID()}.jsonl`);
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  return file;
}
export interface PiSession {
  file: string; hasMessage: boolean; unconfirmed?: boolean;
  model?: { provider: string; modelId: string }; thinkingLevel?: string;
}
interface Scanned extends PiSession { info: SessionInfo & { cwd: string }; unconfirmed: boolean }
function inspect(file: string, confirmEmpty = false): Scanned | undefined {
  try {
    const { head: data, stat } = transcript(file, MAX_SESSION_SCAN_BYTES);
    const length = data.length, firstLf = data.indexOf(10);
    if (firstLf < 0 || firstLf > MAX_SESSION_HEADER_BYTES) return;
    const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const header = headerSchema.parse(JSON.parse(decode(data.subarray(0, firstLf))));
    const session: PiSession = { file, hasMessage: false };
    let name: string | undefined, excerpt: string | undefined, start = firstLf + 1;
    // Do not parse a cut-off last line. Real session transcripts may be arbitrarily large.
    const lineLimit = confirmEmpty ? Infinity : 128;
    for (let lines = 0; lines < lineLimit && start < length; lines++) {
      const lf = data.indexOf(10, start);
      if (lf < 0) {
        if (length === stat.size) return; // Incomplete trailing JSONL in the inspected prefix is corrupt.
        break;
      }
      const e: unknown = JSON.parse(decode(data.subarray(start, lf))); start = lf + 1;
      if (!isPlainObject(e)) return;
      if (e.type === "session_info" && typeof e.name === "string") name = e.name;
      if (e.type === "model_change" && typeof e.provider === "string" && typeof e.modelId === "string")
        session.model = { provider: e.provider, modelId: e.modelId };
      if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string") session.thinkingLevel = e.thinkingLevel;
      if (e.type !== "message") continue;
      session.hasMessage = true;
      if (confirmEmpty) break;
      if (!excerpt && e.message && typeof e.message === "object") {
        const m = e.message as { role?: unknown; content?: unknown };
        if (m.role === "user") {
          if (typeof m.content === "string") excerpt = m.content;
          else if (Array.isArray(m.content)) excerpt = m.content.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join(" ");
        }
      }
    }
    const title = redact(name || excerpt || "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120);
    // A bounded prefix cannot prove that an unscanned tail contains no messages.
    return { ...session, unconfirmed: !session.hasMessage && start < stat.size,
      info: { sessionId: header.id, cwd: header.cwd, ...(title ? { title } : {}), updatedAt: stat.mtime.toISOString() } };
  } catch { return undefined; }
}
function normalizedCwd(cwd: string): string {
  try { return canonicalPath(cwd); } catch { return resolve(cwd); }
}
export function validPiSessionSeed(file: string, sessionId: string, cwd: string): boolean {
  const session = inspect(file);
  return session?.info.sessionId === sessionId && normalizedCwd(session.info.cwd) === normalizedCwd(cwd);
}
function scan(sessionDir: string): Scanned[] {
  try {
    if (realpathSync(sessionDir) !== sessionDir) return [];
    const results: Scanned[] = [];
    // Flat directory: never descend into symlinks or another engine's sessions.
    for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const item = inspect(resolve(sessionDir, entry.name)); if (item) results.push(item);
    }
    return results.sort((a, b) => b.info.updatedAt!.localeCompare(a.info.updatedAt!));
  } catch { return []; }
}
export function listPiSessions(sessionDir: string, cwd?: string): SessionInfo[] {
  const all = scan(sessionDir), counts = new Map<string, number>();
  for (const { info } of all) counts.set(info.sessionId, (counts.get(info.sessionId) ?? 0) + 1);
  const target = cwd && normalizedCwd(cwd);
  return all.filter(({ info, hasMessage, unconfirmed }) => (hasMessage || unconfirmed) && counts.get(info.sessionId) === 1 &&
    (!target || normalizedCwd(info.cwd) === target)).map(s => s.info);
}
export function findPiSession(sessionDir: string, sessionId: string, cwd?: string): PiSession | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const matches = scan(sessionDir).filter(s => s.info.sessionId === sessionId);
  const [match] = matches;
  if (!match || matches.length !== 1) return;
  if (cwd !== undefined && normalizedCwd(match.info.cwd) !== normalizedCwd(cwd)) return;
  // Only the unique restore target may need more than 128 lines. Large first-turn messages
  // (e.g. inline images > 256 KiB) stay restorable and are verified via Pi's messageCount.
  const verified = match.unconfirmed ? inspect(match.file, true) : match;
  if (!verified) return;
  const { info, unconfirmed, ...session } = verified;
  if (info.sessionId !== sessionId || info.cwd !== match.info.cwd) return;
  return unconfirmed ? { ...session, unconfirmed: true } : session;
}
export function findPiSessionFile(sessionDir: string, sessionId: string, cwd?: string): string | undefined {
  return findPiSession(sessionDir, sessionId, cwd)?.file;
}

// Pi appends defaults even on a failed handshake. Don't let a retry adopt them.
export function captureEmptyPiSession(file: string) {
  const before = transcript(file, MAX_SESSION_SCAN_BYTES);
  if (before.head.length !== before.stat.size || before.head.at(-1) !== 10) fail();
  return (): boolean => {
    try {
      const { head, stat } = transcript(file, MAX_SESSION_SCAN_BYTES);
      if (!sameNode(stat, before.stat) || stat.size !== head.length ||
          !head.subarray(0, before.stat.size).equals(before.head)) return false;
      if (stat.size === before.stat.size) return true;
      const suffix = new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(before.stat.size));
      if (!suffix.endsWith("\n") || !suffix.slice(0, -1).split("\n").every(line => {
        const entry: unknown = JSON.parse(line);
        return isPlainObject(entry) && entry.type !== "message";
      })) return false;
      writeFileAtomic(file, before.head, { expectedStat: stat });
      return true;
    } catch { return false; }
  };
}
