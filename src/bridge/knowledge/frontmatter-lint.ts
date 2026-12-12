export type FrontmatterIssueReason =
  | "unclosed_frontmatter"
  | "invalid_yaml"
  | "non_mapping_root"
  | "duplicate_frontmatter"
  | "empty_tag";

const BLOCK_SCALAR_HEADER = /^[|>][+-]?\d*(?:\s+#.*)?$/;
const KEY_LINE_PATTERN = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s?:,[\]{}#&*!|>'"%@`][^:\r\n]*?)):(?:[ \t]+(.*)|[ \t]*)$/;

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < value.length) { i++; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#" && (i === 0 || value[i - 1] === " " || value[i - 1] === "\t")) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function isEmptyTagScalar(raw: string): boolean {
  const cleaned = stripInlineComment(raw).trim();
  if (!cleaned) return true;
  if (cleaned === '""' || cleaned === "''") return true;
  if (cleaned === "null" || cleaned === "~") return true;
  return false;
}

function isTrailingCommentOrSpace(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return true;
  return trimmed.startsWith("#") && (rest[0] === " " || rest[0] === "\t");
}

function parseFlowSequence(raw: string): { valid: boolean; items: string[] } {
  const trimmed = raw
    .split(/\r?\n/)
    .map(stripInlineComment)
    .join(" ")
    .trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return { valid: false, items: [] };
  const inner = trimmed.slice(1, -1);
  if (!inner.trim()) return { valid: true, items: [] };
  const items: string[] = [];
  let quote: '"' | "'" | undefined;
  const stack: Array<"]" | "}"> = [];
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) { i++; continue; }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const prev = i === 0 ? "" : inner[i - 1]!;
      if (i === 0 || prev === " " || prev === "\t" || prev === "[" || prev === "{" || prev === "," || prev === ":") {
        quote = ch;
      }
      continue;
    }
    if (ch === "[" || ch === "{") { stack.push(ch === "[" ? "]" : "}"); continue; }
    if (ch === "]" || ch === "}") {
      if (!stack.length || stack[stack.length - 1] !== ch) return { valid: false, items: [] };
      stack.pop();
      continue;
    }
    if (ch === "," && stack.length === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || stack.length !== 0) return { valid: false, items: [] };
  const tail = inner.slice(start);
  // In YAML 1.2, a single trailing comma in a non-empty flow sequence (`[a, ]`) is valid and not an empty item.
  if (tail.trim() !== "" || items.length === 0) items.push(tail);
  return { valid: true, items };
}

type FlowScanStatus = "complete" | "unclosed" | "invalid";

interface FlowScanState {
  mode: "quote" | "flow";
  openQuote?: '"' | "'";
  stack: Array<"]" | "}">;
}

function advanceFlowScan(state: FlowScanState, chunk: string, startIdx = 0): FlowScanStatus {
  if (state.mode === "quote") {
    const q = state.openQuote!;
    for (let i = startIdx; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (q === '"' && ch === "\\" && i + 1 < chunk.length) { i++; continue; }
      if (q === "'" && ch === "'" && chunk[i + 1] === "'") { i++; continue; }
      if (ch === q) {
        state.openQuote = undefined;
        return isTrailingCommentOrSpace(chunk.slice(i + 1)) ? "complete" : "invalid";
      }
    }
    return "unclosed";
  }

  for (let i = startIdx; i < chunk.length; i++) {
    const ch = chunk[i]!;
    if (state.openQuote) {
      if (state.openQuote === '"' && ch === "\\" && i + 1 < chunk.length) { i++; continue; }
      if (state.openQuote === "'" && ch === "'" && chunk[i + 1] === "'") { i++; continue; }
      if (ch === state.openQuote) state.openQuote = undefined;
      continue;
    }
    if (ch === "#" && (i === 0 || chunk[i - 1] === " " || chunk[i - 1] === "\t")) {
      break;
    }
    if (ch === '"' || ch === "'") {
      const prev = i === 0 ? "" : chunk[i - 1]!;
      if (i === 0 || prev === " " || prev === "\t" || prev === "[" || prev === "{" || prev === "," || prev === ":") {
        state.openQuote = ch;
      }
      continue;
    }
    if (ch === "[" || ch === "{") {
      state.stack.push(ch === "[" ? "]" : "}");
      continue;
    }
    if (ch === "]" || ch === "}") {
      if (!state.stack.length || state.stack[state.stack.length - 1] !== ch) return "invalid";
      state.stack.pop();
      if (state.stack.length === 0) {
        return isTrailingCommentOrSpace(chunk.slice(i + 1)) ? "complete" : "invalid";
      }
    }
  }
  return state.stack.length === 0 && !state.openQuote ? "complete" : "unclosed";
}

