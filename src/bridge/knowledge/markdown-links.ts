import { basename, posix } from "node:path";

export interface ParsedLink {
  line: number;
  raw: string;
  target: string;
  kind: "wikilink" | "embed" | "markdown";
}

/**
 * Strict O(n) single-pass Markdown/Obsidian link scanner.
 * Handles fenced code blocks, multiline backtick code spans, wikilinks/embeds,
 * and Markdown links with balanced parentheses, without regex backtracking.
 */
export function extractMarkdownLinks(raw: string, expired?: () => boolean): { links: ParsedLink[]; timedOut: boolean } {
  const links: ParsedLink[] = [];
  const len = raw.length;
  let steps = 0;
  const checkBudget = () => (++steps & 2047) === 0 && Boolean(expired?.());

  // Pre-index backtick runs once in O(n) so multiline code span matching never rescans.
  const tickRunsByLen = new Map<number, number[]>();
  for (let i = 0; i < len;) {
    if (checkBudget()) return { links, timedOut: true };
    if (raw[i] === "`") {
      const start = i;
      while (i < len && raw[i] === "`") i++;
      const runLen = i - start;
      const list = tickRunsByLen.get(runLen);
      if (list) list.push(start);
      else tickRunsByLen.set(runLen, [start]);
    } else {
      i++;
    }
  }
  const tickCursor = new Map<number, number>();
  const findClosingTicks = (runLen: number, afterPos: number, paragraphEnd: number): number => {
    const list = tickRunsByLen.get(runLen);
    if (!list) return -1;
    let idx = tickCursor.get(runLen) ?? 0;
    while (idx < list.length && list[idx]! < afterPos) idx++;
    tickCursor.set(runLen, idx);
    if (idx < list.length && list[idx]! < paragraphEnd) return list[idx]!;
    return -1;
  };

  // Precompute paragraph (blank-line) boundaries in O(n) so unclosed code spans never cross paragraphs.
  const paraEndForLine: number[] = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < len; i++) {
    if (checkBudget()) return { links, timedOut: true };
    if (raw[i] === "\n") lineStarts.push(i + 1);
  }
  const totalLines = lineStarts.length;
  let nextBlankPos = len;
  for (let ln = totalLines - 1; ln >= 0; ln--) {
    if (checkBudget()) return { links, timedOut: true };
    const start = lineStarts[ln]!;
    const end = ln + 1 < totalLines ? lineStarts[ln + 1]! - 1 : len;
    const text = raw.slice(start, end).replace(/\r$/, "");
    if (text.trim() === "") nextBlankPos = start;
    paraEndForLine[ln] = nextBlankPos;
  }

  let fenceChar: "`" | "~" | undefined;
  let fenceLen = 0;
  let codeSpanTicks = 0;
  let codeSpanClosePos = -1;
  let lineNum = 1;
  let lineIdx = 0;
  let atLineStart = true;
  // Tracks the furthest line end where a destination scan proved no matching `)` exists,
  // preventing repeated scans on pathological `[a]([a]([a](...` lines (strict O(n)).
  let noCloseParenBefore = -1;

  for (let i = 0; i < len;) {
    if (checkBudget()) return { links, timedOut: true };

    if (atLineStart) {
      atLineStart = false;
      const lEnd = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! - 1 : len;
      const lineStr = raw.slice(i, lEnd).replace(/\r$/, "");

      // Blank line resets any stray code-span state defensively.
      if (lineStr.trim() === "" && !fenceChar) {
        codeSpanTicks = 0;
        codeSpanClosePos = -1;
      }

      if (!codeSpanTicks) {
        const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(lineStr);
        if (fenceMatch) {
          const marker = fenceMatch[1]!;
          const ch = marker[0] as "`" | "~";
          if (!fenceChar) {
            if (ch === "~" || !fenceMatch[2]!.includes("`")) {
              fenceChar = ch;
              fenceLen = marker.length;
              i = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! : len;
              lineIdx++;
              lineNum++;
              atLineStart = true;
              continue;
            }
          } else if (ch === fenceChar && marker.length >= fenceLen && fenceMatch[2]!.trim() === "") {
            fenceChar = undefined;
            fenceLen = 0;
            i = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! : len;
            lineIdx++;
            lineNum++;
            atLineStart = true;
            continue;
          }
        }
      }

      if (fenceChar) {
        i = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! : len;
        lineIdx++;
        lineNum++;
        atLineStart = true;
        continue;
      }
    }

    const ch = raw[i]!;
    if (ch === "\n") {
      i++;
      lineIdx++;
      lineNum++;
      atLineStart = true;
      continue;
    }

    // Inside multiline/inline code span
    if (codeSpanTicks > 0) {
      if (i === codeSpanClosePos) {
        i += codeSpanTicks;
        codeSpanTicks = 0;
        codeSpanClosePos = -1;
      } else {
        i++;
      }
      continue;
    }

    // Backtick code span opener
    if (ch === "`") {
      const start = i;
      while (i < len && raw[i] === "`") i++;
      const runLen = i - start;
      const closePos = findClosingTicks(runLen, i, paraEndForLine[lineIdx] ?? len);
      if (closePos !== -1) {
        codeSpanTicks = runLen;
        codeSpanClosePos = closePos;
      }
      continue;
    }

    // Backslash escape
    if (ch === "\\" && i + 1 < len && raw[i + 1] !== "\n") {
      i += 2;
      continue;
    }

    // Wikilink / embed: [[...]] or ![[...]]
    const isEmbed = ch === "!" && i + 2 < len && raw[i + 1] === "[" && raw[i + 2] === "[";
    const isWiki = ch === "[" && i + 1 < len && raw[i + 1] === "[";
    if (isEmbed || isWiki) {
      const start = i;
      const innerStart = isEmbed ? i + 3 : i + 2;
      let j = innerStart;
      let foundClose = false;
      while (j < len) {
        const c = raw[j]!;
        if (c === "\n" || c === "\r" || c === "[") break;
        if (c === "]" && j + 1 < len && raw[j + 1] === "]") {
          foundClose = true;
          break;
        }
        j++;
      }
      if (foundClose) {
        const inner = raw.slice(innerStart, j);
        const beforePipe = inner.split(/\\?\|/)[0]!.trim();
        const target = beforePipe.split("#")[0]!.trim();
        if (target) {
          links.push({
            line: lineNum,
            raw: raw.slice(start, j + 2),
            target,
            kind: isEmbed ? "embed" : "wikilink",
          });
        }
        i = j + 2;
        continue;
      }
      i = innerStart;
      continue;
    }

    // Standard Markdown link/image: [label](dest) or ![alt](dest)
    const isMdStart = (ch === "!" && i + 1 < len && raw[i + 1] === "[" && (i + 2 >= len || raw[i + 2] !== "["))
      || (ch === "[" && (i + 1 >= len || raw[i + 1] !== "["));
    if (isMdStart) {
      const start = i;
      const labelStart = ch === "!" ? i + 2 : i + 1;
      let j = labelStart;
      let closedBracket = -1;
      while (j < len) {
        const c = raw[j]!;
        if (c === "\n" || c === "\r" || c === "[") break;
        if (c === "\\" && j + 1 < len && raw[j + 1] !== "\n") { j += 2; continue; }
        if (c === "]") { closedBracket = j; break; }
        j++;
      }
      if (closedBracket === -1) {
        // Advance directly to where we stopped (O(n) guaranteed — never rescan label text).
        i = j > start ? j : start + 1;
        continue;
      }
      if (closedBracket + 1 >= len || raw[closedBracket + 1] !== "(") {
        i = closedBracket + 1;
        continue;
      }
      if (closedBracket + 2 < noCloseParenBefore) {
        i = closedBracket + 2;
        continue;
      }

      // Scan destination with balanced parentheses or angle brackets, skipping quoted link titles.
      let k = closedBracket + 2;
      while (k < len && (raw[k] === " " || raw[k] === "\t")) k++;
      let dest = "";
      let closeParen = -1;
      if (k < len && raw[k] === "<") {
        const angleStart = k + 1;
        k++;
        while (k < len && raw[k] !== ">" && raw[k] !== "\n" && raw[k] !== "\r") {
          if (checkBudget()) return { links, timedOut: true };
          if (raw[k] === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
          k++;
        }
        if (k < len && raw[k] === ">") {
          dest = raw.slice(angleStart, k).trim();
          k++;
          let titleQuote: '"' | "'" | undefined;
          while (k < len && raw[k] !== "\n" && raw[k] !== "\r") {
            if (checkBudget()) return { links, timedOut: true };
            const c = raw[k]!;
            if (titleQuote) {
              if (c === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
              if (c === titleQuote) titleQuote = undefined;
              k++;
              continue;
            }
            if (c === '"' || c === "'") { titleQuote = c; k++; continue; }
            if (c === ")") { closeParen = k; break; }
            k++;
          }
        }
      } else {
        const destStart = k;
        let depth = 0;
        let destEnd = -1;
        let titleQuote: '"' | "'" | undefined;
        while (k < len) {
          if (checkBudget()) return { links, timedOut: true };
          const c = raw[k]!;
          if (c === "\n" || c === "\r") break;
          if (titleQuote) {
            if (c === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
            if (c === titleQuote) titleQuote = undefined;
            k++;
            continue;
          }
          if (c === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
          if (destEnd !== -1 && (c === '"' || c === "'")) { titleQuote = c; k++; continue; }
          if (c === "(" && destEnd === -1) { depth++; k++; continue; }
          if (c === ")") {
            if (depth === 0) {
              if (destEnd === -1) destEnd = k;
              closeParen = k;
              break;
            }
            depth--;
            k++;
            continue;
          }
          if ((c === " " || c === "\t") && depth === 0 && destEnd === -1) {
            destEnd = k;
          }
          k++;
        }
        if (closeParen !== -1 && destEnd !== -1) {
          dest = raw.slice(destStart, destEnd).trim();
        }
      }

      if (closeParen !== -1) {
        if (dest && !dest.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(dest)) {
          dest = dest.split("#")[0]!.split("?")[0]!.trim();
          if (dest) {
            try { dest = decodeURIComponent(dest); } catch { /* Keep literal if malformed percent-encoding. */ }
            if (dest && !dest.includes("\0")) {
              links.push({
                line: lineNum,
                raw: raw.slice(start, closeParen + 1),
                target: dest,
                kind: "markdown",
              });
            }
          }
        }
        i = closeParen + 1;
        continue;
      }
      // Failed to find a closing `)` before end of line/EOF: no subsequent `(` on this line
      // can close either if we hit line end without any `)` — remember this bound to stay O(n).
      if (k >= len || raw[k] === "\n" || raw[k] === "\r") {
        noCloseParenBefore = Math.max(noCloseParenBefore, k);
      }
      i = closedBracket + 2;
      continue;
    }

    i++;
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
