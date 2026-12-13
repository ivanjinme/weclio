import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "./secrets.js";

/** Local diagnostics keep paths, stacks and unknown events, never known secrets or credential fields. */
export function redactDiagnostics(raw: string): string {
  return redactSecrets(stripVTControlCharacters(raw))
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/(\b\w+:\/\/)[^\s/@]+@/g, "$1[redacted]@")
    .replace(/\b(?:Bearer|Basic)[ \t]+[^\s"',;]+/gi, "[redacted]")
    .replace(/(?:(?<!\d)\d{6,}:[\w-]{20,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,})/g, "[redacted]")
    .replace(/(\b[\w-]*(?:token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)[\w-]*["']?[ \t]*[:=][ \t]*|--[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*[ \t]+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
      (_, key: string, value: string) => key + (value.startsWith('"') ? '"[redacted]"' : "[redacted]"));
}
