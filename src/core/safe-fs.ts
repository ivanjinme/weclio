import fs, { constants as C, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "./paths.js";
import { captureProcessFingerprint, getOwnProcessFingerprint, type ProcessFingerprint } from "./process-fingerprint.js";

type ReadIO = Pick<typeof fs, "lstatSync" | "realpathSync" | "openSync" | "closeSync" | "fstatSync" | "readSync">;
export type FileIO = ReadIO & Pick<typeof fs, "mkdirSync" | "writeFileSync" | "fsyncSync" | "fchmodSync" | "renameSync" | "unlinkSync">;
const exclusive = C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW;
export class FileReadLimitError extends Error {
  constructor() { super("file_read_limit"); }
}
export class BinaryFileError extends Error {
  constructor(readonly bytesRead: number) { super("binary_file"); }
}

/** Never trust fstat.size: a file can grow in place after it was checked. */
export function readFdBounded(
  fd: number,
  limit: number,
  options: { rejectBinary?: boolean; io?: Pick<typeof fs, "readSync"> } = {},
): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new FileReadLimitError();
  const io = options.io ?? fs;
  const chunks: Buffer[] = [];
  let length = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - length));
    const count = io.readSync(fd, chunk, 0, chunk.length, null);
    if (!count) return Buffer.concat(chunks, length);
    length += count;
    if (length > limit) throw new FileReadLimitError();
    if (options.rejectBinary && chunk.subarray(0, count).includes(0)) throw new BinaryFileError(length);
    chunks.push(chunk.subarray(0, count));
  }
}

export const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
export const sameNode = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

export function optionalStat(path: string, io: Pick<typeof fs, "lstatSync"> = fs): Stats | undefined {
  try { return io.lstatSync(path); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

export function closeQuietly(fd?: number, io: Pick<typeof fs, "closeSync"> = fs): void {
  if (fd !== undefined) {
    try { io.closeSync(fd); } catch { /* Suppress native diagnostics. */ }
  }
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);

/** Sync a directory entry table to disk. Degrades for unsupported-dir-fsync errno codes;
 * when `bestEffort` is false (default), propagates real I/O/permission failures via `onError` (or rethrows). */
export function fsyncDirectory(
  dir: string | number,
  options: { onError?: () => never; bestEffort?: boolean; io?: Pick<typeof fs, "openSync" | "fsyncSync" | "closeSync"> } = {},
): void {
  const io = options.io ?? fs;
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_DIRECTORY ?? 0);
    if (typeof dir === "number") io.fsyncSync(dir);
    else {
      fd = io.openSync(dir, flags);
      io.fsyncSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (options.bestEffort || (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code))) return;
    if (options.onError) options.onError();
    throw error;
  } finally {
    closeQuietly(fd, io);
  }
}

export class FilePolicyError extends Error {
  constructor(readonly code: "blocked" | "notAllowed" | "notFile") { super(code); }
}

interface ReadOptions {
  allowedRoots?: readonly string[];
  isSensitivePath?: (path: string) => boolean;
  isProtectedStatePath?: (path: string) => boolean;
  rejectBinary?: boolean;
  noFollow?: boolean;
  singleLink?: boolean;
  io?: ReadIO;
}

