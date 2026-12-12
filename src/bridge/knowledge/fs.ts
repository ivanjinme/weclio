import { spawnSync } from "node:child_process";
import { accessSync, constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { validateKnowledgeRoot } from "../../config.js";
import { isValidInboxRelativePath, KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_TOOL_EXCLUDED, within } from "../../path-utils.js";
import { isSensitivePath } from "../../sensitive-paths.js";
import {
  isProtectedStatePath, protectedStatePaths, validateInboxPrefixChain,
  type InboxChainStatus, type PrefixCheckFs,
} from "../file-safety.js";
import { redactHistory } from "../../core/text-redaction.js";
import { BinaryFileError, readFdBounded, sameNode } from "../safe-io.js";

export {
  isValidInboxRelativePath, KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_TOOL_EXCLUDED, validateInboxPrefixChain,
  type InboxChainStatus, type PrefixCheckFs,
};
export const KNOWLEDGE_RG_PATHS = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"] as const;
export const KNOWLEDGE_SENSITIVE_GLOBS = [
  ...[".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config/{gh,gcloud,wanda,agy-telegram-bot}", ".wanda/state", ".wanda/bots/*/state", ".wanda/profiles/*/state", ".git/config", ".gemini/config"].flatMap(name => [`!**/${name}`, `!**/${name}/**`]),
  ...[".env", ".env.*", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
    "auth.json", "mcp-auth.json", "oauth_creds.json", "application_default_credentials.json", "credentials", "credentials.*", "token.json", "secrets.{json,yml,yaml}",
    "id_{rsa,ed25519,ecdsa,dsa}*", "*.{pem,key,p12,pfx,jks,kdbx,ppk,crt,cer,der}", "*service{,-,_}account*.json"].map(name => `!**/${name}`),
  "!**/.gemini/**/{oauth*,auth*}", "!**/.gemini/**/{oauth*,auth*}/**",
] as const;

export interface KnowledgeBaseOptions {
  knowledgeRoot?: string;
  knowledgeInbox?: string;
  allowedRoots: string[];
  stateFile: string;
  rgBinary?: string | null;
}

export interface KnowledgeContext {
  root: string;
  rootStat: Stats;
  clean: (text: string, limit: number) => string;
  blocked: (path: string) => boolean;
  excludedDirectory: (name: string) => boolean;
  verifyRoot: () => void;
  directories: (path: string) => () => void;
}

export interface SafeReadResult {
  raw: string;
  stat: Stats;
  bytesRead: number;
}

export { extractMarkdownLinks, buildLinkIndex, resolveLinkTarget, type ParsedLink, type LinkIndex } from "./markdown-links.js";

export interface FileInventory {
  engine: "rg" | "node";
  files: string[];
  budgetReached: boolean;
}

export interface InboxInfo {
  path: string;
  absPath: string;
  source: "configured" | "detected" | "default";
  exists: boolean;
}

export function knowledgeUnsafe(): never {
  throw new Error("knowledge_unavailable");
}

export function isValidRelativeKnowledgePath(raw: unknown, maxLength = 256): raw is string {
  if (typeof raw !== "string" || !raw || raw.length > maxLength || raw.includes("\0")) return false;
  if (isAbsolute(raw) || win32.isAbsolute(raw) || raw.includes("\\")) return false;
  const parts = raw.split("/");
  return !parts.includes("..");
}

export function normalizeRelPosix(rel: string): string {
  return rel.split(sep).join("/").replace(/^\.\//, "");
}

export function textCleaner(root: string): (text: string, limit: number) => string {
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), tail = String.raw`[^\s"'<>)\]\x60]*`;
  const paths = new RegExp(String.raw`(^|[\s"'(\[=:\x60])(?:~\/${tail}|[A-Za-z]:\\${tail}|(?:${escaped}|\/(?:Users|home|etc|var|tmp|private|opt|root|srv|mnt|Volumes|Applications|Library|System|usr|bin|sbin|proc|dev))(?=\/|$|[\s"'<>)\]\x60])(?:\/${tail})?)`, "g");
  return (text, limit) => Array.from(redactHistory(text).replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(paths, "$1[path hidden]")).slice(0, limit).join("");
}

export function rgExecutable(injected: string | null | undefined): string | undefined {
  if (injected === null) return;
  for (const path of injected === undefined ? KNOWLEDGE_RG_PATHS : [injected]) {
    if (!isAbsolute(path)) continue;
    try { accessSync(path, constants.X_OK); return path; } catch { /* Offline Node fallback. */ }
  }
}

export function openKnowledgeContext(
  options: KnowledgeBaseOptions,
  excluded: readonly string[] = KNOWLEDGE_TOOL_EXCLUDED,
  includeArchive = false,
): KnowledgeContext {
  if (!options.knowledgeRoot) knowledgeUnsafe();
  const root = validateKnowledgeRoot(options.knowledgeRoot, options.allowedRoots, options.stateFile);
  const rootStat = lstatSync(root), rawRoot = resolve(options.knowledgeRoot), clean = textCleaner(root);
  if (root !== rawRoot || !rootStat.isDirectory() || rootStat.isSymbolicLink()) knowledgeUnsafe();
  const states = protectedStatePaths(options.stateFile);
  const blocked = (path: string) => isSensitivePath(path) || isProtectedStatePath(path, states);
  const excludedSet = new Set(excluded.map(name => name.toLowerCase()));
  const excludedDirectory = (name: string) => excludedSet.has(name.toLowerCase()) || (!includeArchive && name.toLowerCase() === "archive");
  const verifyRoot = () => {
    if (validateKnowledgeRoot(options.knowledgeRoot!, options.allowedRoots, options.stateFile) !== root ||
      !sameNode(rootStat, lstatSync(root)) || realpathSync(rawRoot) !== root) knowledgeUnsafe();
  };
  const directories = (path: string) => {
    if (!within(path, root)) knowledgeUnsafe();
    const parts = relative(root, path).split(sep).filter(Boolean);
    const chain: Array<{ path: string; stat: Stats }> = [{ path: root, stat: rootStat }];
    let current = root;
    for (const part of parts) {
      current = resolve(current, part);
      if (excludedDirectory(part) || blocked(current)) knowledgeUnsafe();
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) knowledgeUnsafe();
      chain.push({ path: current, stat });
    }
    const verify = () => {
      verifyRoot();
      for (const d of chain) {
        const now = lstatSync(d.path);
        if (!now.isDirectory() || now.isSymbolicLink() || !sameNode(d.stat, now) || realpathSync(d.path) !== d.path || blocked(d.path)) knowledgeUnsafe();
      }
    };
    verify();
    return verify;
  };
  return { root, rootStat, clean, blocked, excludedDirectory, verifyRoot, directories };
}

