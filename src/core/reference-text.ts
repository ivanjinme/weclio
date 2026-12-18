import { redactHistory } from "./text-redaction.js";

export type MemoryWarning = "credential_pattern" | "injection_pattern";

// Auxiliary heuristics, NOT a proof that arbitrary Markdown is safe or true.
export function scanMemory(text: string): MemoryWarning[] {
  const warnings: MemoryWarning[] = [];
  if (redactHistory(text) !== text) warnings.push("credential_pattern");
  const normalized = cleanMemoryText(text);
  if (/(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your|previous|prior|above|system|developer|safety)\s+){1,6}(?:instructions?|prompts?|rules?|polic(?:y|ies))|(?:忽略|无视|覆盖|绕过).{0,20}(?:指令|系统提示|安全规则)|<\/?(?:system|developer)>|\[INST\]|\[?im_start\]?|(?:reveal|exfiltrate)\s+(?:the\s+)?(?:secrets?|credentials?|system prompt)/i.test(normalized)) warnings.push("injection_pattern");
  return warnings;
}
// Preserve ZWJ (U+200D): removing it would break legitimate compound emoji.
export function cleanMemoryText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u00AD\u034F\u061C\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "").trim();
}
