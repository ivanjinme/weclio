import { lstatSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { optionalStat } from "../../core/safe-fs.js";
import { canonicalPath } from "../../core/paths.js";
import { truncateUtf8Lines } from "../../core/utf8.js";
import { cleanMemoryText } from "../memory/memory.js";
import { agentsSkillsLayout, MAX_SKILLS_LIST, skillScan, type SkillScan,
  sharedSkillsLayout, SKILL_FILENAME, SKILL_NAME_PATTERN, type SkillOptions, type SkillsRootLayout } from "./paths.js";
import { parseSkillDependencies, parseSkillFrontmatter } from "./metadata.js";

export const MAX_SKILL_BYTES = 32 * 1024;
export const MAX_SKILL_INDEX_SKILLS = 30;
export const MAX_SKILL_INDEX_BYTES = 4 * 1024;
export const MAX_KNOWLEDGE_SKILL_INDEX_BYTES = 12 * 1024;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const rootPath = (options: SkillOptions) => resolve(options.defaultCwd, ".agents", "skills");

export type SkillSource = "bot" | "shared" | "knowledge";
export interface BotSkill {
  source: SkillSource;
  name: string; filePath: string; description: string; bytes: number; subdirs: string[];
  invalidFrontmatter: boolean; nameMismatch: boolean; skipped: boolean;
  requires?: string[]; invalidRequires?: string[]; requiresTruncated?: boolean;
}
type SkillRead = { kind: "missing" | "skipped" } | { kind: "ok"; text: string; bytes: number; subdirs: string[]; digest: string };
export function loadSkill(options: SkillOptions, name: string, layout?: SkillsRootLayout): SkillRead {
  try { return loadScannedSkill(skillScan(options, layout), name); }
  catch { return { kind: "skipped" }; }
}
export function loadScannedSkill(scan: SkillScan, name: string): SkillRead {
  try {
    const value = scan.read(name, SKILL_FILENAME);
    if (!value) return { kind: "missing" };
    const subdirs = ["scripts", "references", "examples", "resources"].filter(dir =>
      optionalStat(resolve(scan.root, name, dir))?.isDirectory());
    return { kind: "ok", text: cleanMemoryText(value.text), bytes: value.stat.size, subdirs, digest: value.hash };
  } catch { return { kind: "skipped" }; }
}
/** Full bounded source for local diagnostics; unlike display reads this never truncates. */
export function readBotSkillSource(options: SkillOptions, name: string, layout?: SkillsRootLayout): SkillRead {
  return SKILL_NAME_PATTERN.test(name) ? loadSkill(options, name, layout) : { kind: "skipped" };
}
function knowledgeSkillVisible(options: SkillOptions, name: string): boolean {
  return options.knowledgeSkills === undefined || options.knowledgeSkills.includes(name);
}
export function describeSkill(source: SkillSource, name: string, filePath: string, result: SkillRead): BotSkill {
  const text = result.kind === "ok" ? result.text : "";
  const fm = parseSkillFrontmatter(text), deps = result.kind === "ok" ? parseSkillDependencies(text) : { bins: [], invalidBins: [], truncated: false };
  return { source, name, filePath, description: fm.description,
    bytes: result.kind === "ok" ? result.bytes : 0, subdirs: result.kind === "ok" ? result.subdirs : [],
    invalidFrontmatter: result.kind === "ok" && !fm.valid, nameMismatch: !!fm.name && fm.name !== name, skipped: result.kind !== "ok",
    ...(deps.bins.length ? { requires: deps.bins } : {}),
    ...(deps.invalidBins.length ? { invalidRequires: deps.invalidBins } : {}),
    ...(deps.truncated ? { requiresTruncated: true } : {}) };
}
function listSkillRoot(options: SkillOptions, source: SkillSource, layout?: SkillsRootLayout): { skills: BotSkill[]; truncatedList: boolean } {
  if (source === "knowledge" && options.knowledgeSkills?.length === 0) return { skills: [], truncatedList: false };
  try {
    const resolved = layout ?? agentsSkillsLayout(options.defaultCwd);
    const scan = skillScan(options, resolved);
    const names = readdirSync(resolved.root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && SKILL_NAME_PATTERN.test(entry.name))
      .map(entry => entry.name).filter(name => source !== "knowledge" || knowledgeSkillVisible(options, name)).sort();
    const skills = names.slice(0, MAX_SKILLS_LIST).map(name =>
      describeSkill(source, name, resolve(resolved.root, name, SKILL_FILENAME), loadScannedSkill(scan, name)));
    scan.checkComplete();
    return { skills, truncatedList: names.length > MAX_SKILLS_LIST };
  } catch { return { skills: [], truncatedList: false }; }
}
function entryAbsent(dir: string, name: string): boolean {
  try { lstatSync(resolve(dir, name)); return false; }
  catch (error) { return missing(error); }
}
/** Discovery only: write paths and snapshots remain bound to the Bot brain. Precedence: bot > shared > knowledge. */
export function discoverSkills(options: SkillOptions): { skills: BotSkill[]; truncatedList: boolean } {
  return mergeSkills(options, listSkillRoot(options, "bot"), sharedSkillsLayout(options));
}
function mergeSkills(options: SkillOptions, bot: { skills: BotSkill[]; truncatedList: boolean }, sharedLayout: SkillsRootLayout | undefined) {
  const skills = [...bot.skills];
  let truncatedList = bot.truncatedList;
  const botRoot = rootPath(options);
  if (sharedLayout && canonicalPath(sharedLayout.root) !== canonicalPath(botRoot)) {
    const shared = listSkillRoot(options, "shared", sharedLayout);
    truncatedList = truncatedList || shared.truncatedList;
    for (const skill of shared.skills) {
      if (entryAbsent(botRoot, skill.name)) skills.push(skill);
    }
  }
  if (options.knowledgeRoot && canonicalPath(options.knowledgeRoot) !== canonicalPath(options.defaultCwd)) {
    const knowledge = listSkillRoot({ ...options, defaultCwd: options.knowledgeRoot }, "knowledge");
    truncatedList = truncatedList || knowledge.truncatedList;
    // Check even names beyond earlier listing caps, so lower-precedence roots never shadow a higher-precedence skill.
    for (const skill of knowledge.skills) {
      if (entryAbsent(botRoot, skill.name) && (!sharedLayout || entryAbsent(sharedLayout.root, skill.name))) {
        skills.push(skill);
      }
    }
  }
  return { skills, truncatedList };
}
export function listBotSkills(options: SkillOptions): { skills: BotSkill[]; truncatedList: boolean } {
  const result = discoverSkills(options);
  return { skills: result.skills.slice(0, MAX_SKILLS_LIST),
    truncatedList: result.truncatedList || result.skills.length > MAX_SKILLS_LIST };
}
export interface SkillDependencyEntry { bin: string; skills: string[] }
export interface SkillDependencyInventory {
  bins: SkillDependencyEntry[];
  invalidSkills: string[];
  truncatedDepsSkills: string[];
  skillCount: number;
  truncatedList: boolean;
}
/** Read-only inventory of declared external CLI command dependencies across active Bot and knowledge skills. */
export function collectSkillDependencies(options: SkillOptions): SkillDependencyInventory {
  const { skills, truncatedList } = discoverSkills(options);
  const byBin = new Map<string, Set<string>>();
  const invalidSkills: string[] = [];
  const truncatedDepsSkills: string[] = [];
  let skillCount = 0;
  for (const skill of skills) {
    if (skill.skipped) continue;
    if (skill.invalidRequires?.length) invalidSkills.push(skill.name);
    if (skill.requiresTruncated) truncatedDepsSkills.push(skill.name);
    if (!skill.requires?.length) continue;
    skillCount++;
    for (const bin of skill.requires) {
      let set = byBin.get(bin);
      if (!set) { set = new Set(); byBin.set(bin, set); }
      set.add(skill.name);
    }
  }
  const bins = [...byBin.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bin, names]) => ({ bin, skills: [...names].sort() }));
  return { bins, invalidSkills: invalidSkills.sort(), truncatedDepsSkills: truncatedDepsSkills.sort(), skillCount, truncatedList };
}
export type ReadBotSkill = { kind: "invalid-name" | "missing" | "skipped" } | {
  kind: "ok"; name: string; filePath: string; source: SkillSource; text: string; bytes: number; limit: number; truncated: boolean; description: string; subdirs: string[];
};
export function readBotSkill(options: SkillOptions, rawName: string): ReadBotSkill {
  const name = rawName.trim();
  if (!SKILL_NAME_PATTERN.test(name)) return { kind: "invalid-name" };
  let source: SkillSource = "bot";
  let skillRoot = rootPath(options);
  let result = loadSkill(options, name);
  const sharedLayout = sharedSkillsLayout(options);
  if (result.kind === "missing" && sharedLayout) {
    // A present but incomplete/unsafe Bot skill must not silently resolve to a lower-precedence source.
    try { lstatSync(resolve(rootPath(options), name)); return result; }
    catch (error) { if (!missing(error)) return { kind: "skipped" }; }
    source = "shared";
    skillRoot = sharedLayout.root;
    result = loadSkill(options, name, sharedLayout);
  }
  if (result.kind === "missing" && options.knowledgeRoot && knowledgeSkillVisible(options, name)) {
    try { lstatSync(resolve(rootPath(options), name)); return result; }
    catch (error) { if (!missing(error)) return { kind: "skipped" }; }
    if (sharedLayout) {
      try { lstatSync(resolve(sharedLayout.root, name)); return result; }
      catch (error) { if (!missing(error)) return { kind: "skipped" }; }
    }
    const scope = { ...options, defaultCwd: options.knowledgeRoot };
    source = "knowledge";
    skillRoot = rootPath(scope);
    result = loadSkill(scope, name);
  }
  if (result.kind !== "ok") return result;
  const truncated = Buffer.byteLength(result.text) > MAX_SKILL_BYTES;
  return { ...result, name, source, filePath: resolve(skillRoot, name, SKILL_FILENAME), text: truncated ? truncateUtf8Lines(result.text, MAX_SKILL_BYTES) : result.text,
    limit: MAX_SKILL_BYTES, truncated, description: parseSkillFrontmatter(result.text).description };
}
export function skillDescription(text: string): string {
  return Array.from(cleanMemoryText(text).replace(/\s+/gu, " ")).slice(0, 160).join("");
}