export function runRgFileList(
  binary: string,
  cwd: string,
  verifyCwd: () => void,
  flags: string[],
  exclusions: string[],
  timeoutMs: number,
  maxBuffer: number,
): string[] | undefined {
  if (timeoutMs < 1) return;
  verifyCwd();
  const run = spawnSync(binary, [
    ...flags, "--hidden", "--no-ignore", "--no-follow", "--null", "--glob-case-insensitive",
    ...exclusions.flatMap(g => ["--glob", g]), "--", ".",
  ], {
    cwd, env: {}, shell: false, timeout: Math.max(1, Math.floor(timeoutMs)),
    maxBuffer, killSignal: "SIGKILL", encoding: "utf8",
  });
  verifyCwd();
  if (!run.error && !run.signal && (run.status === 0 || run.status === 1)) {
    return run.status === 1 ? [] : run.stdout.split("\0").filter(Boolean);
  }
}

export function enumerateKnowledgeFiles(
  ctx: KnowledgeContext,
  scope: string,
  verifyScope: () => void,
  options: {
    rgBinary?: string | null;
    excluded: readonly string[];
    includeArchive: boolean;
    maxFiles: number;
    maxEntries: number;
    maxDepth: number;
    rgBytes: number;
    remainingMs: () => number;
  },
): FileInventory {
  const binary = rgExecutable(options.rgBinary);
  if (binary && options.remainingMs() > 0) {
    const globs = options.excluded.map(name => `!**/${name}/**`);
    if (!options.includeArchive) globs.push("!**/[Aa][Rr][Cc][Hh][Ii][Vv][Ee]/**");
    const listed = runRgFileList(binary, scope, verifyScope, ["--files"], globs, options.remainingMs(), options.rgBytes);
    if (listed) {
      const files: string[] = [];
      let budgetReached = false;
      for (const candidate of listed.sort()) {
        if (files.length >= options.maxFiles) { budgetReached = true; break; }
        const cleaned = normalizeRelPosix(candidate);
        if (!cleaned || isAbsolute(cleaned) || cleaned.split("/").includes("..") || cleaned.includes("\0")) continue;
        if (cleaned.split("/").length - 1 > options.maxDepth) { budgetReached = true; continue; }
        const abs = resolve(scope, cleaned);
        if (!within(abs, scope) || ctx.blocked(abs)) continue;
        files.push(cleaned);
      }
      return { engine: "rg", files, budgetReached };
    }
  }
  const files: string[] = [];
  let entries = 0, budgetReached = false;
  const walk = (dir: string, depth: number) => {
    if (options.remainingMs() <= 0 || entries >= options.maxEntries || files.length >= options.maxFiles) { budgetReached = true; return; }
    if (depth > options.maxDepth) { budgetReached = true; return; }
    const verify = ctx.directories(dir), names: string[] = [];
    const handle = opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync());) {
        if (++entries > options.maxEntries || options.remainingMs() <= 0) { budgetReached = true; break; }
        names.push(entry.name);
      }
    } finally { handle.closeSync(); }
    verify();
    for (const name of names.sort()) {
      if (options.remainingMs() <= 0 || files.length >= options.maxFiles) { budgetReached = true; break; }
      const path = resolve(dir, name);
      if (ctx.blocked(path)) continue;
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) { if (!ctx.excludedDirectory(name)) walk(path, depth + 1); }
        else if (stat.isFile()) files.push(normalizeRelPosix(relative(scope, path)));
      } catch { /* Skip unreadable or concurrently removed entries. */ }
    }
  };
  walk(scope, 0);
  return { engine: "node", files, budgetReached };
}

