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
function secretPattern(): RegExp {
  if (cachedPattern) { cachedPattern.lastIndex = 0; return cachedPattern; }
  const exact = [...registeredSecrets].sort((a, b) => b.length - a.length)
    .map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Match the credential itself, not its enclosing URL: normal links remain useful.
  cachedPattern = new RegExp([...exact, String.raw`\bAIza[A-Za-z0-9_-]{20,}\b`].join("|"), "g");
  return cachedPattern;
}
/** Preserve ordinary URLs/content; suitable for history and handoff text. */
export function redactSecrets(text: string): string {
  return text.replace(secretPattern(), "[credential hidden]");
}
/** Withhold an ambiguous trailing prefix until the next chunk resolves it.
 * Even a one-character prefix is hidden temporarily; completed ordinary text uses redactSecrets.
 */
export function redactStreamingSecrets(text: string): string {
  let withheld = 0;
  for (const secret of registeredSecrets) {
    for (let length = Math.min(secret.length - 1, text.length); length > withheld; length--) {
      if (text.endsWith(secret.slice(0, length))) { withheld = length; break; }
    }
  }
  if (!withheld) return redactSecrets(text);
  let start = text.length - withheld;
  // Merge the withheld suffix with overlapping full matches. Otherwise periodic keys
  // or a short key that prefixes a longer one could expose the unmatched half.
  for (const match of text.matchAll(secretPattern()))
    if (match.index < start && match.index + match[0].length > start) start = match.index;
  return redactSecrets(text.slice(0, start)) + "[credential hidden]";
}
