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
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:(-----END [A-Z0-9 ]*PRIVATE KEY-----)|$)/.source,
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

const maxCarry = 8192;
export interface SecretStreamState {
  carryTail: string;
  inPemBlock: boolean;
  // An exceptionally long registered prefix already has storage in the registry.
  registeredPrefix?: { secret: string; length: number };
}

function scan(text: string, streaming: boolean, idle = false) {
  let tail = text.length, inPemBlock = false, registeredPrefix: SecretStreamState["registeredPrefix"];
  const ranges: Array<{ start: number; end: number }> = [];
  let bearers: Set<string> | undefined;
  for (const match of text.matchAll(generic)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    if (match.index + match[0].length === text.length && !match[2]) {
      tail = match.index;
      inPemBlock = match[0].startsWith("-----BEGIN ");
    }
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
    tail = Math.min(tail, start);
    // One ordinary initial ("Plan A", "done -") may be shown, but retain
    // it as context. Registered prefixes are checked separately, even at length one.
    if (idle && start === text.length - 1) start = text.length;
    for (const secret of registeredSecrets) {
      for (let length = Math.min(secret.length - 1, text.length); length > text.length - start; length--) {
        if (text.endsWith(secret.slice(0, length))) {
          start = text.length - length;
          if (length > maxCarry) registeredPrefix = { secret, length };
          break;
        }
      }
    }
    tail = Math.min(tail, start);
    if (start < text.length) ranges.push({ start, end: text.length });
  }
  return { ranges, tail, inPemBlock, registeredPrefix };
}

function redact(text: string, streaming: boolean, preserveLines = false, state?: SecretStreamState, idle = false) {
  const saved = state?.registeredPrefix, continuingPem = state?.inPemBlock;
  const prefix = saved ? saved.secret.slice(0, saved.length) :
    (state?.inPemBlock ? "-----BEGIN PRIVATE KEY-----\n" : "") + (state?.carryTail ?? "");
  const input = prefix + text;
  const found = scan(input, streaming, idle);
  const { ranges } = found;
  if (prefix && !state?.inPemBlock) {
    // A previous suffix can also be unrelated to a new message. Do not let
    // it remove a word boundary needed to recognize a fresh vendor key.
    const fresh = scan(text, streaming, idle);
    for (const range of fresh.ranges) ranges.push({ start: prefix.length + range.start, end: prefix.length + range.end });
    if (fresh.tail + prefix.length < found.tail) {
      found.tail = fresh.tail + prefix.length;
      found.registeredPrefix = fresh.registeredPrefix;
    }
    found.inPemBlock ||= fresh.inPemBlock;
  }
  if (state) {
    state.inPemBlock = found.inPemBlock;
    state.registeredPrefix = found.inPemBlock ? undefined : found.registeredPrefix;
    const tail = input.slice(found.tail);
    // A synthetic PEM opener above preserves arbitrarily long bodies. For
    // long vendor tokens retain both their identifying prefix and their end.
    state.carryTail = found.inPemBlock ? tail.slice(-maxCarry) : !streaming || state.registeredPrefix ? "" :
      tail.length <= maxCarry ? tail : tail.slice(0, maxCarry / 2) + tail.slice(-maxCarry / 2);
  }
  // Match the original input independently: a shorter registered secret must
  // not hide a vendor prefix from the scanner or expose the rest of its value.
  if (!ranges.length) return { text, trailing: false };
  let result = "", cursor = prefix.length;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const start = Math.max(range.start, prefix.length), end = range.end;
    if (end <= prefix.length) continue;
    if (start >= cursor && !(continuingPem && range.start < prefix.length)) result += input.slice(cursor, start) + hidden;
    if (preserveLines && end > cursor) {
      const lines = input.slice(Math.max(cursor, start), end).match(/\n/g)?.length ?? 0;
      result += ("\n" + hidden).repeat(lines);
    }
    cursor = Math.max(cursor, end);
  }
  return { text: result + input.slice(cursor), trailing: cursor === input.length };
}

/** Preserve ordinary URLs/content; suitable for history and handoff text. */
export function redactSecrets(text: string): string {
  return redact(text, false).text;
}

/** Mask a complete file before selecting lines or excerpts, keeping source line numbers intact. */
export function redactSecretsPreserveLines(text: string): string {
  return redact(text, false, true).text;
}

/** Pass the cumulative stream, not isolated deltas. Resolve provisional
 * suffixes with redactSecrets only when the response is complete.
 */
export function redactStreamingSecrets(text: string): string {
  return redact(text, true).text;
}

/** Return only the new, safe portion. Live previews also withhold single-character prefixes. */
export function redactSettledSecrets(text: string, state: SecretStreamState, final: boolean, idle = true): string {
  return redact(text, !final, false, state, idle).text;
}

/** A size-limited buffer must not flush in the middle of a growing match. */
export function redactStreamingBatch(text: string): string | undefined {
  const batch = redact(text, true);
  return batch.trailing ? undefined : batch.text;
}