/** Check the requested name as well as the resolved target. Read only the opened descriptor. */
export function readBoundedFile(path: string, maxBytes: number, options: ReadOptions = {}) {
  const io = options.io ?? fs, raw = resolve(path);
  const before = io.lstatSync(raw);
  if (options.noFollow && before.isSymbolicLink()) throw new FilePolicyError("notAllowed");
  const canonical = io.realpathSync(raw);
  if (options.allowedRoots && !options.allowedRoots.some(root => within(canonical, canonicalPath(root))))
    throw new FilePolicyError("notAllowed");
  for (const name of [raw, canonical]) {
    if (options.isSensitivePath?.(name) || options.isProtectedStatePath?.(name)) throw new FilePolicyError("blocked");
  }
  const target = before.isSymbolicLink() ? io.lstatSync(canonical) : before;
  if (!target.isFile()) throw new FilePolicyError("notFile");
  const fd = io.openSync(canonical, C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
  try {
    const stat = io.fstatSync(fd);
    if (!stat.isFile()) throw new FilePolicyError("notFile");
    if (!(stat.mode & 0o444) || (options.singleLink && stat.nlink !== 1) || !sameNode(target, stat) ||
        io.realpathSync(canonical) !== canonical || !sameNode(io.lstatSync(canonical), stat)) throw new FilePolicyError("notAllowed");
    if (stat.size > maxBytes) throw new FileReadLimitError();
    return { canonical, stat, data: readFdBounded(fd, maxBytes, { io, rejectBinary: options.rejectBinary }) };
  } finally { closeQuietly(fd, io); }
}

interface WriteOptions {
  io?: FileIO;
  maxBytes?: number;
  /** null requires an absent destination. Omission allows replacement. */
  expectedStat?: Pick<Stats, "mtimeMs" | "size" | "ino"> | null;
  privateDirectory?: boolean;
  mode?: 0o600 | 0o644;
  beforePublish?: (temp: string, stat: Stats) => void;
}

export function writeFileAtomic(path: string, data: string | Buffer, options: WriteOptions = {}) {
  const io = options.io ?? fs, dir = dirname(path), expected = options.expectedStat;
  const limit = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(limit) || Buffer.byteLength(data) > limit) throw new FileReadLimitError();
  io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path + ".tmp-" + randomUUID();
  const parent = io.openSync(dir, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW | C.O_NONBLOCK);
  let fd: number | undefined, published = false;
  try {
    if (options.privateDirectory) io.fchmodSync(parent, 0o700);
    fd = io.openSync(temp, exclusive, 0o600);
    if (io.fstatSync(fd).nlink !== 1) throw new FilePolicyError("notAllowed");
    if (options.mode) io.fchmodSync(fd, options.mode);
    io.writeFileSync(fd, data);
    io.fsyncSync(fd);
    const stat = io.fstatSync(fd);
    options.beforePublish?.(temp, stat);
    const current = optionalStat(path, io);
    if (current && (!current.isFile() || current.nlink !== 1)) throw new FilePolicyError("notAllowed");
    if (expected === null && current) throw new Error("file_exists");
    if (expected && (!current || expected.ino !== current.ino || expected.size !== current.size ||
        expected.mtimeMs !== current.mtimeMs)) throw new Error("file_changed");
    io.renameSync(temp, path);
    published = true;
    // A durability warning cannot undo publication. Never invite the caller to roll back.
    let uncertain = false;
    try { fsyncDirectory(parent, { io }); } catch { uncertain = true; }
    return { stat, uncertain };
  } finally {
    if (!published && fd !== undefined) {
      try { if (sameNode(io.fstatSync(fd), io.lstatSync(temp))) io.unlinkSync(temp); } catch { /* best effort */ }
    }
    closeQuietly(fd, io); closeQuietly(parent, io);
  }
}

function checkParent(path: string, io: ReadIO) {
  const parent = optionalStat(dirname(path), io);
  if (parent && !parent.isDirectory()) throw new FilePolicyError("notAllowed");
}

/** Structural schema interface keeps the primitives independent of the validator. */
export class PrivateJsonStore<T> {
  private expected?: Stats | null;
  constructor(readonly path: string, private schema: { parse(input: unknown): T }, private maxBytes: number,
    private options: { io?: FileIO; privateDirectory?: boolean } = {}) {}
  private get io() { return this.options.io ?? fs; }

  read(): T | undefined {
    checkParent(this.path, this.io);
    if (!optionalStat(this.path, this.io)) { this.expected = null; return undefined; }
    const { data, stat } = readBoundedFile(this.path, this.maxBytes, { io: this.io, noFollow: true, singleLink: true, rejectBinary: true });
    const value = this.schema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data)));
    this.expected = stat;
    return value;
  }

  write(value: T, validate?: (text: string) => void) {
    if (this.expected === undefined) this.read();
    const parsed = this.schema.parse(value);
    const text = JSON.stringify(parsed, null, 2) + "\n";
    validate?.(text);
    const result = writeFileAtomic(this.path, text, { maxBytes: this.maxBytes, expectedStat: this.expected,
      io: this.io, privateDirectory: this.options.privateDirectory });
    this.expected = result.stat;
    return { value: parsed, uncertain: result.uncertain };
  }
}

export interface LockOptions {
  fs?: FileIO & Partial<Pick<typeof fs, "linkSync" | "readdirSync" | "rmdirSync">>;
  probe?: (pid: number) => void;
  capture?: (pid: number) => ProcessFingerprint | undefined;
  ownFingerprint?: () => ProcessFingerprint | undefined;
}
export type LockStatus = "missing" | "stale" | "occupied" | "unknown";
export class LockError extends Error {
  constructor(readonly reason: "occupied" | "unsafe") { super("Lock " + reason + "."); }
}

