import fs, { type Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  acquireLock, BinaryFileError, closeQuietly, FilePolicyError, FileReadLimitError, isMissing, LockError,
  optionalStat, readBoundedFile, readFdBounded, sameNode, writeFileAtomic,
} from "../core/safe-fs.js";
export { BinaryFileError, closeQuietly, FileReadLimitError, fsyncDirectory, isMissing, optionalStat, readFdBounded, sameNode } from "../core/safe-fs.js";

/** The replacement is visible; callers must keep the new snapshot but stop authorizing writes. */
export class CommitUncertainError extends Error {
  constructor() { super("state_commit_uncertain"); }
}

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

/** Identity alone cannot detect in-place substitution of an exclusive temporary file. */
export function verifyStagedFile(
  path: string,
  own: Stats,
  expected: Buffer,
  limit: number,
  fail: () => never,
): void {
  let reader: number | undefined;
  try {
    reader = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(reader);
    if (!before.isFile() || before.nlink !== 1 || !sameNode(before, own)) fail();
    const data = readFdBounded(reader, limit), after = fs.fstatSync(reader), current = fs.lstatSync(path);
    if (!data.equals(expected) || after.nlink !== 1 || before.size !== data.length ||
      after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      !current.isFile() || current.nlink !== 1 || !sameNode(current, own) ||
      current.size !== after.size || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs) fail();
  } finally {
    closeQuietly(reader);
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

export interface FileSnapshot {
  data?: Buffer;
  stat?: Stats;
}

export interface PrivateStateFilesOptions {
  directory: string;
  create?: boolean;
  fail: (code?: string) => never;
  assertDirectorySafe: (realDir: string) => void;
}

/** Shared private, bounded, optimistic atomic JSON state I/O + cooperative locking. */
export class PrivateStateFiles {
  private uncertain = false;
  private snapshots = new Map<string, FileSnapshot>();
  private dirs: DirChainEntry[] = [];
  readonly directory: string;
  private fail: (code?: string) => never;
  private assertDirectorySafe: (realDir: string) => void;

  constructor(options: PrivateStateFilesOptions) {
    this.directory = options.directory;
    this.fail = options.fail;
    this.assertDirectorySafe = options.assertDirectorySafe;
    this.assertDirectorySafe(this.directory);
    if (options.create) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!optionalStat(this.directory)) return;
    this.dirs = snapshotDirChain(this.directory, () => this.fail());
  }

  verify(): void {
    if (!this.dirs.length) {
      if (optionalStat(this.directory)) this.fail();
      return;
    }
    verifyDirChain(this.dirs, () => this.fail());
    this.assertDirectorySafe(fs.realpathSync(this.directory));
  }

  readSnapshot(name: string, maxBytes: number): FileSnapshot {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) this.fail();
    const path = resolve(this.directory, name);
    const snap = readSafeUtf8Snapshot(path, maxBytes, () => this.verify(), () => this.fail(), { requireReadableMode: true });
    return snap ? { data: snap.data, stat: snap.stat } : {};
  }

  load(name: string, maxBytes: number): unknown | undefined {
    const snapshot = this.readSnapshot(name, maxBytes);
    this.snapshots.set(name, snapshot);
    return snapshot.data === undefined ? undefined : JSON.parse(snapshot.data.toString("utf8"));
  }

  assertUnchanged(name: string, maxBytes: number): void {
    const before = this.snapshots.get(name);
    if (!before) this.fail();
    const current = this.readSnapshot(name, maxBytes);
    if (before.data
      ? !current.data || !current.stat || !sameNode(before.stat!, current.stat) || !before.data.equals(current.data)
      : current.data !== undefined) {
      this.fail();
    }
  }

  save(
    name: string,
    value: unknown,
    options: { maxBytes: number; budgetCode: string; verifyStaged?: boolean; verifySaved?: boolean },
  ): void {
    if (this.uncertain) throw new CommitUncertainError();
    if (!this.dirs.length || !this.snapshots.has(name) || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) this.fail();
    const data = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(data, "utf8") > options.maxBytes) this.fail(options.budgetCode);
    const expected = Buffer.from(data);
    const path = resolve(this.directory, name);
    const result = writeFileAtomic(path, data, {
      expectedStat: this.snapshots.get(name)!.stat ?? null,
      beforePublish: (temp, stat) => {
        this.assertUnchanged(name, options.maxBytes);
        // Only the unmigrated proposal protocol requests staged verification.
        if (options.verifyStaged) verifyStagedFile(temp, stat, expected, options.maxBytes, () => this.fail());
      },
    });
    this.snapshots.set(name, { data: expected, stat: result.stat });
    this.uncertain = true;
    if (result.uncertain) throw new CommitUncertainError();
    if (options.verifySaved) this.assertUnchanged(name, options.maxBytes);
    this.uncertain = false;
  }

  lock(lockName: string, busyCode = "busy", payload?: string | (() => string)): ExclusiveLockHandle {
    if (!this.dirs.length) this.fail();
    const path = resolve(this.directory, lockName);
    return acquireExclusiveLock(path, () => this.verify(), {
      busy: () => this.fail(busyCode),
      fail: () => this.fail(),
      payload,
    });
  }
}