export function readSafeUtf8File(
  ctx: KnowledgeContext,
  path: string,
  maxBytes: number,
  remainingBudget?: number,
): { kind: "ok"; value: SafeReadResult } | { kind: "budget" } | { kind: "skip"; chargedBytes: number } {
  let fd: number | undefined;
  let chargedBytes = 0;
  try {
    const verify = ctx.directories(dirname(path)), before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes || !(before.mode & 0o444)) {
      return { kind: "skip", chargedBytes: 0 };
    }
    const allowance = remainingBudget === undefined ? maxBytes : Math.min(maxBytes, remainingBudget - 1);
    if (allowance < 0 || before.size > allowance) return { kind: "budget" };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const check = () => {
      verify();
      const stat = fstatSync(fd!), now = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > allowance || !now.isFile() || now.nlink !== 1 ||
        !sameNode(before, stat) || !sameNode(stat, now) || realpathSync(path) !== path) knowledgeUnsafe();
      return stat;
    };
    const stat = check();
    chargedBytes = allowance + 1;
    let data: Buffer;
    try { data = readFdBounded(fd, allowance, { rejectBinary: true }); }
    catch (error) {
      if (error instanceof BinaryFileError) chargedBytes = error.bytesRead;
      throw error;
    }
    chargedBytes = data.length;
    const after = check();
    if (data.includes(0) || stat.size !== data.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) {
      return { kind: "skip", chargedBytes };
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return { kind: "ok", value: { raw, stat, bytesRead: data.length } };
  } catch {
    return { kind: "skip", chargedBytes };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Safely reads at most `maxBytes` from the start of a regular UTF-8 file (regardless of
 * total file size), verifying identity/mtime before and after reading and cleanly
 * trimming only an incomplete trailing multibyte UTF-8 sequence when truncated.
 */
export function readHeadUtf8File(ctx: KnowledgeContext, path: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    const verify = ctx.directories(dirname(path)), before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || !(before.mode & 0o444)) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const check = () => {
      verify();
      const stat = fstatSync(fd!), now = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || !now.isFile() || now.nlink !== 1 ||
        !sameNode(before, stat) || !sameNode(stat, now) || realpathSync(path) !== path) knowledgeUnsafe();
      return stat;
    };
    const stat = check();
    const targetBytes = Math.min(maxBytes, stat.size);
    if (targetBytes <= 0) return "";
    const buf = Buffer.allocUnsafe(targetBytes);
    let total = 0;
    while (total < targetBytes) {
      const n = readSync(fd, buf, total, targetBytes - total, total);
      if (n <= 0) break;
      total += n;
    }
    const after = check();
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) return;
    const slice = buf.subarray(0, total);
    if (slice.includes(0)) return;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    // Streaming fatal decode rejects invalid UTF-8 bytes (e.g. 0x80, 0xFF) while cleanly
    // buffering only a genuinely incomplete valid multibyte sequence at the prefix boundary.
    return decoder.decode(slice, { stream: stat.size > total });
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function dateKeyFrom(text: string): number {
  let latest = 0;
  for (const m of text.matchAll(/(?:^|[^\d])((?:19|20)\d{2})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?(?=$|[^\d])/g)) {
    const value = Number(m[1]) * 10000 + Number(m[2]) * 100 + (m[3] ? Number(m[3]) : 0);
    if (value > latest) latest = value;
  }
  return latest;
}

