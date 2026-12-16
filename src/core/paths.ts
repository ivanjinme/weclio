import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

export function expandPath(path: string, home = homedir()): string {
  return resolve(path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : path);
}

export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return resolve(canonicalPath(parent), basename(absolute));
}

// Fold aliases for deny rules and cooperative lock identities, never to broaden an allowed root.
export function pathRuleKey(path: string): string {
  return process.platform === "darwin" ? path.normalize("NFC").toLowerCase() : path;
}

export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(".." + "/") && rel !== ".." && !isAbsolute(rel));
}
