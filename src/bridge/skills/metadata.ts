import { hasUnsafeDisplayControl } from "../../core/display-safety.js";
import { cleanMemoryText, scanMemory } from "../memory/memory.js";
import { SKILL_NAME_PATTERN } from "./paths.js";

export const SKILL_DEP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const MAX_SKILL_DEPS = 16;

export function parseSkillFrontmatter(text: string): { name: string; description: string; valid: boolean } {
  const clean = cleanMemoryText(text), match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(clean);
  const fields: Record<string, string> = {};
  let malformed = !match;
  if (match) {
    const lines = match[1]!.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const field = /^(name|description):(?:[ \t]+(.*))?$/.exec(lines[i]!);
      if (!field) continue;
      const key = field[1]!, raw = (field[2] ?? "").trim();
      if (Object.hasOwn(fields, key)) malformed = true;
      let value = raw;
      if (/^[>|]-?$/.test(raw)) {
        const block: string[] = [];
        while (i + 1 < lines.length && /^(?:[ \t]+.*|)$/.test(lines[i + 1]!)) block.push(lines[++i]!);
        const indent = Math.min(...block.filter(line => line.trim()).map(line => /^[ \t]*/.exec(line)![0].length));
        const body = block.map(line => line.slice(indent));
        value = raw.startsWith(">") ? body.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ") : body.join("\n");
      } else if (raw.startsWith('"')) {
        try { const parsed: unknown = JSON.parse(raw); if (typeof parsed !== "string") throw new Error(); value = parsed; }
        catch { malformed = true; value = ""; }
      } else if (raw.startsWith("'")) {
        if (!/^'(?:[^']|'')*'$/.test(raw)) { malformed = true; value = ""; }
        else value = raw.slice(1, -1).replace(/''/g, "'");
      } else if (/^[\[\]{}&*!>|]/.test(raw)) { malformed = true; value = ""; }
      fields[key] = cleanMemoryText(value);
    }
  }
  const name = fields.name ?? "", description = fields.description ?? "";
  return { name, description, valid: !malformed && SKILL_NAME_PATTERN.test(name) && !!description };
}
export interface ParsedSkillDependencies { bins: string[]; invalidBins: string[]; truncated: boolean }
export function parseSkillDependencies(text: string): ParsedSkillDependencies {
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(cleanMemoryText(text))?.[1] ?? "";
  const lines = header.split("\n"), bins: string[] = [], invalidBins: string[] = [];
  let active = false, list = false;
  for (const line of lines) {
    let raw = line.replace(/\s+#.*$/, "").trim();
    if (!raw || raw.startsWith("#")) continue;
    if (/^requires:/.test(line)) {
      active = list = true;
      raw = raw.slice(9).trim();
      if (raw.startsWith("{")) raw = /(?:^|[{,])\s*bins:\s*(\[[^\]]*\])/.exec(raw.replace(/"[^"]*,[^"]*"|'[^']*,[^']*'/g, '""'))?.[1] ?? "";
    } else if (!active) continue;
    else if (/^\s+bins:/.test(line)) { list = true; raw = raw.slice(5).trim(); }
    else if (list && /^-\s/.test(raw)) raw = raw.slice(2);
    else { if (!/^\s/.test(line)) break; list = false; continue; }
    for (const item of raw.replace(/^\[(.*)\]$/, "$1").split(",")) {
      const bin = item.trim().replace(/^(["'])(.*)\1$/, "$2");
      const values = SKILL_DEP_NAME_PATTERN.test(bin) ? bins : invalidBins;
      if (bin && !values.includes(bin)) values.push(bin);
    }
  }
  return { bins: bins.slice(0, MAX_SKILL_DEPS), invalidBins: invalidBins.slice(0, MAX_SKILL_DEPS),
    truncated: bins.length > MAX_SKILL_DEPS || invalidBins.length > MAX_SKILL_DEPS };
}

export function supportingTextSafe(text: string): boolean {
  return text.isWellFormed() && !text.includes("\0") && !hasUnsafeDisplayControl(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")) && !scanMemory(text).length;
}
export type SkillScriptWarning = "pipe_to_shell" | "destructive_rm" | "privilege_escalation" | "dynamic_eval" | "network_access" | "sensitive_path" | "core_config_write";
export function scanSkillScriptWarnings(content: string): SkillScriptWarning[] {
  const rules: Array<[SkillScriptWarning, RegExp]> = [
    ["pipe_to_shell", /\|\s*(?:(?:sudo|env)\s+)?(?:ba|z|da|k)?sh\b/i],
    ["destructive_rm", /\brm\s+(?:-[^\s]*[rf][^\s]*\s*)+/i],
    ["privilege_escalation", /\b(?:sudo|su|doas)\b/],
    ["dynamic_eval", /\b(?:eval|exec)\s*(?:\(|\s)|\b(?:ba|z)?sh\s+-c\b/],
    ["network_access", /\b(?:curl|wget|ssh|scp|rsync|fetch|requests|urllib|socket)\b|https?:\/\//i],
  ];
  const warnings = rules.filter(([, re]) => re.test(content)).map(([code]) => code);
  if (/(?:^|[^\w.-])(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519)(?=$|[^\w.-])|\/etc\/shadow\b/im.test(content)) warnings.push("sensitive_path");
  // Heuristic, not a shell/parser sandbox: write syntax and a core target on the same line.
  const core = /(?:^|[^\w.-])(?:BOT\.md|MEMORY\.md|AGENTS\.md|CLAUDE\.md|schedules\.json|\.env)(?=$|[^\w.-])/i;
  const write = /(?:>{1,2}|\.write(?:File(?:Sync)?|_text|_bytes)?\s*\(|\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?)\s*\(|\bopen\s*\([^;\n]*["'][wax][+b]?["']|\b(?:sed|perl)\b[^;\n]*\s-[^\s]*i|\b(?:cp|mv|install|tee)\s)/;
  if (content.split("\n").some(line => core.test(line) && write.test(line))) warnings.push("core_config_write");
  return warnings;
}
