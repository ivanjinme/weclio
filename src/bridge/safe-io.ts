import fs, { type Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  acquireLock, BinaryFileError, FilePolicyError, FileReadLimitError, isMissing, LockError,
  optionalStat, readBoundedFile, sameNode,
} from "../core/safe-fs.js";
export { BinaryFileError, closeQuietly, FileReadLimitError, isMissing, optionalStat, readFdBounded, sameNode } from "../core/safe-fs.js";

export interface DirChainEntry {
  path: string;
  canonical: string;
  stat: Stats;
}

/** Snapshot the entire parent chain from `directory` to root, allowing lexical symlink ancestors (e.g. macOS `/var`)
 * while requiring `directory` itself to be a real, non-symlink directory. */
export function snapshotDirChain(
  directory: string,
  fail: () => never,
  options: { allowMissingAncestors?: boolean; io?: Pick<typeof fs, "lstatSync" | "realpathSync"> } = {},
): DirChainEntry[] {
  const io = options.io ?? fs;
  const dirs: DirChainEntry[] = [];
  for (let p = directory;; p = dirname(p)) {
    let stat: Stats;
    try { stat = io.lstatSync(p); }
    catch (error) {
      if (options.allowMissingAncestors && isMissing(error)) {
        if (dirname(p) === p) break;
        continue;
      }
      throw error;
    }
    const ok = p === directory ? stat.isDirectory() && !stat.isSymbolicLink() : stat.isDirectory() || stat.isSymbolicLink();
    if (!ok) fail();
    dirs.push({ path: p, canonical: String(io.realpathSync(p)), stat });
    if (dirname(p) === p) break;
  }
  return dirs;
}

export function verifyDirChain(
  dirs: readonly DirChainEntry[],
  fail: () => never,
  io: Pick<typeof fs, "lstatSync" | "realpathSync"> = fs,
): void {
  for (const d of dirs) {
    if (!sameNode(io.lstatSync(d.path), d.stat) || String(io.realpathSync(d.path)) !== d.canonical) fail();
  }
}

export interface SafeReadSnapshot {
  data: Buffer;
  stat: Stats;
  text: string;
}

/** Bounded, no-follow UTF-8 file read with before/after inode, mtime/ctime, and parent verification.
 * Returns `undefined` when the target file does not exist (ENOENT); throws via `fail()` on any safety violation. */
export function readSafeUtf8Snapshot(
  path: string,
  limit: number,
  verify: () => void,
  fail: () => never,
  options: {
    requireReadableMode?: boolean;
    checkCanonical?: boolean;
    ignoreBOM?: boolean;
    rejectEmpty?: boolean;
    onEmpty?: () => never;
    allowMissing?: boolean;
    io?: Pick<typeof fs, "lstatSync" | "openSync" | "fstatSync" | "readSync" | "closeSync" | "realpathSync">;
  } = {},
): SafeReadSnapshot | undefined {
  const io = options.io ?? fs;
  verify();
  if (options.allowMissing !== false && !optionalStat(path, io)) return undefined;
  try {
    const { data, stat, canonical } = readBoundedFile(path, limit, { io, noFollow: true, singleLink: true, rejectBinary: true });
    if (options.rejectEmpty && !data.length) (options.onEmpty ?? fail)();
    verify();
    const current = io.lstatSync(path);
    if ((options.checkCanonical && canonical !== path) || !sameNode(current, stat) || current.nlink !== 1 ||
        (options.requireReadableMode && !(current.mode & 0o444)) || data.length !== stat.size ||
        stat.size !== current.size || stat.mtimeMs !== current.mtimeMs || stat.ctimeMs !== current.ctimeMs) fail();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: options.ignoreBOM }).decode(data);
    return { data, stat, text };
  } catch (error) {
    if (error instanceof FilePolicyError || error instanceof BinaryFileError || error instanceof FileReadLimitError) fail();
    throw error;
  }
}

export interface ExclusiveLockHandle {
  verify(): void;
  release(): void;
}

/** Legacy callers can still supply their payload, contention timeout and error vocabulary. */
export function acquireExclusiveLock(
  path: string, verifyParent: () => void,
  options: { busy: () => never; fail: () => never; waitMs?: number; payload?: string | (() => string) },
): ExclusiveLockHandle {
  const deadline = performance.now() + (options.waitMs ?? 0);
  while (true) {
    verifyParent();
    try {
      const lock = acquireLock(path, { payload: options.payload });
      return {
        verify() { verifyParent(); try { lock.verify(); } catch { options.fail(); } },
        release: lock.release,
      };
    } catch (error) {
      if (!(error instanceof LockError)) throw error;
      if (error.reason === "unsafe") options.fail();
      if (performance.now() >= deadline) options.busy();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
