import { constants as C, chmodSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, rmdirSync, unlinkSync, writeSync, type Stats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { closeQuietly, optionalStat } from "../../core/safe-fs.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../core/paths.js";
import { log } from "../../logger.js";
import { cleanHistoryField, redactHistory } from "../../core/text-redaction.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../../policy/state-paths.js";

export interface HistoryOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; historyArchiveEnabled?: boolean; now?: Date;
}
export type HistoryKind = "message" | "async" | "partial" | "scheduled";
const historyOrigins = ["interactive", "scheduled", "memory_consolidation", "review", "background"] as const;
export type HistoryOrigin = typeof historyOrigins[number];
export interface HistoryEntry {
  role: "user" | "assistant"; chatKey: string; threadId?: number; sessionId?: string; cwd?: string;
  kind: HistoryKind; text: string;
  origin: HistoryOrigin; // Selected by the caller, never inferred from agent/user text.
}
export const MAX_HISTORY_TEXT_CHARS = 16_000;
export const MAX_HISTORY_TEXT_CHARACTERS = MAX_HISTORY_TEXT_CHARS;
export const monthName = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const archiveName = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;

function fail(): never { throw new Error("unsafe history path"); }

function location(options: HistoryOptions, create: boolean) {
  const raw = resolve(options.defaultCwd), cwd = realpathSync(raw), directory = resolve(cwd, "history");
  const states = protectedStatePaths(options.stateFile);
  if (!options.allowedRoots.some(root => within(cwd, canonicalPath(root)) &&
      (within(raw, resolve(root)) || within(raw, canonicalPath(root)))) || states.some(s => within(s, cwd))) fail();
  for (const name of [raw, cwd]) {
    for (let p = name;; p = dirname(p)) {
      if (isSensitivePath(p) || isProtectedStatePath(p, states)) fail();
      if (p === dirname(p)) break;
    }
  }
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!create && !optionalStat(directory)) throw new EmptyArchive();
  if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) fail();
  if (create) chmodSync(directory, 0o700);
  return directory;
}

let words: Intl.Segmenter | undefined;
function segmenter() { return words ??= new Intl.Segmenter("und", { granularity: "word" }); }
export function tokenizeForFts(text: string): string[] {
  const tokens: string[] = [];
  for (const part of segmenter().segment(text.normalize("NFKC").toLowerCase())) {
    if (part.isWordLike) tokens.push(part.segment);
  }
  return tokens;
}
function limitText(text: string, maximum: number): string {
  let end = 0, count = 0;
  for (const char of text) { if (count++ >= maximum) break; end += char.length; }
  return text.slice(0, end);
}

export type AppendHistoryStatus = "appended" | "duplicate" | "disabled" | "empty" | "failed";
export interface AppendHistoryResult { status: AppendHistoryStatus; id?: string }

export interface HistoryRow extends Omit<HistoryEntry, "origin"> {
  ts: string; file: string; line: number; offset: number; anchor: string; truncated?: boolean; v?: 1 | 2; id?: string; origin?: HistoryOrigin;
}
type Row = HistoryRow;
export function parseHistoryRow(line: string, file: string, number: number, offset: number): Row | undefined {
  try {
    const row = JSON.parse(line) as Partial<Row> | null;
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    // v1 (including the original unversioned schema) carries no trusted source metadata.
    if (row.v === 2) {
      if (typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.id) ||
        !historyOrigins.includes(row.origin as HistoryOrigin)) return;
    } else if ((row.v !== undefined && row.v !== 1) || row.id !== undefined || row.origin !== undefined) return;
    if (typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts)) ||
      !["user", "assistant"].includes(row.role ?? "") || typeof row.chatKey !== "string" ||
      !["message", "async", "partial", "scheduled"].includes(row.kind ?? "") || typeof row.text !== "string" || !row.text.trim() ||
      (row.sessionId !== undefined && typeof row.sessionId !== "string") ||
      (row.threadId !== undefined && (!Number.isSafeInteger(row.threadId) || row.threadId <= 0))) return;
    const anchor = row.v === 2 ? row.id! : `v1:${file.slice(0, -6)}:${offset}:${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
    const text = limitText(cleanHistoryField(row.text), MAX_HISTORY_TEXT_CHARACTERS);
    if (redactHistory(anchor) !== anchor || row.sessionId && (row.sessionId.length > 256 || cleanHistoryField(row.sessionId) !== row.sessionId)) return;
    return { ts: new Date(row.ts).toISOString(), file, line: number, offset, anchor, text, v: row.v, id: row.id,
      role: row.role!, kind: row.kind!, origin: row.origin, chatKey: cleanHistoryField(row.chatKey).slice(0, 128),
      threadId: row.threadId, sessionId: row.sessionId, truncated: !!row.truncated || text.length < row.text.length,
      cwd: typeof row.cwd === "string" ? cleanHistoryField(row.cwd).slice(0, 512) : undefined };
  } catch { return; }
}


const schema = `
CREATE TABLE IF NOT EXISTS indexed_files(filename TEXT PRIMARY KEY, mtime_ms REAL, size INTEGER, line_count INTEGER);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, filename TEXT, line INTEGER, anchor TEXT,
  ts TEXT, sessionId TEXT, chatKey TEXT, origin TEXT, kind TEXT, role TEXT, body TEXT, normalized TEXT);
