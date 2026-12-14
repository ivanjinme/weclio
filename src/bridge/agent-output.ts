import { fenceScanner } from "../core/fences.js";

export const MAX_SKILL_PROPOSALS_PER_TURN = 5;
export const MAX_OUTBOUND_FILES_PER_TURN = 10;
export const MAX_CAPTION_LENGTH = 1024;
export interface OutboundFileRequest { rawPath: string; caption?: string }

/** Join raw segments before the consumer applies its own streaming or final redaction. */
export function joinOutputSegments({ completedSegments, currentSegmentText }: {
  completedSegments: readonly string[]; currentSegmentText: string;
}): string {
  return [...completedSegments, currentSegmentText].filter(s => s.trim().length > 0).join("\n\n");
}

export function cleanCaption(caption?: string): string | undefined {
  return caption?.replace(/[\x00-\x1f]/g, "").trim().slice(0, MAX_CAPTION_LENGTH) || undefined;
}
export function parseOutboundRequest(body: string): OutboundFileRequest {
  const pipe = body.indexOf("|");
  const rawPath = (pipe < 0 ? body : body.slice(0, pipe)).trim();
  const caption = cleanCaption(pipe < 0 ? undefined : body.slice(pipe + 1));
  return { rawPath, ...(caption ? { caption } : {}) };
}

function stripDirectives(text: string, consume: (line: string) => boolean): string {
  const lines: Array<{ raw: string; blank: boolean; removed?: boolean }> = [];
  const fenced = fenceScanner();
  let removed = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, "");
    if (fenced(line)) { lines.push({ raw, blank: false }); continue; }
    if (consume(line.trim())) {
      lines.push({ raw: "", blank: true, removed: true }); removed = true;
    } else lines.push({ raw, blank: !line.trim() });
  }
  if (!removed) return text;
  // Only collapse whitespace runs touched by a removed directive, never unrelated paragraphs.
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
  return clean;
}

/** Extract and strip standalone proposal IDs outside fenced code blocks. */
export function extractSkillProposalDirectives(text: string): { text: string; proposalIds: string[]; truncated: number } {
  const proposalIds: string[] = [];
  if (!/\[\[skill-proposal:/i.test(text)) return { text, proposalIds, truncated: 0 };
  const seen = new Set<string>();
  let truncated = 0;
  const clean = stripDirectives(text, line => {
    const match = /^\[\[skill-proposal:\s*([a-f0-9]{8})\s*\]\]$/i.exec(line);
    if (!match) return false;
    const id = match[1]!.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      if (proposalIds.length < MAX_SKILL_PROPOSALS_PER_TURN) proposalIds.push(id);
      else truncated++;
    }
    return true;
  });
  return { text: clean, proposalIds, truncated };
}

export function extractOutboundFiles(text: string): { text: string; requests: OutboundFileRequest[]; truncated: number } {
  const requests: OutboundFileRequest[] = [];
  if (!text.includes("[[send-file:")) return { text, requests, truncated: 0 };
  let truncated = 0;
  const clean = stripDirectives(text, line => {
    const match = /^\[\[send-file:\s*(.+?)\s*\]\]$/.exec(line);
    if (!match) return false;
    const request = parseOutboundRequest(match[1]!);
    if (request.rawPath) {
      if (requests.length < MAX_OUTBOUND_FILES_PER_TURN) requests.push(request); else truncated++;
    }
    return true;
  });
  return { text: clean, requests, truncated };
}

/** Keep proposal-first whitespace semantics. Extraction never authorizes delivery. */
export function parseAgentOutput(text: string) {
  const proposals = extractSkillProposalDirectives(text);
  return { proposals, outbound: extractOutboundFiles(proposals.text) };
}