export function buildCrossCwdSkillIndex(options: SkillOptions, sessionCwd?: string, includeLocal = false): string {
  return indexScannedSkills(options, sessionCwd, includeLocal);
}
export function indexScannedSkills(options: SkillOptions, sessionCwd: string | undefined, includeLocal: boolean, botSkills?: BotSkill[]): string {
  try {
    if (!sessionCwd) return "";
    const cwd = canonicalPath(sessionCwd);
    const shared = sharedSkillsLayout(options), brain = canonicalPath(options.defaultCwd);
    if (!includeLocal && !options.knowledgeRoot && !shared && cwd === brain) return "";
    const bot = botSkills ? { skills: botSkills, truncatedList: false } : listSkillRoot(options, "bot");
    const { skills, truncatedList } = mergeSkills(options, bot, shared);
    const knowledge = options.knowledgeRoot && canonicalPath(options.knowledgeRoot);
    const usable = skills.filter(skill => !skill.skipped && (includeLocal ? !skill.invalidFrontmatter && !skill.nameMismatch :
      skill.source === "shared" ||
      cwd !== (skill.source === "knowledge" ? knowledge : brain)
    ));
    if (!usable.length) return "";
    const showSource = Boolean(options.knowledgeRoot) || usable.some(skill => skill.source === "shared");
    const lines: string[] = [];
    const note = (count: number) => `[… ${count}${truncatedList ? "+" : ""} skills omitted]`;
    const byteBudget = options.knowledgeRoot || usable.some(skill => skill.source === "shared") ? MAX_KNOWLEDGE_SKILL_INDEX_BYTES : MAX_SKILL_INDEX_BYTES;
    for (const skill of usable.slice(0, MAX_SKILL_INDEX_SKILLS)) {
      // Paths with embedded line/control characters cannot form a trustworthy single-line index.
      if (cleanMemoryText(skill.filePath).replace(/\s+/gu, " ") !== skill.filePath) break;
      const line = `- ${skill.name}${showSource ? ` [${skill.source}]` : ""}: ${skillDescription(skill.description) || "No description"} (${skill.filePath})`;
      const remaining = usable.length - lines.length - 1;
      const candidate = [...lines, line, ...(remaining || truncatedList ? [note(remaining)] : [])].join("\n");
      if (Buffer.byteLength(candidate) > byteBudget) break;
      lines.push(line);
    }
    const omitted = usable.length - lines.length;
    if (omitted || truncatedList) lines.push(note(omitted));
    return lines.join("\n");
  } catch { return ""; }
}