CREATE INDEX IF NOT EXISTS by_source ON messages(filename,line);
CREATE INDEX IF NOT EXISTS by_time ON messages(ts);
CREATE INDEX IF NOT EXISTS by_session ON messages(sessionId,chatKey,ts);
CREATE INDEX IF NOT EXISTS by_anchor ON messages(anchor);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(tokens);
CREATE TRIGGER IF NOT EXISTS forget AFTER DELETE ON messages BEGIN DELETE FROM messages_fts WHERE rowid=old.id; END;`;

function writer(db: DatabaseSync) {
  const add = db.prepare("INSERT INTO messages VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?)");
  const seen = db.prepare("SELECT 1 FROM messages WHERE anchor=?");
  const fts = db.prepare("INSERT INTO messages_fts(rowid,tokens) VALUES(?,?)");
  const save = db.prepare("INSERT OR REPLACE INTO indexed_files VALUES(?,?,?,?)");
  return {
    row(r: Row) {
      // Offline retries can leave multiple physical records. Do not collapse
      // unrelated hand-edited/ambiguous anchors, only our idempotent IDs.
      if (r.id && /^idem-[a-f0-9]{32}$/.test(r.id) && seen.get(r.id)) return;
      const { lastInsertRowid } = add.run(r.file, r.line, r.anchor, r.ts, r.sessionId ?? null, r.chatKey,
        r.origin ?? (r.kind === "scheduled" ? "scheduled" : "legacy"), r.kind, r.role, JSON.stringify(r), r.text.normalize("NFKC").toLowerCase());
      fts.run(lastInsertRowid, tokenizeForFts(r.text).join(" "));
    },
    file(name: string, stat: Stats, lines: number) { save.run(name, stat.mtimeMs, stat.size, lines); },
  };
}

// Stream bounded lines, discarding incomplete tails and oversized rows.
function replay(path: string, filename: string, stat: Stats, write: ReturnType<typeof writer>) {
  const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const buf = Buffer.allocUnsafe(256 * 1024), decoder = new TextDecoder("utf8", { fatal: true });
    let offset = 0, lines = 0, start = 0, pending = Buffer.alloc(0);
    while (offset < stat.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - offset), null);
      if (!n) fail();
      let pos = 0;
      while (pos < n) {
        const lf = buf.subarray(0, n).indexOf(10, pos), end = lf < 0 ? n : lf;
        if (offset + end - start <= buf.length) pending = Buffer.concat([pending, buf.subarray(pos, end)]);
        if (lf < 0) break;
        lines++;
        if (pending.length === offset + end - start) {
          let row;
          try { row = parseHistoryRow(decoder.decode(pending), filename, lines, start); } catch { /* invalid UTF-8 */ }
          if (row) write.row(row);
        }
        pos = lf + 1; start = offset + pos; pending = Buffer.alloc(0);
      }
      offset += n;
    }
    write.file(filename, stat, lines);
  } finally { closeQuietly(fd); }
}
function sync(db: DatabaseSync, dir: string) {
  const files = new Map(db.prepare("SELECT * FROM indexed_files").all().map(r => [String(r.filename), r]));
  const current = new Map<string, Stats>(), dirty = new Set<string>();
  let unavailable = false;
  for (const name of readdirSync(dir).filter(n => archiveName.test(n)).sort()) {
    const path = resolve(dir, name), stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o444)) { unavailable = true; continue; }
    const old = files.get(name); files.delete(name);
    current.set(name, stat);
    if (old?.mtime_ms !== stat.mtimeMs || old.size !== stat.size) dirty.add(name);
  }
  for (const name of files.keys()) dirty.add(name);
  if (!dirty.size) return unavailable;
  // The earliest physical idem row wins. Removing its month can unmask a later
  // copy; inserting an earlier month can also displace the current winner.
  const first = [...dirty].sort()[0]!;
  if (db.prepare("SELECT 1 FROM messages WHERE filename>=? AND anchor GLOB 'idem-*' LIMIT 1").get(first))
    for (const name of current.keys()) if (name >= first) dirty.add(name);
  const write = writer(db), drop = db.prepare("DELETE FROM messages WHERE filename=?");
  for (const name of dirty) drop.run(name);
  const forget = db.prepare("DELETE FROM indexed_files WHERE filename=?");
  for (const name of files.keys()) forget.run(name);
  for (const [name, stat] of current) if (dirty.has(name)) replay(resolve(dir, name), name, stat, write);
  return unavailable;
}

export class EmptyArchive extends Error {}

function retireLegacyCache(dir: string, stateFile: string) {
  try {
    const stat = optionalStat(dir);
    if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || realpathSync(dir) !== dir ||
        within(canonicalPath(stateFile), dir)) return;
    const names = readdirSync(dir);
    if (!names.includes("index.sqlite") || !names.every(name => {
      if (!/^index\.sqlite(?:-wal|-shm|-journal)?$/.test(name)) return false;
      const file = lstatSync(resolve(dir, name));
      return file.isFile() && file.uid === stat.uid && file.nlink === 1;
    })) return;
    for (const name of names) unlinkSync(resolve(dir, name));
    rmdirSync(dir);
  } catch { /* Optional cache maintenance must never block the archive. */ }
}

export function withHistory<T>(options: HistoryOptions, work: (db: DatabaseSync, unavailable: boolean) => T, rebuild = false): T {
  return historyTransaction(options, work, rebuild, false);
}

function historyTransaction<T>(options: HistoryOptions, work: (db: DatabaseSync, unavailable: boolean) => T, rebuild: boolean, writing: boolean): T {
  const dir = location(options, false), parent = resolve(canonicalPath(dirname(options.stateFile)), "cache", "history");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const path = resolve(parent, createHash("sha256").update(dir).digest("hex").slice(0, 24) + ".sqlite");
  if (within(parent, dir) || canonicalPath(options.stateFile) === path) fail();
  if (canonicalPath(parent) !== parent) fail();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (realpathSync(parent) !== parent) fail();
  const files = ["", "-wal", "-shm", "-journal"].map(s => path + s);
  for (let attempt = 0;; attempt++) {
    for (const file of files) {
      const stat = optionalStat(file);
      if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.())) fail();
      if (stat && stat.mode & 0o077) chmodSync(file, 0o600);
    }
    const fd = openSync(path, C.O_CREAT | C.O_RDWR | C.O_NOFOLLOW, 0o600);
    try { fchmodSync(fd, 0o600); } finally { closeQuietly(fd); }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path);
      db.exec("PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;");
      const tables = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('messages','messages_fts','indexed_files')").get();
      if (rebuild || tables?.n !== 3 || !db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='normalized'").get()) db.exec("DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS messages_fts; DROP TABLE IF EXISTS indexed_files;");
      db.exec(schema);
      const unavailable = sync(db, dir);
      if (!writing) db.exec("COMMIT; PRAGMA query_only=ON; BEGIN");
      const result = work(db, unavailable);
      db.exec("COMMIT");
      retireLegacyCache(path.slice(0, -7), options.stateFile);
      return result;
    } catch (e) {
      // Never discard an index for contention, permissions, disk-full or application errors.
      if (attempt || ![11, 26].includes(Number((e as { errcode?: number }).errcode) & 255)) throw e;
      db?.close(); db = undefined;
      for (const file of files) if (optionalStat(file)) unlinkSync(file);
    } finally { db?.close(); }
  }
}
export function syncHistoryIndex(options: HistoryOptions, rebuild = false) {
  if (options.historyArchiveEnabled === false) return false;
  try { return withHistory(options, (_, unavailable) => !unavailable, rebuild); } catch { return false; }
}

export function appendHistoryChecked(options: HistoryOptions, entry: HistoryEntry & { idempotencyKey?: string }): AppendHistoryResult {
  if (options.historyArchiveEnabled === false) return { status: "disabled" };
  let saved: AppendHistoryResult | undefined;
  try {
    const redacted = redactHistory(entry.text), text = limitText(redacted, MAX_HISTORY_TEXT_CHARS);
    if (!text.trim()) return { status: "empty" };
    if (!historyOrigins.includes(entry.origin)) fail();
    const now = options.now ?? new Date(), ts = now.toISOString();
    const name = `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}.jsonl`;
    if (!archiveName.test(name)) fail();
    const path = resolve(location(options, true), name);
    const id = entry.idempotencyKey ? "idem-" + createHash("sha256").update(entry.idempotencyKey).digest("hex").slice(0, 32) : randomUUID();
    const record = { v: 2, id, origin: entry.origin, ts, role: entry.role, chatKey: cleanHistoryField(entry.chatKey),
      ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
      ...(entry.sessionId ? { sessionId: cleanHistoryField(entry.sessionId) } : {}), ...(entry.cwd ? { cwd: cleanHistoryField(entry.cwd) } : {}), kind: entry.kind, text,
      ...(text !== redacted ? { truncated: true } : {}) };
    const data = Buffer.from(JSON.stringify(record) + "\n", "utf8");
    let started = false;
    const append = (db?: DatabaseSync): AppendHistoryResult => {
      if (saved) return saved;
      if (entry.idempotencyKey && db?.prepare("SELECT 1 FROM messages WHERE anchor=?").get(id)) return { status: "duplicate", id };
      const previous = db?.prepare("SELECT * FROM indexed_files WHERE filename=?").get(name);
      started = true;
      const fd = openSync(path, C.O_RDWR | C.O_CREAT | C.O_APPEND | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) fail();
        fchmodSync(fd, 0o600);
        const last = Buffer.alloc(1);
        if (stat.size) readSync(fd, last, 0, 1, stat.size - 1);
        const torn = stat.size && last[0] !== 10;
        const bytes = torn ? Buffer.concat([Buffer.from("\n"), data]) : data;
        if (writeSync(fd, bytes, 0, bytes.length) !== bytes.length) fail();
        saved = { status: "appended", id };
        if (db) {
          const end = fstatSync(fd), write = writer(db), line = Number(previous?.line_count ?? 0) + 1;
          if (torn || (previous?.size ?? 0) !== stat.size || end.size !== stat.size + bytes.length) sync(db, dirname(path));
          else {
            const row = parseHistoryRow(JSON.stringify(record), name, line, stat.size);
            if (row) write.row(row);
            write.file(name, end, line);
          }
        }
        return saved;
      } finally { closeQuietly(fd); }
    };
    try { return historyTransaction(options, append, false, true); }
    catch (e) {
      if (saved) return saved;
      if (started) throw e;
      return append(); // The plaintext archive remains writable even when SQLite isn't.
    }
  } catch {
    try { log("history_write_failed"); } catch { /* never interrupt the chat */ }
    return saved ?? { status: "failed" };
  }
}
export function appendHistory(options: HistoryOptions, entry: HistoryEntry) { appendHistoryChecked(options, entry); }

// Existing handoff consumers need full rows, not search excerpts.
export function scanHistory(options: HistoryOptions, scope?: {
  chatKey: string; sessionId: string; since: string; until: string; limit: number;
}) {
  try {
    if (options.historyArchiveEnabled === false) fail();
    return withHistory(options, (db, unavailable) => ({
      // Scope before LIMIT. Indexed timestamps are normalized ISO UTC strings.
      rows: (scope ? db.prepare(`SELECT body FROM messages
        WHERE sessionId=? AND chatKey=? AND ts BETWEEN ? AND ? AND origin='interactive' AND kind!='scheduled'
        ORDER BY ts DESC,filename DESC,line DESC LIMIT ?`)
        .all(scope.sessionId, scope.chatKey, scope.since, scope.until, scope.limit)
        : db.prepare("SELECT body FROM messages ORDER BY ts DESC,filename DESC,line DESC LIMIT 1000").all())
        .map(r => JSON.parse(String(r.body)) as HistoryRow), unavailable, budgetReached: false,
    }));
  } catch { return { rows: [] as HistoryRow[], unavailable: true, budgetReached: false }; }
}
