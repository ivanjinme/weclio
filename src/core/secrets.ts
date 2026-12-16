// One exact-match registry for all policies. Logs may additionally hide URLs;
// state writers reject changed identifiers rather than persisting substitutions.
// Exact matching also protects nonstandard keys. Longest first avoids leaking suffixes.
const registeredSecrets = new Set<string>();
let secretRegistryRevision = 0;
let cachedPattern: RegExp | undefined;
export function getSecretRegistryRevision(): number { return secretRegistryRevision; }
export function registerSecret(secret?: string): void {
  if (!secret) return;
  const size = registeredSecrets.size;
  registeredSecrets.add(secret);
  registeredSecrets.add(JSON.stringify(secret).slice(1, -1));
  if (registeredSecrets.size !== size) {
    secretRegistryRevision++;
    cachedPattern = undefined;
  }
}

// Fixed vendor prefixes only. The sk- family includes sk-ant- and project keys.
const hidden = "[credential hidden]";
const tokens = [
  ["sk-", "[A-Za-z0-9_-]", 20],
  ["AIza", "[A-Za-z0-9_-]", 20],
  ...[..."pousr"].map(letter => ["gh" + letter + "_", "[A-Za-z0-9]", 20] as const),
  ["github_pat_", "[A-Za-z0-9_]", 20],
  ["AKIA", "[0-9A-Z]", 16, true],
  ["ASIA", "[0-9A-Z]", 16, true],
] as const;
const boundary = (prefix: string) => prefix === "sk-" ? String.raw`(?<![A-Za-z0-9_-])` : String.raw`\b`;
const bearer = String.raw`(?i:Authorization:\s*Bearer\s+)`;
const bearerValue = /[A-Za-z0-9._~+/=-]{16,}/g;
const generic = new RegExp([
  ...tokens.map(([prefix, chars, min, fixed]) => boundary(prefix) + prefix + chars + `{${min}${fixed ? "" : ","}}`),
  bearer + "(" + bearerValue.source + ")",
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/.source,
].join("|"), "g");

// Proper prefixes of a fixed, regex-safe literal. Never match the empty string.
function prefixes(value: string): string {
  return "(?:" + Array.from({ length: value.length - 1 }, (_, i) => value.slice(0, i + 1)).join("|") + ")";
}
const partial = new RegExp("(?:" + [
  ...tokens.map(([prefix, chars, min]) => boundary(prefix) + "(?:" + prefixes(prefix) + "|" + prefix + chars + "{0," + (min - 1) + "})"),
  String.raw`\b(?i:${prefixes("Authorization:")}|Authorization:\s*(?:${prefixes("Bearer")}|Bearer)?)`,
  bearer + "[A-Za-z0-9._~+/=-]{0,15}",
  prefixes("-----BEGIN "),
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY-{1,4})?/.source,
].join("|") + ")$");

function redact(text: string, streaming: boolean) {
  const ranges: Array<{ start: number; end: number }> = [];
  let bearers: Set<string> | undefined;
  for (const match of text.matchAll(generic)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    if (match[1]) (bearers ??= new Set()).add(match[1]);
  }
  // Once the header is gone, the archive can no longer learn its bare repeats.
  if (bearers) for (const match of text.matchAll(bearerValue)) {
    if (bearers.has(match[0])) ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  if (registeredSecrets.size) {
    cachedPattern ??= new RegExp("(?=(" + [...registeredSecrets].sort((a, b) => b.length - a.length)
      .map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + "))", "g");
    for (const match of text.matchAll(cachedPattern)) ranges.push({ start: match.index, end: match.index + match[1]!.length });
  }
  if (streaming) {
    let start = partial.exec(text)?.index ?? text.length;
    for (const secret of registeredSecrets) {
      for (let length = Math.min(secret.length - 1, text.length); length > text.length - start; length--) {
        if (text.endsWith(secret.slice(0, length))) { start = text.length - length; break; }
      }
    }
    if (start < text.length) ranges.push({ start, end: text.length });
  }
  // Match the original input independently: a shorter registered secret must
  // not hide a vendor prefix from the scanner or expose the rest of its value.
  if (!ranges.length) return { text, trailing: false };
  let result = "", cursor = 0;
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    if (start >= cursor) result += text.slice(cursor, start) + hidden;
    cursor = Math.max(cursor, end);
  }
  return { text: result + text.slice(cursor), trailing: cursor === text.length };
}

/** Preserve ordinary URLs/content; suitable for history and handoff text. */
export function redactSecrets(text: string): string {
  return redact(text, false).text;
}

/** Pass the cumulative stream, not isolated deltas. Resolve provisional
 * suffixes with redactSecrets only when the response is complete.
 */
export function redactStreamingSecrets(text: string): string {
  return redact(text, true).text;
}

/** A size-limited buffer must not flush in the middle of a growing match. */
export function redactStreamingBatch(text: string): string | undefined {
  const batch = redact(text, true);
  return batch.trailing ? undefined : batch.text;
}
