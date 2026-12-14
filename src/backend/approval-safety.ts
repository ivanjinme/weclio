import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { canonicalPath, within } from "../core/paths.js";
import { isProtectedStatePath } from "../policy/state-paths.js";
import type { BrainMcpOptions } from "./brain-mcp.js";
import { isSensitiveCommand, isSensitiveReadPath, isSensitiveWritePath } from "../policy/permission-policy.js";
import { MAX_SHELL_PARSE_DEPTH, parseShellSegments, unwrapCommand } from "../policy/shell-lexer.js";

function inScope(path: string, cwd: string, brain?: BrainMcpOptions): boolean {
  return within(path, canonicalPath(cwd)) || !!brain?.knowledgeRoot && within(path, canonicalPath(brain.knowledgeRoot)) ||
    !!brain?.allowedCwdRoots.some(root => within(path, canonicalPath(root)));
}

export function safePath(path: string, base: string, kind: "read" | "write" | "cwd", states: string[], brain?: BrainMcpOptions): boolean {
  try {
    // resolve() would silently collapse a link/.. pair before the filesystem sees it.
    const parts = path.split("/");
    const last = parts.lastIndexOf("..");
    // A leading .. also traverses the physical parent of a symlinked cwd.
    const origin = last >= 0 && !isAbsolute(path) ? realpathSync.native(base) : base;
    let prefix = isAbsolute(path) ? "/" : origin;
    for (let i = 0; i < last; i++) {
      prefix = resolve(prefix, parts[i]!);
      const stat = lstatSync(prefix, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return false;
    }
    const absolute = resolve(origin, path);
    let canonical: string;
    // Only ENOENT permits a new target. An existing link must resolve, even
    // when it is an intermediate component of a not-yet-created path.
    for (let node = absolute; ; node = dirname(node)) {
      try {
        const real = realpathSync.native(node);
        const stat = statSync(real);
        if (node !== absolute || kind === "cwd") {
          if (!stat.isDirectory()) return false;
        } else if (!stat.isFile() && !(kind === "read" && stat.isDirectory())) return false;
        canonical = resolve(real, relative(node, absolute));
        break;
      } catch (error) {
        if (kind === "cwd" || (error as NodeJS.ErrnoException).code !== "ENOENT" ||
            node === dirname(node) || lstatSync(node, { throwIfNoEntry: false })) return false;
      }
    }
    const sensitive = kind === "read" ? isSensitiveReadPath : isSensitiveWritePath;
    if (sensitive(path) || sensitive(absolute) || sensitive(canonical) ||
        isProtectedStatePath(absolute, states) || isProtectedStatePath(canonical, states)) return false;
    return kind === "read" || inScope(canonical, base, brain);
  } catch { return false; }
}

// app-server sends e.g. /bin/zsh -lc 'cat readme.txt'. The quoted script is
// one argument to the outer shell; check state paths in those arguments too.
export function sensitiveShell(command: string, scope?: { cwd: string; states: string[] }, depth = 0): boolean {
  if (depth > MAX_SHELL_PARSE_DEPTH || !depth && isSensitiveCommand(command)) return true;
  if (!scope || !scope.states.length) return false;
  return parseShellSegments(command).some(({ words, inputRedirects, outputRedirects }) => {
    if ([...words, ...inputRedirects, ...outputRedirects].some(arg =>
      isProtectedStatePath(resolve(scope.cwd, arg.replace(/^[^=]+=/, "")), scope.states))) return true;
    const exec = unwrapCommand(words);
    if (!exec || !/^(?:sh|bash|zsh|dash|ksh|fish)$/.test(exec.cmd)) return false;
    const flag = exec.args.findIndex(arg => /^-[a-z]*c[a-z]*$/i.test(arg));
    return flag >= 0 && sensitiveShell(exec.args[flag + 1] ?? "", scope, depth + 1);
  });
}
