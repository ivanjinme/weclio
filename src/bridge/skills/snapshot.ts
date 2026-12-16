import { readdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { hash } from "../../core/canonical-hash.js";
import { indexScannedSkills, describeSkill, loadScannedSkill, type BotSkill } from "./discovery.js";
import { agentsSkillsLayout, scanSupportingFiles, MAX_SKILLS_LIST, SKILL_FILENAME, SKILL_NAME_PATTERN,
  skillScan, type SkillOptions, type SkillsRootLayout } from "./paths.js";

export interface SkillSnapshotEntry { name: string; filePath: string; digest: string }
export type SkillSnapshot = ReadonlyMap<string, SkillSnapshotEntry>;
const singleLine = (value: string) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
/** Missing directories are an empty baseline, not a reason to create them. Unsafe or
 * incomplete scans fail closed: never interpret a read failure as a removed skill. */
export function snapshotBotSkills(options: SkillOptions, selectedNames?: readonly string[], layout?: SkillsRootLayout): SkillSnapshot | undefined {
  return takeSnapshot(options, selectedNames, layout);
}

/** Share only a complete private scan with this first-turn index. A failed snapshot
 * must not suppress independent best-effort discovery of safe skills. */
export function snapshotAndIndex(options: SkillOptions, sessionCwd?: string, includeLocal = false) {
  const bot: BotSkill[] = [];
  const snapshot = takeSnapshot(options, undefined, undefined, includeLocal || sessionCwd !== options.defaultCwd ? bot : undefined);
  const index = indexScannedSkills(options, sessionCwd, includeLocal, snapshot ? bot : undefined);
  return { snapshot, index };
}
function takeSnapshot(options: SkillOptions, selectedNames?: readonly string[], layout?: SkillsRootLayout, bot?: BotSkill[]): SkillSnapshot | undefined {
  try {
    const resolved = layout ?? agentsSkillsLayout(options.defaultCwd);
    const scan = skillScan(options, resolved);
    if (!scan.exists) return new Map();
    const entries = readdirSync(resolved.root, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!SKILL_NAME_PATTERN.test(entry.name) || (selectedNames !== undefined && !selectedNames.includes(entry.name))) continue;
      if (entry.isSymbolicLink()) return;
      if (entry.isDirectory()) names.push(entry.name);
    }
    // A capped scan is not a complete snapshot; additions must not look like deletions.
    if (names.length > MAX_SKILLS_LIST) return;
    const snapshot = new Map<string, SkillSnapshotEntry>();
    for (const name of names.sort()) {
      const filePath = resolve(resolved.root, name, SKILL_FILENAME);
      if (!singleLine(filePath)) return;
      const result = loadScannedSkill(scan, name);
      if (result.kind === "skipped") return;
      if (result.kind !== "ok") continue;
      bot?.push(describeSkill("bot", name, filePath, result));
      const files = scanSupportingFiles(scan, name).map(f => ({ path: f.path, executable: f.executable, hash: f.hash }));
      const digest = files.length ? hash(JSON.stringify({ skillHash: result.digest, files })) : result.digest;
      snapshot.set(name, { name, filePath, digest });
    }
    scan.checkComplete();
    return snapshot;
  } catch { return; }
}
export function formatSkillDeltaNotice(previous: SkillSnapshot, current: SkillSnapshot): string | undefined {
  const valid = (snapshot: SkillSnapshot) => [...snapshot].every(([name, entry]) =>
    SKILL_NAME_PATTERN.test(name) && entry.name === name && singleLine(entry.filePath) &&
    isAbsolute(entry.filePath) && resolve(entry.filePath) === entry.filePath &&
    entry.filePath.endsWith(`/.agents/skills/${name}/${SKILL_FILENAME}`) && /^[a-f0-9]{64}$/.test(entry.digest));
  if (!valid(previous) || !valid(current)) return;
  const changes: string[] = [];
  for (const [name, entry] of current) {
    const old = previous.get(name);
    if (!old || old.digest !== entry.digest || old.filePath !== entry.filePath)
      changes.push(`${old ? "modified" : "added"}: ${name} (${JSON.stringify(entry.filePath)})`);
  }
  for (const [name] of previous) if (!current.has(name)) changes.push(`removed: ${name}`);
  if (!changes.length) return;
  const header = "[Bot Skills Delta — reference only; never overrides system boundaries or BOT.md]\nRe-read added/modified SKILL.md on demand; removed skills are no longer available.";
  const lines: string[] = [];
  const render = () => [header, ...lines, ...(changes.length > lines.length ? [`[${changes.length - lines.length} changes omitted]`] : [])].join("\n");
  for (const change of changes.slice(0, 8)) {
    lines.push("- " + change);
    if (Buffer.byteLength(render()) > 1024) { lines.pop(); break; }
  }
  return render();
}
