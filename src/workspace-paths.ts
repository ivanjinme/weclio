import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { canonicalPath, expandPath, within } from "./core/paths.js";
import { isSensitivePath } from "./policy/sensitive-paths.js";
import { isProtectedStatePath, protectedStatePaths } from "./policy/state-paths.js";
import { isValidInboxRelativePath } from "./bridge/knowledge/paths.js";
import { UiError, UiErrorCode } from "./i18n.js";

export function validateCwdStateIsolation(raw: string, stateFile: string): void {
  const cwd = canonicalPath(raw), states = protectedStatePaths(stateFile);
  if (states.some(state => within(state, cwd))) throw new UiError(UiErrorCode.CwdContainsState);
  if (isSensitivePath(raw) || isSensitivePath(cwd) || isProtectedStatePath(cwd, states) || isProtectedStatePath(raw, states)) throw new UiError(UiErrorCode.CwdNotAllowed);
}
export function validateCwd(path: string, roots: string[], stateFile: string, home = homedir()): string {
  const raw = expandPath(path, home), cwd = canonicalPath(raw);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new UiError(UiErrorCode.CwdNotDirectory);
  if (!roots.some(root => within(cwd, canonicalPath(root)))) throw new UiError(UiErrorCode.CwdNotAllowed);
  validateCwdStateIsolation(raw, stateFile);
  return cwd;
}
/** Strict workspace policy checks both the lexical alias and its target without creating either. */
function validateWorkspace(raw: string, roots: string[], stateFile: string, allowMissing = false): string {
  const canonical = canonicalPath(raw);
  if (!roots.some(root => within(canonical, canonicalPath(root)))) throw new UiError(UiErrorCode.CwdNotAllowed);
  const states = protectedStatePaths(stateFile);
  if (states.some(state => within(state, canonical) || within(state, raw))) throw new UiError(UiErrorCode.CwdContainsState);
  if ([raw, canonical].some(p => isSensitivePath(p) || isProtectedStatePath(p, states)))
    throw new UiError(UiErrorCode.CwdNotAllowed);
  if ((!allowMissing || existsSync(canonical)) && (!existsSync(canonical) || !statSync(canonical).isDirectory()))
    throw new UiError(UiErrorCode.CwdNotDirectory);
  return canonical;
}
export function validateKnowledgeRoot(path: string, roots: string[], stateFile: string, home = homedir(), readOnly = false): string {
  return validateWorkspace(expandPath(path.trim(), home), roots, stateFile, readOnly);
}

export function validateBookmarkCwd(path: string, roots: string[], stateFile: string, home = homedir()): string {
  if (!isAbsolute(path) && path !== "~" && !path.startsWith("~/")) throw new UiError(UiErrorCode.CwdNotAllowed);
  return validateWorkspace(expandPath(path, home), roots, stateFile);
}

export type InboxChainStatus = "exists" | "missing" | "invalid";
export interface PrefixCheckFs {
  lstatSync: typeof lstatSync;
  realpathSync: typeof realpathSync;
}

/**
 * Inspects every prefix segment from `knowledgeRoot` through `inboxRel`.
 * Allows a missing suffix (to be created on first capture) while rejecting any
 * existing non-directory, symlink (including dangling symlinks), sensitive path
 * or protected state overlap along the chain.
 */
export function validateInboxPrefixChain(
  knowledgeRoot: string,
  inboxRel: string,
  stateFile: string,
  fsOps: PrefixCheckFs = { lstatSync, realpathSync },
): InboxChainStatus {
  const cleaned = inboxRel.trim().replace(/\/+$/, "");
  if (!isValidInboxRelativePath(cleaned)) return "invalid";
  const root = resolve(knowledgeRoot);
  const abs = resolve(root, cleaned);
  const states = protectedStatePaths(stateFile);
  const blocked = (p: string) => isSensitivePath(p) || isProtectedStatePath(p, states) || states.some(s => within(s, p));
  if (!within(abs, root) || blocked(abs)) return "invalid";

  // Verify the knowledge root itself is a real non-symlink directory when it exists.
  try {
    const rootStat = fsOps.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fsOps.realpathSync(root) !== root) return "invalid";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "invalid";
  }

  let current = root;
  let missingSuffix = false;
  for (const segment of cleaned.split("/")) {
    current = resolve(current, segment);
    if (!within(current, root) || blocked(current)) return "invalid";
    if (missingSuffix) continue;
    try {
      const st = fsOps.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink() || fsOps.realpathSync(current) !== current) return "invalid";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        missingSuffix = true;
      } else {
        return "invalid";
      }
    }
  }
  return missingSuffix ? "missing" : "exists";
}
