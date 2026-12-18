import type { Locale } from "../../i18n.js";
import { scanSkillScriptWarnings } from "./skills.js";
import { scanSkillRegressionWarnings, type SkillProposal, type SkillHistoryEntry } from "./store.js";

export type Change = SkillProposal | SkillHistoryEntry;
export const changeId = (c: Change) => "proposalId" in c ? c.proposalId : c.entryId;
export function summary(c: Change, locale: Locale) {
  const action = "action" in c ? c.action : c.kind;
  const label = locale === "en" ? action : {
    zh: { create: "创建", update: "更新", delete: "删除", rollback: "回滚" },
    "zh-TW": { create: "建立", update: "更新", delete: "刪除", rollback: "還原" },
  }[locale][action];
  return changeId(c) + " · " + label + " · " + c.name;
}

// One changed span, including every added and removed line, without a quadratic LCS table.
export function buildSkillDiff(before: string, after: string) {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  return ["@@ " + (start + 1) + " @@", ...a.slice(start, a.length - end).map(l => "- " + l),
    ...b.slice(start, b.length - end).map(l => "+ " + l)].join("\n");
}

export function details(c: Change, locale: Locale, cli = true) {
  const zh = locale !== "en", proposal = "proposalId" in c;
  const out = [summary(c, locale), (zh ? "原因：" : "Reason: ") + c.rationale,
    proposal ? (zh ? "到期：" : "Expires: ") + c.expiresAt : c.recordedAt];
  for (const [path, prev] of Object.entries(c.before.files)) {
    const next = c.after.files[path];
    if (prev?.content === next?.content && prev?.executable === next?.executable) continue;
    const mode = (f: typeof prev | undefined) => !f ? "—" : f.executable ? "0700" : "0600";
    out.push("\n" + path + " · " + mode(prev) + " → " + mode(next));
    const target = proposal ? next : prev;
    const warnings = path.startsWith("scripts/") && target ? scanSkillScriptWarnings(target.content) :
      path === "SKILL.md" && prev && next ? scanSkillRegressionWarnings(proposal ? prev.content : next.content, target!.content) : [];
    if (warnings.length) out.push((locale === "zh-TW" ? "⚠ 風險：" : zh ? "⚠ 风险：" : "⚠ Risk: ") + warnings.join(", "));
    if (prev?.content !== next?.content) out.push(buildSkillDiff(prev?.content ?? "", next?.content ?? ""));
  }
  if (!proposal) out.push(locale === "zh-TW" ? "還原會撤銷以上變更。" : zh ? "回滚将反向应用以上变更。" : "Rollback reverses the changes above.");
  if (cli) out.push("wanda skills " + (proposal ? "approve " : "rollback ") + changeId(c));
  return out.join("\n");
}
