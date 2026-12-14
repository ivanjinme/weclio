import { opendirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import { optionalStat, PrivateJsonStore, readBoundedFile } from "../../core/safe-fs.js";
import { transcript } from "../transcript.js";
import { validateCwd } from "../../workspace-paths.js";
import { redact } from "../../logger.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import type { SessionInfo } from "../types.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const record = z.strictObject({ id: z.string().regex(uuid), cwd: z.string(), sent: z.boolean(), identity: z.string().optional() });
type Owner = z.infer<typeof record>;
const invalid = () => new Error("claude_session_unavailable");
const windowBytes = 256 * 1024;
const index = z.record(z.string().regex(uuid), record).refine(rows => Object.entries(rows).every(([id, row]) => id === row.id));

/** Only Wanda-created sessions can be resumed. Never infer cwd or ownership from an encoded project path. */
export class ClaudeSessions {
  private store?: PrivateJsonStore<Record<string, Owner>>;
  private memory: Record<string, Owner> = {};
  private projects: string;
  constructor(env: NodeJS.ProcessEnv, private brain?: BrainMcpOptions) {
    this.projects = resolve(env.CLAUDE_CONFIG_DIR ?? resolve(env.HOME || homedir(), ".claude"), "projects");
    if (brain) this.store = new PrivateJsonStore(resolve(brain.stateFile + ".claude-sessions.json"), index, 8 * 1024 * 1024);
  }
  private file(id: string, cwd: string) {
    if (!uuid.test(id) || !cwd || /[\p{Cc}\p{Cf}]/u.test(cwd) || this.brain &&
        validateCwd(cwd, this.brain.allowedCwdRoots, this.brain.stateFile) !== cwd) throw invalid();
    return resolve(this.projects, cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
  }
  private owners(): Record<string, Owner> {
    if (!this.store) return this.memory;
    const stat = optionalStat(this.store.path);
    if (stat && (stat.mode & 0o077)) throw invalid();
    try {
      const rows = this.store.read();
      if (rows) return rows;
      const dir = resolve(this.brain!.stateFile + ".claude-sessions"), stat = optionalStat(dir);
      if (!stat) return {};
      if (!stat.isDirectory() || realpathSync(dir) !== dir || stat.mode & 0o022 ||
          process.getuid && stat.uid !== process.getuid()) throw invalid();
      const migrated: Record<string, Owner> = {}, entries = opendirSync(dir);
      try {
        for (let entry; (entry = entries.readSync());) {
          if (!entry.isFile() || !uuid.test(entry.name)) continue;
          try {
            const { data, stat } = readBoundedFile(resolve(dir, entry.name), 16 * 1024,
              { noFollow: true, singleLink: true, rejectBinary: true });
            if (stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid()) continue;
            const row = record.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data)));
            if (row.id !== entry.name) continue;
            if (row.sent) this.inspect(row);
            else if (row.identity || optionalStat(this.file(row.id, row.cwd))) continue;
            migrated[row.id] = row;
          } catch { /* One bad receipt must not hide other sessions. */ }
        }
      } finally { entries.closeSync(); }
      if (this.store.write(migrated).uncertain) throw invalid();
      return migrated;
    } catch { throw invalid(); }
  }
  private save(rows: Record<string, Owner>, row: Owner) {
    rows[row.id] = row;
    if (this.store?.write(rows).uncertain) throw invalid();
  }
  create(id: string, cwd: string) {
    const rows = this.owners();
    if (optionalStat(this.file(id, cwd)) || rows[id]) throw invalid();
    this.save(rows, { id, cwd, sent: false });
  }
  markSent(id: string) {
    const rows = this.owners(), row = rows[id];
    if (!row) throw invalid();
    if (!row.sent) this.save(rows, { ...row, sent: true });
  }
  pin(id: string) {
    const rows = this.owners(), row = rows[id];
    if (!row?.sent || row.identity) return;
    const stat = optionalStat(this.file(id, row.cwd));
    if (stat?.isFile() && stat.nlink === 1) this.save(rows, { ...row, identity: `${stat.dev}:${stat.ino}` });
  }
  private inspect({ id, cwd, identity, sent }: Owner, budget?: { remaining: number }): SessionInfo {
    if (!sent) throw invalid();
    const { head, tail, stat } = transcript(this.file(id, cwd), windowBytes, true, budget);
    if (tail.at(-1) !== 10 || identity && identity !== `${stat.dev}:${stat.ino}`) throw invalid();
    let found = false, title = "", summary = "";
    const decoder = new TextDecoder("utf8", { fatal: true });
    for (const data of head === tail ? [head] : [head, tail]) {
      const start = data === head ? 0 : data.indexOf(10) + 1;
      const lines = decoder.decode(data.subarray(start, data.lastIndexOf(10) + 1)).split("\n");
      lines.pop();
      const sample = head === tail ? lines.slice(0, 256).concat(lines.slice(Math.max(256, lines.length - 256)))
        : data === head ? lines.slice(0, 256) : lines.slice(-256);
      for (const line of sample) {
        const row = JSON.parse(line);
        if (!row || typeof row.type !== "string" || row.sessionId !== undefined && row.sessionId !== id ||
            row.cwd !== undefined && row.cwd !== cwd) throw invalid();
        if (row.cwd === cwd && row.sessionId === id) found = true;
        if (row.type === "custom-title" && typeof row.customTitle === "string") title = row.customTitle;
        if (row.type === "summary" && typeof row.summary === "string") summary = row.summary;
      }
      if (!found) throw invalid(); // The tail cannot establish ownership on its own.
    }
    const updatedAt = stat.mtime.toISOString();
    const clean = redact((title || summary).slice(0, 2048)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120);
    return { sessionId: id, cwd, updatedAt, title: clean || `${id.slice(0, 8)} · ${updatedAt}` };
  }
  resume(id: string, cwd: string): "--session-id" | "--resume" {
    try {
      const owner = this.owners()[id];
      if (!owner || owner.cwd !== cwd) throw invalid();
      if (!owner.sent && !optionalStat(this.file(id, cwd))) return "--session-id";
      this.inspect(owner);
      return "--resume";
    } catch { throw invalid(); }
  }
  list(cwd = this.brain?.defaultCwd): SessionInfo[] {
    if (!cwd) return [];
    const results: SessionInfo[] = [], budget = { remaining: 64 * 1024 * 1024 };
    let rows;
    try { rows = Object.values(this.owners()); } catch { return []; }
    for (const row of rows.reverse()) {
      if (budget.remaining <= 0 || results.length === 1024) break;
      if (row.cwd !== cwd || !row.sent) continue;
      try { results.push(this.inspect(row, budget)); } catch { /* Ignore invalid or stale entries. */ }
    }
    return results.sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!));
  }
}
