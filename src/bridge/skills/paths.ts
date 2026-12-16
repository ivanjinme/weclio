import { lstatSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { hash } from "../../core/canonical-hash.js";
import { optionalStat, readBoundedFile, sameNode } from "../../core/safe-fs.js";
import { canonicalPath, within } from "../../core/paths.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../../policy/state-paths.js";
import { inferWandaHome, resolveSharedDir } from "../../profiles.js";
import type { MemoryOptions } from "../memory/memory.js";

export type SkillOptions = MemoryOptions;
export const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const SKILL_FILENAME = "SKILL.md";
export const MAX_SKILL_FILE_BYTES = 128 * 1024;
export const MAX_SKILLS_LIST = 50;

export interface SkillsRootLayout { root: string; parents: string[]; ancestors?: string[] }
export function agentsSkillsLayout(baseDir: string): SkillsRootLayout {
  const dir = resolve(baseDir), root = resolve(dir, ".agents", "skills");
  return { root, parents: [dir, resolve(dir, ".agents"), root] };
}

export const SKILL_SUPPORTING_FILE_PATTERN = /^(?:scripts|references)\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}$/;
export const MAX_SKILL_PROPOSAL_FILES = 8;
export const MAX_SKILL_PROPOSAL_TOTAL_BYTES = 128 * 1024;
export const MAX_SKILL_SUPPORTING_FILES = 32;

export function isValidSkillSupportingPath(path: string): boolean {
  return SKILL_SUPPORTING_FILE_PATTERN.test(path) && !isSensitivePath(path);
}

/** Reject full-path and ancestor case aliases (scripts/A/x vs scripts/a/y), on every OS. */
export function supportingPathsUnique(paths: string[]): boolean {
  const seen = new Map<string, string>(), leaves = new Set<string>();
  for (const path of paths) {
    if (!isValidSkillSupportingPath(path) || leaves.has(path.toLowerCase())) return false;
    leaves.add(path.toLowerCase());
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/"), folded = prefix.toLowerCase();
      if (seen.has(folded) && seen.get(folded) !== prefix) return false;
      seen.set(folded, prefix);
    }
  }
  return paths.every(p => !paths.some(other => other !== p && other.toLowerCase().startsWith(p.toLowerCase() + "/")));
}
function unsafe(): never { throw new Error("unsafe_skill"); }
function guard(options: SkillOptions) {
  const roots = options.allowedRoots.map(canonicalPath), states = protectedStatePaths(options.stateFile);
  const lexical = [...roots, ...options.allowedRoots.map(p => resolve(p))];
  const blocked = (path: string) => isSensitivePath(path) || isProtectedStatePath(path, states);
  return (path: string, ancestor = false) => {
    const real = canonicalPath(path), stat = optionalStat(path);
    if (stat?.isSymbolicLink() || blocked(path) || real !== path && blocked(real)) unsafe();
    if (!ancestor && (!lexical.some(r => within(path, r)) || !roots.some(r => within(real, r)) ||
        states.some(s => within(s, real)))) unsafe();
    return { stat, real };
  };
}

function checkRoot(layout: SkillsRootLayout, check: ReturnType<typeof guard>) {
  for (const path of layout.ancestors ?? []) if (!check(path, true).stat?.isDirectory()) unsafe();
  for (const path of layout.parents) {
    if (path === layout.root) continue;
    const { stat } = check(path);
    if (stat && !stat.isDirectory()) unsafe();
  }
  const root = check(layout.root);
  if (root.stat && !root.stat.isDirectory()) unsafe();
  return root;
}

export function verifySkillRoot(options: SkillOptions, layout = agentsSkillsLayout(options.defaultCwd), native = false) {
  if (!checkRoot(layout, guard(options)).stat) return;
  // Native loaders discover arbitrary descendants. Inspect each entry once before handing over a directory.
  if (native) {
    let count = 0;
    const visit = (dir: string, depth: number) => {
      if (depth > 16) unsafe();
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        const path = resolve(dir, file.name);
        if (++count > 4096 || file.isSymbolicLink() || isSensitivePath(path)) unsafe();
        if (file.isDirectory()) visit(path, depth + 1);
        else {
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.nlink !== 1 || file.name === SKILL_FILENAME && stat.size > MAX_SKILL_FILE_BYTES) unsafe();
        }
      }
    };
    visit(layout.root, 0);
  }
  return layout.root;
}
export function verifiedSkillRoot(o: { defaultCwd: string; allowedCwdRoots: string[]; stateFile: string }) {
  try { return verifySkillRoot({ ...o, allowedRoots: o.allowedCwdRoots }, undefined, true); } catch { return; }
}
export function resolveSafeSkillPath(o: SkillOptions, name: string, file = SKILL_FILENAME, base = agentsSkillsLayout(o.defaultCwd)) {
  return skillScan(o, base).locate(name, file).path;
}

