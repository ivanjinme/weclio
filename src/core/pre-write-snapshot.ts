import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, type Stats } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { hash } from "./canonical-hash.js";
import { withFileLock } from "./file-lock.js";
import { canonicalPath, pathRuleKey, within } from "./paths.js";
import { fsyncDirectory, optionalStat, readBoundedFile, writeFileAtomic } from "./safe-fs.js";
import type { SnapshotPolicy } from "./snapshot-policy.js";

const idPattern = /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const privateDir = { mode: 0o700 };
const safeRead = { noFollow: "all", singleLink: true } as const;

function ids(dir: string) {
  return readdirSync(dir).filter(name => idPattern.test(name)).sort().reverse();
}

function publish(policy: SnapshotPolicy, path: string, data: Buffer) {
  const { dir } = policy;
  if (canonicalPath(dir) !== dir) throw new Error("invalid_snapshot_directory");
  const first = mkdirSync(dir, { ...privateDir, recursive: true });
  if (!optionalStat(dir)?.isDirectory()) throw new Error("invalid_snapshot_directory");
  if (first) {
    for (let path = dir; within(path, first); path = dirname(path)) fsyncDirectory(dirname(path));
  }
  const latest = ids(dir)[0];
  const ms = Math.max(Date.now(), latest ? Number(latest.slice(0, 13)) + 1 : 0);
  const id = String(ms).padStart(13, "0") + "-" + randomUUID();
  if (!idPattern.test(id)) throw new Error("snapshot_time_overflow");
  const meta = { id, path, size: data.length, sha256: hash(data), createdAt: new Date(ms).toISOString() };
  // The empty stage remains a reservation until the writer decides. Concurrent
  // successful writes must not count an undecided snapshot against either cap.
  const stage = resolve(dir, ".stage-" + id), entry = resolve(stage, "entry");
  mkdirSync(stage, privateDir);
  let published = false;
  try {
    mkdirSync(entry, privateDir);
    if (writeFileAtomic(resolve(entry, "content.bin"), data, { expectedStat: null }).uncertain ||
        writeFileAtomic(resolve(entry, "meta.json"), JSON.stringify(meta), { expectedStat: null }).uncertain)
      throw new Error("snapshot_sync_failed");
    renameSync(entry, resolve(dir, id));
    published = true;
    fsyncDirectory(dir);
    return { stage, id };
  } catch (error) {
    if (published) purge(dir, id);
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

function purge(dir: string, id: string) {
  const trash = resolve(dir, ".purge-" + randomUUID());
  renameSync(resolve(dir, id), trash);
  fsyncDirectory(dir);
  rmSync(trash, { recursive: true });
}

function prune(policy: SnapshotPolicy) {
  const { dir } = policy, cutoff = Date.now() - 3600000;
  for (const name of readdirSync(dir)) {
    if (!/^\.(stage|purge)-/.test(name)) continue;
    const path = resolve(dir, name), stat = optionalStat(path);
    if (stat?.isDirectory() && stat.mtimeMs < cutoff) rmSync(path, { recursive: true });
  }
  // Newest first: protect the first minKeepPerFile even if their sum exceeds the soft cap.
  const counts = new Map<string, number>(), evictable: { id: string; size: number }[] = [];
  let total = 0;
  for (const id of ids(dir)) {
    if (optionalStat(resolve(dir, ".stage-" + id))) continue;
    const entry = resolve(dir, id);
    if (!optionalStat(entry)?.isDirectory()) continue;
    let path: string, size: number;
    try {
      const meta = JSON.parse(readBoundedFile(resolve(entry, "meta.json"), 64 * 1024, safeRead).data.toString());
      const content = optionalStat(resolve(entry, "content.bin"));
      if (meta.id !== id || typeof meta.path !== "string" || !content?.isFile() || content.size !== meta.size) continue;
      path = pathRuleKey(meta.path); size = content.size;
    } catch { continue; } // Never evict unrecognized history.
    const count = (counts.get(path) ?? 0) + 1;
    counts.set(path, count);
    if (count > policy.maxPerFile) { purge(dir, id); continue; }
    total += size;
    if (count > policy.minKeepPerFile) evictable.push({ id, size });
  }
  for (const item of evictable.reverse()) {
    if (total <= policy.maxTotalBytes) break;
    purge(dir, item.id);
    total -= item.size;
  }
}

/** Caller holds the target writer lock throughout. Never acquire a writer lock inside the snapshot lock. */
export function writeWithSnapshot<T extends { uncertain: boolean }>(policy: SnapshotPolicy | undefined, target: string,
  stat: Stats | null, content: string, verify: (stat: Stats) => void, write: () => T): T {
  if (!policy || !stat || stat.size > policy.maxFileBytes ||
      !policy.includePaths.some(root => within(target, canonicalPath(root)))) return write();
  const base = canonicalPath(policy.relativeTo);
  if (target === base || !within(target, base)) throw new Error("invalid_snapshot_path");
  const old = readBoundedFile(target, policy.maxFileBytes, { ...safeRead, checkOpened: (_, opened) => verify(opened) });
  if (old.data.includes(0) || !isUtf8(old.data) || old.data.equals(Buffer.from(content))) return write();

  const path = relative(base, target).split(sep).join("/");
  const { id, stage } = withFileLock(policy.lockPath, () => publish(policy, path, old.data));
  let result: T;
  try { result = write(); }
  catch (error) {
    withFileLock(policy.lockPath, () => {
      purge(policy.dir, id);
      rmdirSync(stage);
    });
    throw error;
  }
  try {
    withFileLock(policy.lockPath, () => {
      rmdirSync(stage);
      if (!result.uncertain) prune(policy);
    });
  } catch {
    // Publication cannot be undone. Retry maintenance on a later successful write.
  }
  return result;
}
