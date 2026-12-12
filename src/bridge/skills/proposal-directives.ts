export const MAX_SKILL_PROPOSALS_PER_TURN = 5;

/** Extract and strip `[[skill-proposal: <64-hex-id>]]` lines outside fenced code blocks. */
export function extractSkillProposalDirectives(text: string): { text: string; proposalIds: string[]; truncated: number } {
  const proposalIds: string[] = [];
  const seen = new Set<string>();
  const lines: Array<{ raw: string; blank: boolean; removed?: boolean }> = [];
  let fence: { char: string; length: number } | undefined, truncated = 0, removed = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, "");
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      lines.push({ raw, blank: false });
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      lines.push({ raw, blank: false }); continue;
    }
    const match = /^\[\[skill-proposal:\s*([a-f0-9]{64})\s*\]\]$/i.exec(line.trim());
    if (match) {
      const id = match[1]!.toLowerCase();
      if (!seen.has(id)) {
        seen.add(id);
        if (proposalIds.length < MAX_SKILL_PROPOSALS_PER_TURN) proposalIds.push(id);
        else truncated++;
      }
      lines.push({ raw: "", blank: true, removed: true }); removed = true;
    } else lines.push({ raw, blank: !line.trim() });
  }
  if (!removed) return { text, proposalIds, truncated };
  let clean = "";
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.blank) { clean += lines[i++]!.raw; continue; }
    let end = i;
    while (end < lines.length && lines[end]!.blank) end++;
    const run = lines.slice(i, end);
    clean += run.some(l => l.removed)
      ? (i > 0 && end < lines.length ? run.find(l => !l.removed)?.raw ?? "" : "")
      : run.map(l => l.raw).join("");
    i = end;
  }
  return { text: clean, proposalIds, truncated };
}
