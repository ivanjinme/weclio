import type { Stats } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../core/safe-fs.js";
import { CommitUncertainError, optionalStat, readSafeUtf8Snapshot, sameNode, snapshotDirChain, verifyDirChain, type DirChainEntry } from "./safe-io.js";

export function fail(): never { throw new Error("unsafe_cron_file"); }
// Snapshot the entire parent chain, including lexical symlink ancestors (e.g. macOS /var).
export function directories(path: string): DirChainEntry[] {
  return snapshotDirChain(dirname(path), fail);
}
export function verifyDirectories(dirs: DirChainEntry[]): void {
  verifyDirChain(dirs, fail);
}
export function readSafe(path: string, limit: number): { data: Buffer; stat: Stats } {
  const dirs = directories(path);
  // Returns the post-read verified fstat (identical to pre-read stat when unchanged); preserves ENOENT if missing.
  const snap = readSafeUtf8Snapshot(path, limit, () => verifyDirectories(dirs), fail, { allowMissing: false });
  if (!snap) fail();
  return { data: snap.data, stat: snap.stat };
}
// Optional validated snapshot closes the gap between schema validation and atomicWrite.
// { stat: undefined } explicitly means the destination was absent when validated.
export function writePrivateJson(path: string, data: string, expected?: { stat?: Stats }): void {
  const before = expected ? expected.stat : optionalStat(path);
  publish(path, data, before, true);
}

export function atomicWrite(path: string, data: string, dirs: DirChainEntry[], before?: Stats, _directoryFd?: number): void {
  verifyDirectories(dirs);
  publish(path, data, before, false);
}

function publish(path: string, data: string, before: Stats | undefined, privateDirectory: boolean) {
  const result = writeFileAtomic(path, data, {
    expectedStat: before ?? null, privateDirectory,
    beforePublish() {
      // Legacy cron stores also fence in-place edits with a restored mtime.
      const now = optionalStat(path);
      if (before && (!now || !sameNode(before, now) || before.ctimeMs !== now.ctimeMs)) fail();
    },
  });
  if (result.uncertain) throw new CommitUncertainError();
}
