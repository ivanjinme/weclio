import { lstatSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionInfo } from "../types.js";

type StatPath = (path: string) => { isDirectory(): boolean };

/** Normalize ACP session summaries only; never rewrite persistence or history. */
export function normalizeSessionCwd(
  cwd: string,
  fs: { lstat: StatPath; stat: StatPath } = { lstat: lstatSync, stat: statSync },
): string {
  if (/%(?:2f|5c|00)|\0/i.test(cwd) ||
      cwd.split("/").some(p => /%2e/i.test(p) && /^\.\.?$/.test(p.replace(/%2e/gi, ".")))) return cwd;
  if (/^file:/i.test(cwd)) {
    if (!/^file:(?:\/(?!\/)|\/\/(?:localhost)?\/)/i.test(cwd) || /[\\?#\x00-\x20]/.test(cwd)) return cwd;
    try { return fileURLToPath(cwd); } catch { return cwd; }
  }
  if (!isAbsolute(cwd) || !cwd.includes("%")) return cwd;
  let decoded;
  try { decoded = decodeURIComponent(cwd); } catch { return cwd; }
  // Prefer literal entries, even dangling symlinks. Only ENOENT permits guessing.
  try { fs.lstat(cwd); return cwd; }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return cwd; }
  try { return fs.stat(decoded).isDirectory() ? decoded : cwd; } catch { return cwd; }
}

/** Cache only within one event: later lists must observe filesystem changes. */
export function normalizeSessionCwds(
  sessions: readonly SessionInfo[],
  normalize: (cwd: string) => string = normalizeSessionCwd,
): SessionInfo[] {
  const cache = new Map<string, string>();
  return sessions.map((session) => {
    if (typeof session.cwd !== "string" || !session.cwd.trim()) return { ...session };
    let cwd = cache.get(session.cwd);
    if (cwd === undefined) {
      cwd = normalize(session.cwd);
      cache.set(session.cwd, cwd);
    }
    return { ...session, cwd };
  });
}
