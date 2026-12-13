import { constants, mkdirSync, opendirSync, lstatSync, realpathSync, openSync, writeFileSync, fchmodSync, fstatSync, closeSync, unlinkSync, type Stats } from "node:fs";
import { resolve, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { sameNode } from "./safe-io.js";
import { within } from "../path-utils.js";

import { UiError, UiErrorCode } from "../i18n.js";

export const UPLOAD_FAILED = UiErrorCode.UploadFailed;
export function sanitizeFilename(name: string): string {
  const clean = name.normalize("NFKC").replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_")
    .replace(/^[._-]+/, "").slice(0, 100);
  return clean || "document";
}
function directories(path: string) {
  const dirs: Array<{ path: string; canonical: string; stat: Stats }> = [];
  for (let p = resolve(path);; p = dirname(p)) {
    const stat = lstatSync(p), canonical = realpathSync(p);
    if ((!stat.isDirectory() && !stat.isSymbolicLink()) || (!dirs.length && stat.isSymbolicLink())) throw new Error();
    dirs.push({ path: p, canonical, stat });
    if (dirname(p) === p) break;
  }
  return dirs;
}
function verifyDirectories(dirs: ReturnType<typeof directories>): void {
  for (const d of dirs) {
    const stat = lstatSync(d.path);
    if (stat.dev !== d.stat.dev || stat.ino !== d.stat.ino || realpathSync(d.path) !== d.canonical) throw new Error();
  }
}
const UPLOAD_TTL_MS = 7 * 24 * 60 * 60_000;
const lastSweep = new Map<string, number>();

function sweepUploads(directory: string, dirs: ReturnType<typeof directories>): void {
  const now = Date.now(), cutoff = now - UPLOAD_TTL_MS;
  const last = lastSweep.get(directory);
  if (last !== undefined && now >= last && now - last < 3600_000) return;
  lastSweep.set(directory, now);
  if (lastSweep.size > 128) lastSweep.delete(lastSweep.keys().next().value!);
  verifyDirectories(dirs);
  const entries = opendirSync(directory);
  try {
    // Bound synchronous work on the upload path, even in a user-populated directory.
    for (let i = 0; i < 1024; i++) {
      const entry = entries.readSync();
      if (!entry) break;
      const match = /^([1-9]\d{12})-[a-f0-9]{8}-([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(entry.name);
      if (!match || Number(match[1]) >= cutoff || sanitizeFilename(match[2]!) !== match[2]) continue;
      const path = resolve(directory, entry.name);
      verifyDirectories(dirs);
      const before = lstatSync(path);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.mtimeMs >= cutoff) continue;
      verifyDirectories(dirs);
      const current = lstatSync(path);
      if (sameNode(before, current) && current.isFile() && !current.isSymbolicLink() && current.nlink === 1 &&
        current.mtimeMs === before.mtimeMs && current.ctimeMs === before.ctimeMs) unlinkSync(path);
    }
  } finally { entries.closeSync(); }
}

export function saveUpload(cwd: string, name: string, data: Buffer): string {
  let fd: number | undefined, created: string | undefined, dirs: ReturnType<typeof directories> | undefined;
  try {
    const cwdDirs = directories(cwd), root = realpathSync(cwd), directory = resolve(root, ".telegram-uploads");
    verifyDirectories(cwdDirs);
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    verifyDirectories(cwdDirs);
    dirs = [...cwdDirs, ...directories(directory)];
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) throw new Error();
    const file = resolve(directory, Date.now() + "-" + randomBytes(4).toString("hex") + "-" + sanitizeFilename(name));
    if (!within(file, directory) || dirname(file) !== directory) throw new Error();
    verifyDirectories(dirs);
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = file;
    const verify = () => {
      verifyDirectories(dirs!);
      const opened = fstatSync(fd!), current = lstatSync(file);
      if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || opened.nlink !== 1 || current.nlink !== 1 ||
        opened.dev !== current.dev || opened.ino !== current.ino) throw new Error();
    };
    verify(); fchmodSync(fd, 0o600); verify();
    writeFileSync(fd, data);
    verify();
    closeSync(fd); fd = undefined;
    created = undefined;
    try { sweepUploads(directory, dirs); } catch { /* Cleanup must not fail a completed upload. */ }
    return file;
  } catch {
    if (created && dirs && fd !== undefined) {
      try {
        verifyDirectories(dirs);
        const stat = lstatSync(created);
        if (stat.isFile() && stat.nlink === 1 && sameNode(stat, fstatSync(fd))) unlinkSync(created);
      } catch { /* Never unlink a replacement. */ }
    }
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    throw new UiError(UPLOAD_FAILED);
  }
}
