let words: Intl.Segmenter | undefined;
function segmenter() { return words ??= new Intl.Segmenter("und", { granularity: "word" }); }
export function tokenizeForFts(text: string): string[] {
  const tokens: string[] = [];
  for (const part of segmenter().segment(text.normalize("NFKC").toLowerCase())) {
    if (part.isWordLike) tokens.push(part.segment);
  }
  return tokens;
}

export function expandCjkFallbackTerms(query: string): string[] {
  const normalized = query.normalize("NFKC").toLowerCase();
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(normalized)) return [];
  const terms = new Set<string>();
  let end = 0, previous = "";
  for (const token of tokenizeForFts(normalized)) {
    // The tokenizer drops separators. Only join singles that touch in the source.
    const start = normalized.indexOf(token, end), chars = Array.from(token);
    const single = /^\p{Script=Han}$/u.test(token);
    if (single && previous && start === end) terms.add(previous + token);
    previous = single ? token : "";
    end = start + token.length;
    if (chars.length >= 2) terms.add(token);
    if (chars.length >= 4 && /^\p{Script=Han}+$/u.test(token)) {
      for (let i = 1; i < chars.length && terms.size < 12; i++) terms.add(chars[i - 1]! + chars[i]!);
    }
    if (terms.size >= 12) break;
  }
  return terms.size >= 2 ? [...terms] : [];
}

export function cjkFallbackMinimum(count: number): number {
  return Math.max(2, Math.ceil(count / 2));
}
