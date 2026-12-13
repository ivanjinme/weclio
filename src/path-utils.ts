import { homedir } from "node:os";
import { isAbsolute, resolve, win32 } from "node:path";
export { canonicalPath, within } from "./core/paths.js";

export const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const KNOWLEDGE_BASE_EXCLUDED = [".git", ".obsidian", ".trash", ".stversions", "node_modules", ".telegram-uploads", ".wanda-uploads"] as const;
export const KNOWLEDGE_TOOL_EXCLUDED = [...KNOWLEDGE_BASE_EXCLUDED, ".agents", ".claude", ".stfolder", ".wrangler"] as const;

export function expandPath(path: string, home = homedir()): string {
  return resolve(path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : path);
}

export function isValidInboxRelativePath(value: string): boolean {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "." || trimmed.length > 128 || trimmed.includes("\0")) return false;
  if (isAbsolute(trimmed) || win32.isAbsolute(trimmed) || trimmed.includes("\\")) return false;
  const segments = trimmed.split("/");
  const excluded = new Set([...KNOWLEDGE_TOOL_EXCLUDED.map(s => s.toLowerCase()), "archive"]);
  return segments.every(seg => seg.length > 0 && seg !== "." && seg !== ".." && !excluded.has(seg.toLowerCase()));
}
