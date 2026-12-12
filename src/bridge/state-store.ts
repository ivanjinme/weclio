import fs, { constants, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import {
  closeQuietly, optionalStat, readSafeUtf8Snapshot, sameNode, snapshotDirChain, verifyDirChain, verifyStagedFile,
  type DirChainEntry,
} from "./safe-io.js";
import { z } from "zod";
import type { Locale } from "../i18n.js";
import { AGENT_BACKENDS, type AgentBackendKind } from "../backend/types.js";
import { log, redactSecrets } from "../logger.js";

export const MAX_STATE_BYTES = 4 * 1024 * 1024;
export type StateCommit = "not_committed" | "committed" | "uncertain";

function unsafe(): never { throw new Error("unsafe_state"); }

function parents(directory: string, allowMissingAncestors = false): DirChainEntry[] {
  const dirs = snapshotDirChain(directory, unsafe, { allowMissingAncestors });
  // Only the system aliases used by macOS temporary/home paths are trusted.
  for (const d of dirs) if (d.stat.isSymbolicLink() && !(process.platform === "darwin" &&
    ["/tmp", "/var", "/etc"].includes(d.path) && d.canonical === "/private" + d.path)) unsafe();
  return dirs;
}

type StateSnapshot = { data: Buffer; stat: Stats };
function snapshot(path: string, dirs: DirChainEntry[]): StateSnapshot | undefined {
  const verify = () => verifyDirChain(dirs, unsafe);
  if (dirs[0]?.path !== dirname(path)) {
    verify();
    if (optionalStat(dirname(path))) unsafe();
    return undefined;
  }
  const current = readSafeUtf8Snapshot(path, MAX_STATE_BYTES, verify, unsafe, { requireReadableMode: true });
  if (!current) { verify(); return undefined; }
  return { data: current.data, stat: current.stat };
}


export type FrontendProvider = "subscription" | "gemini_api";
const providerSchema = z.enum(["subscription", "gemini_api"]);
export interface ChatState {
  activeSessionBackend?: AgentBackendKind;
  locale?: Locale;
  footerEnabled?: boolean;
  sessionInstructionsPending?: boolean;
  activeSessionId?: string; activeSessionCwd?: string; activeSessionProvider?: FrontendProvider; defaultCwd: string;
  apiPreferredModel?: string; apiPreferredEffort?: string;
  preferredModeBackend?: AgentBackendKind;
  preferredModel?: string; preferredEffort?: string; preferredMode?: string; updatedAt: string;
}
/** Untagged v1 sessions belong to agy, regardless of the configured default. Never rewrite them on read. */
export function sessionBackend(state: ChatState): AgentBackendKind {
  return state.activeSessionBackend ?? "agy";
}
export interface PersistedState { version: 1; activeProvider?: FrontendProvider; chats: Record<string, ChatState> }
const chatSchema = z.object({
  activeSessionBackend: z.enum(AGENT_BACKENDS).optional(),
  locale: z.enum(["zh", "en"]).optional(),
  footerEnabled: z.boolean().optional(),
  sessionInstructionsPending: z.boolean().optional(),
  activeSessionProvider: providerSchema.optional(),
  apiPreferredModel: z.string().optional(), apiPreferredEffort: z.string().optional(),
  activeSessionId: z.string().optional(), activeSessionCwd: z.string().optional(), defaultCwd: z.string(),
  preferredModeBackend: z.enum(AGENT_BACKENDS).optional(),
  preferredModel: z.string().optional(), preferredEffort: z.string().optional(), preferredMode: z.string().optional(),
  updatedAt: z.string(),
});
const stateSchema = z.object({ version: z.literal(1), activeProvider: providerSchema.optional(), chats: z.record(z.string(), chatSchema) });
export class StateStore {
  private state: PersistedState;
  private readonly path: string;
  private dirs: DirChainEntry[];
  private saved?: StateSnapshot;
  private outcome?: StateCommit;
  /** Outcome of the last attempted write. Missing-key deletes are not writes. */
  get lastCommit(): StateCommit | undefined { return this.outcome; }

  constructor(readonly file: string) {
    this.path = resolve(file);
    try {
      this.dirs = parents(dirname(this.path), true);
      this.saved = snapshot(this.path, this.dirs);
      this.state = this.saved ? stateSchema.parse(JSON.parse(this.saved.data.toString("utf8"))) : { version: 1, chats: {} };
    } catch {
      throw new Error("状态文件无效，已拒绝覆盖；请在本机检查");
    }
  }
  activeProvider(): FrontendProvider { return this.state.activeProvider ?? "subscription"; }
  setActiveProvider(provider: FrontendProvider): void { this.write({ ...this.state, activeProvider: provider }); }
  get(chatKey: string): ChatState | undefined { return Object.hasOwn(this.state.chats, chatKey) ? { ...this.state.chats[chatKey]! } : undefined; }
  entries(): Array<[string, ChatState]> { return Object.entries(this.state.chats).map(([key, state]) => [key, { ...state }]); }
  set(chatKey: string, value: ChatState): void {
    this.write({ ...this.state, chats: { ...this.state.chats, [chatKey]: { ...value } } });
  }
  delete(chatKey: string): boolean {
    if (!Object.hasOwn(this.state.chats, chatKey)) return false;
    const chats = { ...this.state.chats };
    delete chats[chatKey];
    this.write({ ...this.state, chats });
    return true;
  }
  private write(next: PersistedState): void {
    this.outcome = "not_committed";
    const serialized = JSON.stringify(next, null, 2) + "\n";
    if (Buffer.byteLength(serialized) > MAX_STATE_BYTES) throw new Error("state_too_large");
    // Reject rather than rewrite identifiers/preferences: redacted IDs cannot be resumed safely.
    if (redactSecrets(serialized) !== serialized) throw new Error("sensitive_state_rejected");
    const data = Buffer.from(serialized), directory = dirname(this.path);
    verifyDirChain(this.dirs, unsafe);
    const existing = parents(directory, true);
    if (existing[0]?.path !== directory) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirs = parents(directory);
    verifyDirChain(existing, unsafe);
    verifyDirChain(this.dirs, unsafe);
    const verify = () => verifyDirChain(dirs, unsafe);
    const unchanged = () => {
      const current = snapshot(this.path, dirs);
      if (this.saved ? !current || !sameNode(current.stat, this.saved.stat) || !current.data.equals(this.saved.data) : current) unsafe();
    };

    const temp = this.path + ".tmp." + randomUUID();
    let fd: number | undefined, dir: number | undefined, own: Stats | undefined, renamed = false;
    try {
      unchanged();
      dir = fs.openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY | constants.O_NONBLOCK);
      if (!sameNode(fs.fstatSync(dir), dirs[0]!.stat)) unsafe();
      verify();
      fs.fchmodSync(dir, 0o700);
      fd = fs.openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      own = fs.fstatSync(fd);
      if (!own.isFile() || own.nlink !== 1) unsafe();
      verify();
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
      verify();
      const written = fs.fstatSync(fd);
      verifyStagedFile(temp, own, data, MAX_STATE_BYTES, unsafe);
      unchanged();
      const staged = fs.lstatSync(temp);
      if (!sameNode(own, staged) || staged.nlink !== 1 || (staged.mode & 0o777) !== 0o600 ||
        staged.size !== data.length || staged.mtimeMs !== written.mtimeMs || staged.ctimeMs !== written.ctimeMs) unsafe();
      verify();
      fs.renameSync(temp, this.path);
      renamed = true;
      // The new state is visible now. Callers treat a throw as permission to
      // roll back their own runtime, so a durability error must not escape.
      this.state = next;
      this.saved = { stat: staged, data };
      this.dirs = dirs;
      this.outcome = "uncertain";
      try {
        fs.fsyncSync(dir);
        verify();
        this.outcome = "committed";
      } catch {
        try { log("state_commit_uncertain"); } catch { /* Logging cannot undo rename. */ }
      }
    } finally {
      if (!renamed && own) {
        try {
          verify();
          const current = optionalStat(temp);
          if (current?.isFile() && current.nlink === 1 && sameNode(current, own)) fs.unlinkSync(temp);
        } catch { /* Never follow a changed parent or remove someone else's file. */ }
      }
      closeQuietly(fd); closeQuietly(dir);
    }
  }
}
