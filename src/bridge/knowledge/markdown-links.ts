import { basename, posix } from "node:path";

export interface ParsedLink {
  line: number;
  raw: string;
  target: string;
  kind: "wikilink" | "embed" | "markdown";
}

/** Mask fenced and inline code before scanning local links. Work per line; never retry a long failed destination. */
export function extractMarkdownLinks(raw: string, expired?: () => boolean): { links: ParsedLink[]; timedOut: boolean } {
  const links: ParsedLink[] = [];
  // A lone delimiter is literal, not an instruction to hide every subsequent note link.
  const runs = new Map<number, number>();
  const lines = raw.split(/\r?\n/);
  let paragraphEnd = 0;
  let fence = "", ticks = 0;
  for (const [index, source] of lines.entries()) {
    if (expired?.()) return { links, timedOut: true };
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(source);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) fence = "";
      continue;
    }
    if (marker) { fence = marker[1]!; ticks = 0; continue; }
    if (!source.trim()) { ticks = 0; continue; }
    if (index >= paragraphEnd) {
      runs.clear();
      paragraphEnd = index;
      while (paragraphEnd < lines.length && lines[paragraphEnd]!.trim() && !/^ {0,3}(`{3,}|~{3,})/.test(lines[paragraphEnd]!)) {
        for (const run of lines[paragraphEnd++]!.matchAll(/`+/g)) runs.set(run[0].length, (runs.get(run[0].length) ?? 0) + 1);
      }
    }
    const parts: string[] = [];
    let offset = 0;
    for (const m of source.matchAll(/`+/g)) {
      const remaining = runs.get(m[0].length)! - 1;
      runs.set(m[0].length, remaining);
      if (!ticks && !remaining) continue;
      if (!ticks) { parts.push(source.slice(offset, m.index)); ticks = m[0].length; }
      else if (ticks === m[0].length) { parts.push(" "); offset = m.index + ticks; ticks = 0; }
    }
    if (!ticks) parts.push(source.slice(offset));
    const line = parts.join("");
    const start = /!?\[\[([^\[\]]+)\]\]|!?\[[^\[\]]*\]\(/g;
    for (let m; (m = start.exec(line));) {
      if (expired?.()) return { links, timedOut: true };
      if (line[m.index - 1] === "\\") continue;
      let kind: ParsedLink["kind"], dest: string;
      if (m[1]) {
        kind = m[0].startsWith("!") ? "embed" : "wikilink";
        dest = m[1].split("|", 1)[0]!.replace(/\\$/, "");
      } else {
        kind = "markdown";
        let depth = 1, i = start.lastIndex;
        for (; i < line.length && depth; i++) {
          if (line[i] === "\\") i++;
          else if (line[i] === "(") depth++;
          else if (line[i] === ")") depth--;
        }
        if (depth) break;
        dest = line.slice(start.lastIndex, i - 1).trim().replace(/\s+["'][^"']*["']$/, "").replace(/^<(.+)>$/, "$1");
        start.lastIndex = i;
      }
      dest = dest.split("#", 1)[0]!.trim();
      if (kind === "markdown") {
        dest = dest.split("?", 1)[0]!.replace(/\\([()])/g, "$1");
        try { dest = decodeURIComponent(dest); } catch { /* literal % */ }
      }
      if (!dest || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(dest)) continue;
      links.push({ line: index + 1, raw: line.slice(m.index, start.lastIndex), target: dest, kind });
    }
  }
  return { links, timedOut: false };
}

export interface LinkIndex {
  exact: Set<string>;
  lower: Map<string, string[]>;
  byBasenameExact: Map<string, string[]>;
  byBasenameLower: Map<string, string[]>;
}

export function buildLinkIndex(allRelPaths: readonly string[]): LinkIndex {
  const exact = new Set<string>();
  const lower = new Map<string, string[]>();
  const byBasenameExact = new Map<string, string[]>();
  const byBasenameLower = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const rel of allRelPaths) {
    exact.add(rel);
    push(lower, rel.toLowerCase(), rel);
    const base = basename(rel);
    const baseNoExt = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
    for (const key of base === baseNoExt ? [base] : [base, baseNoExt]) {
      push(byBasenameExact, key, rel);
      push(byBasenameLower, key.toLowerCase(), rel);
    }
  }
  return { exact, lower, byBasenameExact, byBasenameLower };
}

export function resolveLinkTarget(
  sourceRelPath: string,
  link: ParsedLink,
  index: LinkIndex,
): { resolvedPath?: string; exists: boolean } {
  const matchExactPath = (candidate: string): string | undefined => {
    const clean = candidate.replace(/^\/+/, "");
    if (!clean) return undefined;
    if (index.exact.has(clean)) return clean;
    if (index.exact.has(clean + ".md")) return clean + ".md";
    return undefined;
  };
  const matchLowerPath = (candidate: string): string | undefined => {
    const clean = candidate.replace(/^\/+/, "").toLowerCase();
    if (!clean) return undefined;
    const direct = index.lower.get(clean);
    if (direct?.length === 1) return direct[0]!;
    const withMd = index.lower.get(clean + ".md");
    if (withMd?.length === 1) return withMd[0]!;
    return direct?.[0] ?? withMd?.[0];
  };
  const matchPath = (candidate: string) => matchExactPath(candidate) ?? matchLowerPath(candidate);

  const target = link.target.replace(/\\/g, "/");
  if (link.kind === "markdown") {
    const baseDir = posix.dirname(sourceRelPath);
    const joined = target.startsWith("/") ? target.slice(1) : posix.normalize(baseDir === "." ? target : `${baseDir}/${target}`);
    if (!joined || joined === "." || joined === ".." || joined.startsWith("../")) {
      return { exists: false };
    }
    const found = matchPath(joined);
    return found ? { resolvedPath: found, exists: true } : { resolvedPath: joined, exists: false };
  }

  // Wikilink / embed
  const cleanTarget = target.replace(/^\.\//, "");
  if (cleanTarget.includes("/")) {
    const normalized = posix.normalize(cleanTarget);
    if (!normalized || normalized === ".." || normalized.startsWith("../")) return { exists: false };
    const found = matchPath(normalized);
    return found ? { resolvedPath: found, exists: true } : { resolvedPath: normalized, exists: false };
  }

  // Bare wikilink: prefer same directory first, then root, then unique/shortest path.
  // Always prefer exact-case matches over case-folded matches.
  const sourceDir = posix.dirname(sourceRelPath);
  const pickFrom = (candidates: string[] | undefined): string | undefined => {
    if (!candidates?.length) return undefined;
    if (candidates.length === 1) return candidates[0]!;
    const sameDir = candidates.find(c => posix.dirname(c) === sourceDir);
    if (sameDir) return sameDir;
    const atRoot = candidates.find(c => posix.dirname(c) === ".");
    if (atRoot) return atRoot;
    return [...candidates].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0];
  };

  const exactPicked = pickFrom(index.byBasenameExact.get(cleanTarget));
  if (exactPicked) return { resolvedPath: exactPicked, exists: true };
  const lowerPicked = pickFrom(index.byBasenameLower.get(cleanTarget.toLowerCase()));
  if (lowerPicked) return { resolvedPath: lowerPicked, exists: true };
  return { exists: false };
}
