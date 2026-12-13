import { chmodSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { transcript } from "../transcript.js";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { SessionInfo } from "../types.js";
import { redact } from "../../logger.js";
import { optionalStat } from "../../core/safe-fs.js";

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
interface Scanned { file: string; info: SessionInfo }
function inspect(file: string): Scanned | undefined {
  try {
    const { head: data, stat } = transcript(file, MAX_SESSION_SCAN_BYTES);
    const length = data.length, firstLf = data.indexOf(10);
    if (firstLf < 0 || firstLf > MAX_SESSION_HEADER_BYTES) return;
    const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const header = headerSchema.parse(JSON.parse(decode(data.subarray(0, firstLf))));
    let name: string | undefined, excerpt: string | undefined, start = firstLf + 1;
    // Do not parse a cut-off last line. Real session transcripts may be arbitrarily large.
    for (let lines = 0; lines < 128 && start < length; lines++) {
      const lf = data.indexOf(10, start);
      if (lf < 0) {
        if (length === stat.size) return; // Incomplete trailing JSONL in the inspected prefix is corrupt.
        break;
      }
      const entry: unknown = JSON.parse(decode(data.subarray(start, lf))); start = lf + 1;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const e = entry as Record<string, unknown>;
      if (e.type === "session_info" && typeof e.name === "string") name = e.name;
      if (!excerpt && e.type === "message" && e.message && typeof e.message === "object") {
        const m = e.message as { role?: unknown; content?: unknown };
        if (m.role === "user") {
          if (typeof m.content === "string") excerpt = m.content;
          else if (Array.isArray(m.content)) excerpt = m.content.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join(" ");
        }
      }
    }
    const title = redact(name || excerpt || "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120);
    return { file, info: { sessionId: header.id, cwd: header.cwd, ...(title ? { title } : {}), updatedAt: stat.mtime.toISOString() } };
  } catch { return undefined; }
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
  return all.filter(({ info }) => counts.get(info.sessionId) === 1 && (!cwd || resolve(info.cwd!) === resolve(cwd))).map(s => s.info);
}
export function findPiSessionFile(sessionDir: string, sessionId: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const matches = scan(sessionDir).filter(s => s.info.sessionId === sessionId);
  return matches.length === 1 ? matches[0]!.file : undefined;
}
