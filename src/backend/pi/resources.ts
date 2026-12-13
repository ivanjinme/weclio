import { existsSync, readdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { readBoundedFile } from "../../core/safe-fs.js";
import { verifySkillRoot, inspectSharedSkillsRoot } from "../../bridge/skills/skills.js";
export { verifiedSkillRoot as piPrivateSkills } from "../../bridge/skills/skills.js";
import { MAX_SKILL_FILE_BYTES, MAX_SKILLS_LIST, parseSkillFrontmatter, SKILL_FILENAME, SKILL_NAME_PATTERN } from "../../bridge/skills/skills.js";

/** Source tests use TS; installed builds must use their adjacent compiled extension. */
export function piExtensionPath(): string {
  let path = fileURLToPath(new URL("./extension.js", import.meta.url));
  if (!existsSync(path) && import.meta.url.endsWith(".ts")) path = fileURLToPath(new URL("./extension.ts", import.meta.url));
  return realpathSync(path);
}

export function piSharedSkills(options: BrainMcpOptions & { wandaHome?: string; sharedContextEnabled?: boolean }): string | undefined {
  const o = { ...options, allowedRoots: options.allowedCwdRoots };
  const shared = inspectSharedSkillsRoot(o);
  try { if (shared.kind === "ok") return verifySkillRoot(o, shared.layout, true); } catch { return; }
}

function readSafeSkillText(filePath: string): string | undefined {
  try {
    const { data } = readBoundedFile(filePath, MAX_SKILL_FILE_BYTES, { singleLink: true, noFollow: true, rejectBinary: true });
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch { return undefined; }
}

/**
 * Resolves exact Pi --skill paths honoring bot > shared precedence with strict no-fallthrough:
 * - If the private skill tree exists but is unsafe, fail closed for both private and shared trees so shadowed shared copies never resurface.
 * - Any entry present in the private skills directory (even without SKILL.md) AND any frontmatter `name` declared by a private skill blocks the same-named shared skill.
 * - Shared skills are verified to have valid frontmatter whose `name` matches the directory name (preventing a shared `bar/SKILL.md` with `name: foo` from bypassing a private `foo/` placeholder).
 */
export function piSkillPaths(options: BrainMcpOptions & { wandaHome?: string; sharedContextEnabled?: boolean }): string[] {
  let privateRoot: string | undefined;
  try { privateRoot = verifySkillRoot({ ...options, allowedRoots: options.allowedCwdRoots }, undefined, true); }
  catch { return []; }
  const result: string[] = [];
  const occupied = new Set<string>();
  if (privateRoot) {
    result.push(privateRoot);
    try {
      for (const entry of readdirSync(privateRoot)) {
        occupied.add(entry);
        const text = readSafeSkillText(resolve(privateRoot, entry, SKILL_FILENAME));
        if (text) {
          const fm = parseSkillFrontmatter(text);
          if (fm.name) occupied.add(fm.name);
        }
      }
    } catch { return []; }
  }
  const sharedRoot = piSharedSkills(options);
  if (!sharedRoot) return result;
  try {
    const names = readdirSync(sharedRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && SKILL_NAME_PATTERN.test(entry.name) && !occupied.has(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, MAX_SKILLS_LIST);
    for (const name of names) {
      const skillFile = resolve(sharedRoot, name, SKILL_FILENAME);
      const text = readSafeSkillText(skillFile);
      if (!text) continue;
      const fm = parseSkillFrontmatter(text);
      if (!fm.valid || fm.name !== name || occupied.has(fm.name)) continue;
      result.push(skillFile);
    }
  } catch { /* fail closed for shared entries */ }
  return result;
}
