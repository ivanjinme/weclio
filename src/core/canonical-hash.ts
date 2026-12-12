import { createHash } from "node:crypto";

export const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

/** Stable object-key canonicalization, preserving exact text bytes and array order. */
export function canonicalReview(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalReview).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonicalReview((value as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(value);
}
