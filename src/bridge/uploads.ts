import { lstatSync, realpathSync } from "node:fs";
import { opendir, lstat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../core/safe-fs.js";
import { UiError, UiErrorCode } from "../i18n.js";

export const UPLOAD_FAILED = UiErrorCode.UploadFailed;
export const DEFAULT_UPLOAD_DIR_NAME = ".telegram-uploads";
export const CORE_UPLOAD_DIR_NAME = ".wanda-uploads";
export const ALLOWED_UPLOAD_DIR_NAMES = [DEFAULT_UPLOAD_DIR_NAME, CORE_UPLOAD_DIR_NAME] as const;
export type UploadDirName = typeof ALLOWED_UPLOAD_DIR_NAMES[number];
const ALLOWED_UPLOAD_DIRS: ReadonlySet<string> = new Set(ALLOWED_UPLOAD_DIR_NAMES);
export function sanitizeFilename(name: string): string {
  const normalized = name.normalize("NFKC");
  const dot = normalized.lastIndexOf(".");
  const ext = dot > 0 && /^\.[A-Za-z0-9]{1,16}$/.test(normalized.slice(dot)) ? normalized.slice(dot) : "";
  const stem = normalized.slice(0, normalized.length - ext.length)
    .replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_").replace(/^[._-]+/, "")
    .slice(0, 100 - ext.length) || "document";
  // A dot left by splitting or truncation must not form ".." on reassembly.
  return ext ? stem.replace(/\.$/, "_") + ext : stem;
}

const sweeping = new Set<string>();
async function sweepUploads(directory: string) {
  if (sweeping.has(directory)) return;
  sweeping.add(directory);
  try {
    const cutoff = Date.now() - 24 * 60 * 60_000;
    if (!(await lstat(directory)).isDirectory()) return;
    for await (const entry of await opendir(directory)) {
      // Only our generated names, never user files, links or subdirectories.
      const match = /^([1-9]\d{12})-[a-f0-9]{8}-([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(entry.name);
      if (!entry.isFile() || !match || Number(match[1]) >= cutoff || sanitizeFilename(match[2]!) !== match[2]) continue;
      try {
        const file = resolve(directory, entry.name), stat = await lstat(file);
        if (stat.isFile() && stat.nlink === 1 && stat.mtimeMs < cutoff) await unlink(file);
      } catch { /* Already removed or inaccessible. */ }
    }
  } finally { sweeping.delete(directory); }
}

export function saveUpload(cwd: string, name: string, data: Buffer, dirName: UploadDirName = DEFAULT_UPLOAD_DIR_NAME): string {
  try {
    if (typeof dirName !== "string" || !ALLOWED_UPLOAD_DIRS.has(dirName)) throw new Error();
    if (!lstatSync(cwd).isDirectory()) throw new Error();
    const directory = resolve(realpathSync(cwd), dirName);
    const file = resolve(directory, Date.now() + "-" + randomBytes(4).toString("hex") + "-" + sanitizeFilename(name));
    writeFileAtomic(file, data, { expectedStat: null });
    void sweepUploads(directory).catch(() => { /* Cleanup must not fail a completed upload. */ });
    return file;
  } catch { throw new UiError(UPLOAD_FAILED); }
}
