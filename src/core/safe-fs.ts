import fs, { constants as C, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "./paths.js";

type ReadIO = Pick<typeof fs, "lstatSync" | "realpathSync" | "openSync" | "closeSync" | "fstatSync" | "readSync">;
export type FileIO = ReadIO & Pick<typeof fs, "mkdirSync" | "writeFileSync" | "fsyncSync" | "fchmodSync" | "renameSync" | "unlinkSync">;
export const exclusive = C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW;
export class FileReadLimitError extends Error {
  constructor(readonly bytesRead = 0) { super("file_read_limit"); }
}
export class BinaryFileError extends Error {
  constructor(readonly bytesRead: number) { super("binary_file"); }
}

/** Never trust fstat.size: a file can grow in place after it was checked. */
export function readFdBounded(
  fd: number,
  limit: number,
  options: { rejectBinary?: boolean; head?: boolean; io?: Pick<typeof fs, "readSync"> } = {},
): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new FileReadLimitError();
  const io = options.io ?? fs;
  const chunks: Buffer[] = [];
  let length = 0;
  // Only an explicit prefix read may stop without probing for overflow.
  const bound = options.head ? limit : limit + 1;
  while (length < bound) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, bound - length));
    const count = io.readSync(fd, chunk, 0, chunk.length, null);
    if (!count) break;
    length += count;
    if (length > limit) throw new FileReadLimitError(length);
    if (options.rejectBinary && chunk.subarray(0, count).includes(0)) throw new BinaryFileError(length);
    chunks.push(chunk.subarray(0, count));
  }
  return Buffer.concat(chunks, length);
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
  additionalAllowedRoots?: readonly string[];
  isSensitivePath?: (path: string) => boolean;
  isProtectedStatePath?: (path: string) => boolean;
  rejectBinary?: boolean;
  /** true rejects a symlink leaf; "all" also requires canonical ancestors. */
  noFollow?: boolean | "all";
  singleLink?: boolean;
  /** Allow a prefix of a larger file, never more than maxBytes. */
  head?: boolean;
  /** Additional caller policy after descriptor identity checks, before reading any bytes. */
  checkOpened?: (canonical: string, stat: Stats) => void;
  io?: ReadIO;
}

/** Check the requested name as well as the resolved target. Read only the opened descriptor. */
export function readBoundedFile(path: string, maxBytes: number, options: ReadOptions = {}) {
  const io = options.io ?? fs, raw = resolve(path);
  const before = io.lstatSync(raw);
  if (options.noFollow && before.isSymbolicLink()) throw new FilePolicyError("notAllowed");
  const canonical = io.realpathSync(raw);
  if (options.noFollow === "all" && canonical !== raw) throw new FilePolicyError("notAllowed");
  for (const roots of [options.allowedRoots, options.additionalAllowedRoots]) {
    if (roots && !roots.some(root => within(canonical, canonicalPath(root)))) throw new FilePolicyError("notAllowed");
  }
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
    options.checkOpened?.(canonical, stat);
    // A prefix read must not probe one byte past the cap, even if the file grows after fstat.
    const head = options.head;
    if (!head && stat.size > maxBytes) throw new FileReadLimitError();
    return { canonical, stat, data: readFdBounded(fd, maxBytes, { io, head, rejectBinary: options.rejectBinary }) };
  } finally { closeQuietly(fd, io); }
}

interface WriteOptions {
  io?: FileIO & Partial<Pick<typeof fs, "linkSync">>;
  /** Publish an absent target without the check/rename race between two creators. */
  createOnly?: boolean;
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
    if (options.createOnly) {
      if (!io.linkSync) throw new FilePolicyError("notAllowed");
      io.linkSync(temp, path);
      io.unlinkSync(temp);
    } else io.renameSync(temp, path);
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

export function checkParent(path: string, io: ReadIO) {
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
