import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { captureProcessFingerprint, getOwnProcessFingerprint, type ProcessFingerprint } from "./process-fingerprint.js";
import { checkParent, closeQuietly, exclusive, optionalStat, readBoundedFile, sameNode, type FileIO } from "./safe-fs.js";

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

/** Non-blocking acquisition. Hold through the callback, including settlement of an async callback. */
export function withFileLock<T>(path: string, run: (lock: ReturnType<typeof acquireLock>) => T, options?: LockOptions): T {
  const lock = acquireLock(path, options);
  let result: T;
  try { result = run(lock); }
  catch (error) { lock.release(); throw error; }
  if (result instanceof Promise) return result.finally(lock.release) as T;
  lock.release();
  return result;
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
