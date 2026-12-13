import { constants, mkdirSync, lstatSync, realpathSync, openSync, writeFileSync, fchmodSync, fstatSync, closeSync, unlinkSync, type Stats } from "node:fs";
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
