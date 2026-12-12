import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { closeQuietly, optionalStat, readSafeUtf8Snapshot, sameNode, snapshotDirChain, verifyDirChain, type DirChainEntry } from "../../bridge/safe-io.js";
import { isPlainObject } from "./model.js";

export function safeFail(): never {
  throw new Error("unsafe_config_file");
}

function isPrivateFileUntrusted(stat: fs.Stats, platform: string): boolean {
  if (platform === "win32") return false;
  if ((stat.mode & 0o022) !== 0) return true;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return true;
  return false;
}

function isParentDirUntrusted(stat: fs.Stats, platform: string): boolean {
  if (platform === "win32") return false;
  if ((stat.mode & 0o002) !== 0) return true;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return true;
  return false;
}

export interface SafeJsonRead {
  exists: boolean;
  data: Record<string, unknown>;
  stat?: fs.Stats;
  dirs?: DirChainEntry[];
}

export function readJsonFileSafe(
  filePath: string,
  maxBytes: number,
  options: { requirePrivate?: boolean; platform: string },
): SafeJsonRead {
  const parent = dirname(filePath);
  if (!fs.existsSync(parent)) return { exists: false, data: {} };
  const dirs = snapshotDirChain(parent, safeFail);
  if (options.requirePrivate && isParentDirUntrusted(dirs[0]!.stat, options.platform)) {
    throw new Error("unsafe_parent_permissions");
  }
  const snap = readSafeUtf8Snapshot(filePath, maxBytes, () => verifyDirChain(dirs, safeFail), safeFail, {
    allowMissing: true,
  });
  if (!snap) return { exists: false, data: {}, dirs };
  if (options.requirePrivate && isPrivateFileUntrusted(snap.stat, options.platform)) {
    throw new Error("unsafe_config_permissions");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(snap.text.replace(/^\uFEFF/, "")); }
  catch { throw new Error("invalid_json"); }
  if (!isPlainObject(parsed)) throw new Error("invalid_json_shape");
  return { exists: true, data: parsed, stat: snap.stat, dirs };
}

export function writeJsonAtomic(
  filePath: string,
  content: string,
  options: {
    expectedStat?: fs.Stats;
    dirs?: DirChainEntry[];
    mode?: number;
    tightenParentTo0700?: boolean;
    requirePrivate?: boolean;
    platform: string;
  },
): void {
  const parent = dirname(filePath);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const dirs = options.dirs ?? snapshotDirChain(parent, safeFail);
  verifyDirChain(dirs, safeFail);
  if (options.requirePrivate && isParentDirUntrusted(dirs[0]!.stat, options.platform)) {
    throw new Error("unsafe_parent_permissions");
  }

  const before = optionalStat(filePath);
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)) safeFail();
  if (before && options.requirePrivate && isPrivateFileUntrusted(before, options.platform)) {
    throw new Error("unsafe_config_permissions");
  }
  if (options.expectedStat) {
    if (
      !before || !sameNode(before, options.expectedStat) ||
      before.size !== options.expectedStat.size ||
      before.mtimeMs !== options.expectedStat.mtimeMs ||
      before.ctimeMs !== options.expectedStat.ctimeMs
    ) {
      throw new Error("concurrent_modification");
    }
  } else if (before !== undefined) {
    throw new Error("concurrent_modification");
  }

  const fileMode = options.mode ?? (before ? (before.mode & 0o777) : 0o600);
  const temp = `${filePath}.tmp.${randomBytes(8).toString("hex")}`;
  let fd: number | undefined;
  let dirFd: number | undefined;
  let created = false;
  const verifyTarget = () => {
    verifyDirChain(dirs, safeFail);
    const current = optionalStat(filePath);
    if (before) {
      if (
        !current || !sameNode(current, before) || !current.isFile() || current.isSymbolicLink() ||
        current.nlink !== 1 || current.size !== before.size ||
        current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs
      ) {
        throw new Error("concurrent_modification");
      }
    } else if (current !== undefined) {
      throw new Error("concurrent_modification");
    }
  };

  try {
    verifyTarget();
    dirFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!sameNode(fs.fstatSync(dirFd), dirs[0]!.stat)) safeFail();
    if (options.tightenParentTo0700) {
      fs.fchmodSync(dirFd, 0o700);
    }
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, fileMode);
    created = true;
    try { fs.fchmodSync(fd, fileMode); } catch { /* best-effort */ }
    verifyTarget();
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    const tempStat = fs.lstatSync(temp);
    if (!sameNode(tempStat, fs.fstatSync(fd)) || !tempStat.isFile() || tempStat.nlink !== 1) safeFail();
    verifyTarget();
    fs.renameSync(temp, filePath);
    created = false;
    try { fs.fsyncSync(dirFd); } catch { /* best-effort dir fsync after atomic rename */ }
  } finally {
    closeQuietly(fd);
    closeQuietly(dirFd);
    if (created) {
      try { verifyDirChain(dirs, safeFail); fs.unlinkSync(temp); } catch { /* ignore */ }
    }
  }
}