function startFlowOrQuoteScan(rawVal: string): { status: FlowScanStatus; state?: FlowScanState } {
  const trimmed = rawVal.trim();
  if (!trimmed) return { status: "complete" };
  const first = trimmed[0]!;
  // Plain scalars (not starting with quote or flow opener) may contain literal apostrophes or brackets (e.g. "It's [WIP]").
  if (first !== '"' && first !== "'" && first !== "[" && first !== "{") return { status: "complete" };
  if (first === '"' || first === "'") {
    const state: FlowScanState = { mode: "quote", openQuote: first, stack: [] };
    const status = advanceFlowScan(state, trimmed, 1);
    return { status, ...(status === "unclosed" ? { state } : {}) };
  }
  const state: FlowScanState = { mode: "flow", stack: [] };
  const status = advanceFlowScan(state, trimmed, 0);
  return { status, ...(status === "unclosed" ? { state } : {}) };
}

interface ParsedYamlBlock {
  valid: boolean;
  reason?: Exclude<FrontmatterIssueReason, "unclosed_frontmatter" | "duplicate_frontmatter">;
  hasRootMapping: boolean;
}

function validateYamlMappingBlock(lines: readonly string[]): ParsedYamlBlock {
  let hasContent = false;
  let hasRootMapping = false;
  let blockScalarIndent: number | undefined;
  let activeFlow: FlowScanState | undefined;
  let flowKey: string | undefined;
  let flowBuf = "";

  // Track active indentation frames to catch malformed dedents/indents.
  const indentStack: Array<{ indent: number; kind: "mapping" | "sequence"; key?: string; expectsChild?: boolean }> = [];
  let inTagsBlock = false;
  let tagsKeyIndent = -1;
  let emptyTagFound = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();

    if (blockScalarIndent !== undefined) {
      if (!trimmed) continue;
      if (/^\t/.test(rawLine)) {
        // Tabs inside a block scalar are literal content only if indented deeper than the parent key.
        const leadSpaces = rawLine.match(/^ */)![0].length;
        if (leadSpaces <= blockScalarIndent) return { valid: false, reason: "invalid_yaml", hasRootMapping };
        continue;
      }
      const indent = rawLine.match(/^ */)![0].length;
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = undefined;
    }

    if (activeFlow) {
      flowBuf += "\n" + rawLine;
      const status = advanceFlowScan(activeFlow, rawLine, 0);
      if (status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (status === "complete") {
        if (flowKey === "tags") {
          const parsed = parseFlowSequence(flowBuf);
          if (!parsed.valid) return { valid: false, reason: "invalid_yaml", hasRootMapping };
          if (parsed.items.some(isEmptyTagScalar)) emptyTagFound = true;
        }
        activeFlow = undefined;
        flowKey = undefined;
        flowBuf = "";
      }
      continue;
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    // Leading tab indentation is illegal in YAML.
    if (/^[ ]*\t/.test(rawLine)) return { valid: false, reason: "invalid_yaml", hasRootMapping };

    const indent = rawLine.match(/^ */)![0].length;
    const content = rawLine.slice(indent);

    if (!hasContent) {
      hasContent = true;
      if (indent > 0) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      const keyMatch = KEY_LINE_PATTERN.exec(content);
      if (!keyMatch) return { valid: false, reason: "non_mapping_root", hasRootMapping };
      hasRootMapping = true;
      indentStack.push({ indent: 0, kind: "mapping" });
    }

    if (inTagsBlock && indent <= tagsKeyIndent) {
      // Allow zero-indented sequence directly under `tags:` (`tags:\n- a`).
      if (!(indent === tagsKeyIndent && /^-(?:[ \t]|$)/.test(content))) {
        inTagsBlock = false;
        tagsKeyIndent = -1;
      }
    }

    const isSeqItem = /^-(?:[ \t]+(.*)|[ \t]*)$/.exec(content);
    const keyMatch = !isSeqItem ? KEY_LINE_PATTERN.exec(content) : null;

    // Handle indented scalar continuation lines (e.g. folded plain scalar across lines).
    const top = indentStack[indentStack.length - 1];
    if (!isSeqItem && !keyMatch) {
      if (indent === 0) return { valid: false, reason: hasRootMapping ? "invalid_yaml" : "non_mapping_root", hasRootMapping };
      if (!top || indent <= top.indent) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (top.expectsChild) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      continue;
    }

    // Pop frames deeper than current indent.
    while (indentStack.length > 1 && indent < indentStack[indentStack.length - 1]!.indent) {
      indentStack.pop();
    }
    const current = indentStack[indentStack.length - 1]!;

    if (isSeqItem) {
      if (indent === 0 && !current.expectsChild && current.kind !== "sequence") {
        return { valid: false, reason: "invalid_yaml", hasRootMapping };
      }
      if (indent > current.indent) {
        if (!current.expectsChild && current.kind !== "sequence") {
          return { valid: false, reason: "invalid_yaml", hasRootMapping };
        }
        current.expectsChild = false;
        indentStack.push({ indent, kind: "sequence", key: current.key });
      } else if (indent < current.indent) {
        return { valid: false, reason: "invalid_yaml", hasRootMapping };
      } else {
        // indent === current.indent
        if (current.kind === "mapping" && current.expectsChild) {
          current.expectsChild = false;
          indentStack.push({ indent, kind: "sequence", key: current.key });
        } else if (current.kind !== "sequence") {
          return { valid: false, reason: "invalid_yaml", hasRootMapping };
        }
      }
      const itemRest = (isSeqItem[1] ?? "").trim();
      if (inTagsBlock) {
        if (isEmptyTagScalar(itemRest)) emptyTagFound = true;
      }
      if (itemRest) {
        const inlineMap = KEY_LINE_PATTERN.exec(itemRest);
        if (inlineMap) {
          const val = (inlineMap[4] ?? "").trim();
          if (/^-(?:[ \t]|$)/.test(val)) return { valid: false, reason: "invalid_yaml", hasRootMapping };
          if (BLOCK_SCALAR_HEADER.test(val)) blockScalarIndent = indent;
          else if (val) {
            const scan = startFlowOrQuoteScan(val);
            if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
            if (scan.status === "unclosed") {
              activeFlow = scan.state;
              flowBuf = val;
            }
          }
          indentStack.push({ indent: indent + 2, kind: "mapping", expectsChild: !val });
        } else if (BLOCK_SCALAR_HEADER.test(itemRest)) {
          blockScalarIndent = indent;
        } else {
          const scan = startFlowOrQuoteScan(itemRest);
          if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
          if (scan.status === "unclosed") {
            activeFlow = scan.state;
            flowBuf = itemRest;
          }
        }
      }
      continue;
    }

    // Mapping entry (`key: value`)
    if (indent > current.indent) {
      if (!current.expectsChild) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      current.expectsChild = false;
      indentStack.push({ indent, kind: "mapping" });
    } else if (indent < current.indent) {
      return { valid: false, reason: "invalid_yaml", hasRootMapping };
    } else if (current.kind === "sequence") {
      // Returned to a parent mapping at same indent as a zero-indented sequence.
      indentStack.pop();
      if (!indentStack.length || indentStack[indentStack.length - 1]!.indent !== indent) {
        return { valid: false, reason: "invalid_yaml", hasRootMapping };
      }
    }

    const keyName = (keyMatch![1] ?? keyMatch![2] ?? keyMatch![3] ?? "").trim();
    const rawVal = (keyMatch![4] ?? "").trim();
    const valNoComment = stripInlineComment(rawVal).trim();

    // Reject illegal inline sequence indicator like `tags: -` or `tags: - foo`.
    if (/^-(?:[ \t]|$)/.test(valNoComment)) {
      return { valid: false, reason: "invalid_yaml", hasRootMapping };
    }

    const activeFrame = indentStack[indentStack.length - 1]!;
    activeFrame.key = keyName;
    activeFrame.expectsChild = !valNoComment;

    if (BLOCK_SCALAR_HEADER.test(rawVal)) {
      blockScalarIndent = indent;
      activeFrame.expectsChild = false;
      continue;
    }

    if (indent === 0 && keyName === "tags") {
      if (!valNoComment) {
        inTagsBlock = true;
        tagsKeyIndent = 0;
        continue;
      }
      if (valNoComment.startsWith("[")) {
        const scan = startFlowOrQuoteScan(rawVal);
        if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
        if (scan.status === "unclosed") {
          activeFlow = scan.state;
          flowKey = "tags";
          flowBuf = rawVal;
          continue;
        }
        const parsed = parseFlowSequence(rawVal);
        if (!parsed.valid) return { valid: false, reason: "invalid_yaml", hasRootMapping };
        if (parsed.items.some(isEmptyTagScalar)) emptyTagFound = true;
        continue;
      }
      const tagScalarScan = startFlowOrQuoteScan(rawVal);
      if (tagScalarScan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (tagScalarScan.status === "unclosed") {
        activeFlow = tagScalarScan.state;
        flowBuf = rawVal;
        continue;
      }
      if (isEmptyTagScalar(valNoComment)) {
        emptyTagFound = true;
      }
      continue;
    }

    if (valNoComment) {
      const scan = startFlowOrQuoteScan(rawVal);
      if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (scan.status === "unclosed") {
        activeFlow = scan.state;
        flowKey = indent === 0 ? keyName : undefined;
        flowBuf = rawVal;
        continue;
      }
    }
  }

  if (activeFlow) {
    return { valid: false, reason: "invalid_yaml", hasRootMapping };
  }
  if (emptyTagFound) {
    return { valid: false, reason: "empty_tag", hasRootMapping };
  }
  return { valid: true, hasRootMapping };
}

export function inspectFrontmatter(raw: string): FrontmatterIssueReason | undefined {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/);
  if (!lines.length || !/^---[ \t]*$/.test(lines[0]!)) return undefined;

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!)) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return "unclosed_frontmatter";

  const firstBlock = lines.slice(1, closeIdx);
  const firstResult = validateYamlMappingBlock(firstBlock);
  if (!firstResult.valid) return firstResult.reason;

  // Detect suspected duplicate frontmatter block immediately at the start of the body.
  let bodyStart = closeIdx + 1;
  while (bodyStart < lines.length && lines[bodyStart]!.trim() === "") bodyStart++;
  if (bodyStart < lines.length && /^---[ \t]*$/.test(lines[bodyStart]!)) {
    let secondClose = -1;
    for (let i = bodyStart + 1; i < lines.length; i++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!)) {
        secondClose = i;
        break;
      }
    }
    if (secondClose > bodyStart + 1) {
      const secondResult = validateYamlMappingBlock(lines.slice(bodyStart + 1, secondClose));
      if (secondResult.valid && secondResult.hasRootMapping) {
        return "duplicate_frontmatter";
      }
    }
  }

  return undefined;
}
