export type FrontmatterIssueReason =
  | "unclosed_frontmatter"
  | "invalid_yaml"
  | "non_mapping_root"
  | "duplicate_frontmatter"
  | "empty_tag";

const BLOCK_SCALAR_HEADER = /^[|>][+-]?\d*(?:\s+#.*)?$/;
const KEY_LINE_PATTERN = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s?:,[\]{}#&*!|>'"%@`][^:\r\n]*?)):(?:[ \t]+(.*)|[ \t]*)$/;

/** Lint common editing mistakes, not an attempt to implement YAML. */
export function inspectFrontmatter(raw: string): FrontmatterIssueReason | undefined {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return;
  const close = lines.findIndex((l, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(l));
  if (close < 0) return "unclosed_frontmatter";
  const empty = (s: string) => /^(?:null|~|""|'')?$/i.test(s.trim());
  const emptyItem = (line: string) => {
    const item = line.trimStart().slice(1);
    const comment = item.search(/\s#/);
    return empty(comment < 0 ? item : item.slice(0, comment));
  };
  let tags = false, block = false, list = false, indent = 0;
  for (let i = 1; i < close; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^ *\t/.test(line)) return "invalid_yaml";
    const pad = line.length - line.trimStart().length;
    if (!pad && list && /^-(?:\s|$)/.test(line)) {
      if (tags && emptyItem(line)) return "empty_tag";
      indent = 0;
      continue;
    }
    if (pad) {
      if (block) continue;
      if (indent && pad < indent) return "invalid_yaml";
      indent ||= pad;
      if (tags && /^\s*-(?:\s|$)/.test(line) && emptyItem(line)) return "empty_tag";
      continue;
    }
    const m = KEY_LINE_PATTERN.exec(line);
    if (!m) return "non_mapping_root";
    indent = 0;
    tags = /^tags?$/i.test(m[1] ?? m[2] ?? m[3]!);
    let value = (m[4] ?? "").trim();
    list = !value || value.startsWith("#");
    block = BLOCK_SCALAR_HEADER.test(value);
    if (block || !value) continue;
    if (value === "-") return "invalid_yaml";
    const end = ({ "[": "]", "{": "}", "'": "'", '"': '"' } as Record<string, string>)[value[0]!];
    if (!end) continue;
    const quoted = end === '"' || end === "'";
    const pieces = [];
    let quote = "";
    for (;;) {
      let stop = value.length;
      for (let j = 0; j < value.length; j++) {
        const ch = value[j]!;
        if (quote) {
          if (ch === "\\" && quote === '"') j++;
          else if (ch === quote) quote = "";
        } else if (ch === "#" && (!j || /\s/.test(value[j - 1]!))) { stop = j; break; }
        else if ((ch === "'" || ch === '"') && (!j || /[\s[,:{]/.test(value[j - 1]!))) quote = ch;
      }
      const part = value.slice(0, stop).trimEnd();
      pieces.push(part);
      const at = part.lastIndexOf(end);
      if (!quote && at >= (quoted && pieces.length === 1 ? 1 : 0)) {
        if (at !== part.length - 1) return "invalid_yaml";
        break;
      }
      if (++i >= close) return "invalid_yaml";
      value = lines[i]!.trim();
    }
    if (tags && end === "]") {
      const list = pieces.join(" ").slice(1, -1).trim().replace(/,$/, "");
      if (list && list.split(",").some(empty)) return "empty_tag";
    }
  }
  const body = lines.slice(close + 1).join("\n").trimStart();
  if (/^---[ \t]*\n[^\n:]+:.*\n[\s\S]*?^(?:---|\.\.\.)[ \t]*$/m.test(body) && body.startsWith("---\n"))
    return "duplicate_frontmatter";
}