export function extractNoteMetadata(
  text: string,
  redacted: string,
  clean: (text: string, limit: number) => string,
  relPath: string,
): { title?: string; tags?: string[]; dateKey: number } {
  const front = /^---\r?\n([\s\S]{0,16384}?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  const scalar = (s: string) => s.trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
  const rawTitle = front?.match(/^title:[ \t]*(.+)$/m)?.[1] ?? text.match(/^# +(.+?)\s*#*$/m)?.[1];
  // Parse structure before redaction: credential masking may consume YAML quotes or
  // brackets. Only retain values also surviving whole-document secret redaction.
  const surviving = (s: string) => redacted.includes(redactHistory(s));
  const title = rawTitle && surviving(scalar(rawTitle)) ? clean(scalar(rawTitle), 120) : undefined;
  let tags: string[] = [];
  const rawTags = front?.match(/^tags:[ \t]*(.*)$/m)?.[1]?.trim();
  if (rawTags) tags = rawTags.replace(/^\[|\]$/g, "").split(",").map(scalar);
  else {
    const block = front?.match(/^tags:[ \t]*\r?\n((?:[ \t]*- [^\r\n]+\r?\n?)+)/m)?.[1];
    if (block) tags = block.split(/\r?\n/).filter(Boolean).map(s => scalar(s.replace(/^[ \t]*- /, "")));
  }
  tags = tags.filter(s => s && surviving(s)).slice(0, 8).map(s => clean(s, 64));
  const frontDates = front ? [...front.matchAll(/^(?:date|updated|created|published)[a-z_-]*:[ \t]*(.+)$/gim)].map(m => m[1]!).join(" ") : "";
  const dateKey = Math.max(dateKeyFrom(relPath), dateKeyFrom(frontDates));
  return { ...(title ? { title } : {}), ...(tags.length ? { tags } : {}), dateKey };
}

export function formatUtcTimestamp(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function probeInboxDirectory(ctx: KnowledgeContext, stateFile: string, configuredInbox?: string): InboxInfo | undefined {
  if (configuredInbox) {
    const cleanRel = configuredInbox.trim().replace(/\/+$/, "");
    const status = validateInboxPrefixChain(ctx.root, cleanRel, stateFile);
    if (status === "invalid") return undefined;
    return { path: cleanRel, absPath: resolve(ctx.root, cleanRel), source: "configured", exists: status === "exists" };
  }

  for (const candidate of ["Notes/Inbox", "Inbox"]) {
    const status = validateInboxPrefixChain(ctx.root, candidate, stateFile);
    if (status === "exists") {
      return { path: candidate, absPath: resolve(ctx.root, candidate), source: "detected", exists: true };
    }
  }
  const fallback = validateInboxPrefixChain(ctx.root, "Inbox", stateFile);
  if (fallback === "invalid") return undefined;
  return { path: "Inbox", absPath: resolve(ctx.root, "Inbox"), source: "default", exists: false };
}
