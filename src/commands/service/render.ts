import { isAbsolute } from "node:path";
import { fail, clean, validateLabel, isTransient } from "./environment.js";

export interface RenderOptions {
  label: string; nodePath: string; envFile: string; distEntry: string; repoRoot: string;
  logFile: string; path: string[]; description?: string;
}
export function persistentPath(paths: string[]): string {
  return [...new Set(paths.filter(p => isAbsolute(p) && !isTransient(p)).map(clean))].join(":");
}
export function validateRender(o: RenderOptions): void {
  validateLabel(o.label);
  for (const path of [o.nodePath, o.envFile, o.distEntry, o.repoRoot, o.logFile]) {
    if (!isAbsolute(clean(path))) fail("Service paths must be absolute.");
  }
  for (const path of o.path) clean(path);
}