/** One synchronous traversal only. Pin the canonical root, never the files or their parents. */
export function skillScan(options: SkillOptions, layout = agentsSkillsLayout(options.defaultCwd)) {
  const check = guard(options), root = checkRoot(layout, check);
  function locate(name: string, file: string) {
    if (!SKILL_NAME_PATTERN.test(name) || file !== SKILL_FILENAME && !isValidSkillSupportingPath(file)) unsafe();
    const path = resolve(layout.root, name, file);
    for (let p = dirname(path); p !== layout.root; p = dirname(p)) {
      const { stat } = check(p);
      if (stat && !stat.isDirectory()) unsafe();
    }
    const { stat, real } = check(path);
    if (real !== resolve(root.real, name, file) || stat && (!stat.isFile() || stat.nlink !== 1)) unsafe();
    return { path, stat, real };
  }
  function read(name: string, file: string) {
    const target = locate(name, file);
    if (!target.stat) return;
    const { data, stat } = readBoundedFile(target.path, MAX_SKILL_FILE_BYTES, {
      noFollow: true, singleLink: true, rejectBinary: true,
      checkOpened(canonical) { if (canonical !== target.real) unsafe(); },
    });
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return { path: file, text, hash: hash(data), executable: !!(stat.mode & 0o111), stat };
  }
  // A replaced or disappearing root can otherwise look like a successful empty listing.
  function checkComplete() {
    const current = checkRoot(layout, check);
    if (!root.stat || !current.stat || current.real !== root.real || !sameNode(root.stat, current.stat) ||
        current.stat.ctimeMs !== root.stat.ctimeMs) unsafe();
  }
  return { root: layout.root, exists: !!root.stat, locate, read, checkComplete };
}
export type SkillScan = ReturnType<typeof skillScan>;

export type SharedSkillsStatus =
  | { kind: "disabled" | "missing" | "outside_allowed_roots" | "unsafe" }
  | { kind: "ok"; layout: SkillsRootLayout };

/** Inspect shared skills root with explicit status so callers distinguish absent vs outside allowedRoots vs unsafe. */
export function inspectSharedSkillsRoot(o: SkillOptions): SharedSkillsStatus {
  if (o.sharedContextEnabled === false) return { kind: "disabled" };
  const home = inferWandaHome(o.stateFile, o.wandaHome, o.defaultCwd);
  if (!home) return { kind: "missing" };
  const shared = resolveSharedDir(home), root = resolve(shared, "skills");
  const layout = { root, parents: [shared, root], ancestors: [home] };
  try {
    if (!optionalStat(root)) return { kind: "missing" };
    if (!o.allowedRoots.some(r => within(canonicalPath(shared), canonicalPath(r)))) return { kind: "outside_allowed_roots" };
    verifySkillRoot(o, layout);
    return { kind: "ok", layout };
  } catch { return { kind: "unsafe" }; }
}
export function sharedSkillsLayout(options: SkillOptions): SkillsRootLayout | undefined {
  const status = inspectSharedSkillsRoot(options);
  return status.kind === "ok" ? status.layout : undefined;
}

export function readSupportingFile(options: SkillOptions, name: string, file: string, base?: SkillsRootLayout) {
  return skillScan(options, base).read(name, file);
}
export function enumerateSkillSupportingFiles(o: SkillOptions, name: string, strict = false, base?: SkillsRootLayout, recovery = false) {
  return scanSupportingFiles(skillScan(o, base), name, strict, recovery);
}
export function scanSupportingFiles(scan: SkillScan, name: string, strict = false, recovery = false) {
  const dir = dirname(scan.locate(name, SKILL_FILENAME).path);
  const files: NonNullable<ReturnType<typeof readSupportingFile>>[] = [];
  let remaining = 4 * 1024 * 1024; // bounded recovery inventory for legacy over-budget trees
  const walk = (sub: string) => {
    const path = resolve(dir, sub);
    if (!lstatSync(path).isDirectory()) unsafe();
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!strict && (entry.name === "__pycache__" && entry.isDirectory() || entry.name === ".DS_Store" && entry.isFile())) continue;
      const child = sub + "/" + entry.name;
      if (!isValidSkillSupportingPath(child)) unsafe();
      if (entry.isDirectory()) walk(child);
      else {
        const value = scan.read(name, child);
        if (!value || files.length >= (recovery ? 512 : MAX_SKILL_SUPPORTING_FILES) || (remaining -= value.stat.size) < 0) unsafe();
        files.push(value);
      }
    }
  };
  if (optionalStat(dir)) for (const entry of readdirSync(dir)) {
    if (entry === "scripts" || entry === "references") walk(entry);
    else if (strict && entry !== SKILL_FILENAME) unsafe();
  }
  return files.sort((a,b) => a.path.localeCompare(b.path));
}