function lockRead(path: string, io: FileIO) {
  const file = readBoundedFile(path, 4096, { io, noFollow: true });
  if (file.stat.nlink !== 1) {
    // A crash between link and unlink may leave exactly our private staging name.
    const token = JSON.parse(file.data.toString()).token;
    const tmp = typeof token === "string" && /^[a-f0-9-]{36}$/.test(token) && optionalStat(path + ".tmp-" + token, io);
    if (!(file.stat.nlink === 2 && tmp && sameNode(tmp, file.stat))) {
      const now = io.lstatSync(path);
      if (now.nlink !== 1 || !sameNode(now, file.stat)) throw new LockError("unsafe");
    }
  }
  return file;
}
function checkLock(path: string, options: LockOptions) {
  const io = options.fs ?? fs;
  checkParent(path, io);
  const before = optionalStat(path, io);
  if (!before) return "missing";
  let snapshot;
  try { snapshot = lockRead(path, io); }
  catch (error) {
    // Release can race the descriptor checks too (ENOENT or nlink=0).
    const current = optionalStat(path, io);
    if (!current) return "missing";
    if (!sameNode(current, before)) return "occupied";
    throw error;
  }
  if (!snapshot.data.length) return Date.now() - snapshot.stat.mtimeMs > 10_000 ? snapshot : "occupied";
  const { pid, startTime, createdAt, acquiredAt, version, token } = JSON.parse(snapshot.data.toString());
  // Accept v1 instance locks from previous releases as well as plain cooperative locks.
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
      typeof (createdAt ?? acquiredAt) !== "string" || !Number.isFinite(Date.parse(createdAt ?? acquiredAt)) ||
      (version !== undefined && (version !== 1 || typeof token !== "string" || !/^[a-f0-9-]{36}$/.test(token))) ||
      (startTime !== undefined && (typeof startTime !== "string" || !startTime.trim() || startTime.length > 256))) return "unknown";
  try { (options.probe ?? (pid => process.kill(pid, 0)))(pid); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? snapshot : "occupied"; }
  const capture = options.capture ?? (pid === process.pid ? getOwnProcessFingerprint : captureProcessFingerprint);
  const current = startTime ? capture(pid) : undefined;
  return current && current.pid === pid && current.startTime !== startTime ? snapshot : "occupied";
}

export function inspectLock(path: string, options: LockOptions = {}): LockStatus {
  try {
    const result = checkLock(path, options);
    return typeof result === "string" ? result : "stale";
  } catch { return "unknown"; }
}

function stageLock(path: string, io: FileIO, payload: string) {
  const fd = io.openSync(path, exclusive, 0o600);
  try {
    io.writeFileSync(fd, payload);
    io.fsyncSync(fd);
    return io.fstatSync(fd);
  } catch (error) { io.unlinkSync(path); throw error; }
  finally { closeQuietly(fd, io); }
}

// POSIX rename cannot replace a nonempty directory. A dead reclaimer's unique
// child can be removed by name; rmdir can never remove a successor with its own child.
function serialReclaim(path: string, options: LockOptions, token: string, payload: string, action: () => void) {
  const io = options.fs ?? fs, guard = path + ".reclaim", tmp = guard + "-" + token;
  const rmdir = io.rmdirSync ?? fs.rmdirSync;
  io.mkdirSync(tmp, { mode: 0o700 });
  let dir = tmp;
  try {
    stageLock(resolve(tmp, token), io, payload);
    const current = optionalStat(guard, io);
    if (current) {
      if (!current.isDirectory()) throw new LockError("unsafe");
      const names = (io.readdirSync ?? fs.readdirSync)(guard);
      if (names.length) {
        if (names.length !== 1 || !/^[a-f0-9-]{36}$/.test(names[0]!)) throw new LockError("unsafe");
        const marker = resolve(guard, names[0]!);
        const status = checkLock(marker, { fs: io });
        if (typeof status === "string") throw new LockError(status === "unknown" ? "unsafe" : "occupied");
        io.unlinkSync(marker);
      }
    }
    io.renameSync(tmp, guard);
    dir = guard;
    action();
  } finally {
    try { io.unlinkSync(resolve(dir, token)); } catch { /* crash recovery on next attempt */ }
    try { rmdir(dir); } catch { /* a successor may already own the name */ }
  }
}

export function acquireLock(path: string, options: LockOptions = {}) {
  const io = options.fs ?? fs;
  checkParent(path, io);
  io.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomUUID(), temp = path + ".tmp-" + token, createdAt = new Date().toISOString();
  const payload = JSON.stringify({ pid: process.pid, startTime: (options.ownFingerprint ?? getOwnProcessFingerprint)()?.startTime,
    createdAt, version: 1, token, acquiredAt: createdAt }) + "\n";
  const own = stageLock(temp, io, payload);
  let recovered = false, released = false;
  const publish = () => (io.linkSync ?? fs.linkSync)(temp, path);
  try {
    try { publish(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stale = checkLock(path, options);
      if (stale === "missing") publish();
      else if (typeof stale === "string") throw new LockError(stale === "unknown" ? "unsafe" : "occupied");
      else serialReclaim(path, options, token, payload, () => {
        const current = lockRead(path, io);
        if (!sameNode(current.stat, stale.stat) || !current.data.equals(stale.data) ||
            current.stat.mtimeMs !== stale.stat.mtimeMs) throw new LockError("occupied");
        if (current.stat.nlink === 2) io.unlinkSync(path + ".tmp-" + JSON.parse(current.data.toString()).token);
        io.unlinkSync(path);
        publish();
        recovered = true;
      });
    }
  } catch (error) {
    if (error instanceof LockError) throw error;
    throw new LockError(["EEXIST", "ENOTEMPTY", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "") ? "occupied" : "unsafe");
  } finally { io.unlinkSync(temp); }
  const verify = () => {
    const current = lockRead(path, io);
    if (released || !sameNode(own, current.stat) || current.data.toString() !== payload) throw new LockError("unsafe");
  };
  verify();
  return { path, recovered, verify, release() {
    if (released) return;
    try { verify(); io.unlinkSync(path); } catch { /* Never remove a successor. */ }
    released = true;
  } };
}
