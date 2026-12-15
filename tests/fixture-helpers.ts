import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TestContext } from "node:test";

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export async function until(predicate: () => unknown, timeout = 4000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("test wait timed out"); await sleep(5); }
}
export function deferred<T = void>() { return Promise.withResolvers<T>(); }

// TestContext.after hooks run in registration order. A later scheduler or manager
// shutdown may recreate state after per-test removal. Sweep only our own paths at exit.
const ownedDirs = new Set<string>();
function cleanupOnExit() {
  for (const dir of ownedDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort at exit */ }
  }
}

export function temp(t: TestContext, beforeRemove?: () => Promise<void>): string {
  const path = mkdtempSync(resolve("tests", ".tmp-"));
  if (!ownedDirs.size) process.once("exit", cleanupOnExit);
  ownedDirs.add(path);
  t.after(async () => {
    try { await beforeRemove?.(); }
    finally { rmSync(path, { recursive: true, force: true }); }
  });
  return path;
}

export function workspaceFixture(t: TestContext, name = "work") {
  const root = temp(t), cwd = resolve(root, name), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd);
  return { root, cwd, stateFile, options: { defaultCwd: cwd, allowedRoots: [root], stateFile } };
}

export function brainEnv({ root, cwd, stateFile }: { root: string; cwd: string; stateFile: string }) {
  return { DEFAULT_CWD: cwd, STATE_FILE: stateFile, ALLOWED_CWD_ROOTS: root };
}

export function knowledgeFixture(t: TestContext, name = "knowledge", userId = "987654321") {
  const h = workspaceFixture(t, "brain"), knowledgeRoot = resolve(h.root, name);
  mkdirSync(knowledgeRoot);
  const env = { ...brainEnv(h), KNOWLEDGE_ROOT: knowledgeRoot, TELEGRAM_BOT_TOKEN: "42:offline-test-only",
    TELEGRAM_ALLOWED_USER_IDS: userId, AUTO_SEED_SKILL_MANAGER: "false", WANDA_MCP_ENABLED: "false" };
  return { root: h.root, defaultCwd: h.cwd, stateFile: h.stateFile, knowledgeRoot, options: { ...h.options, knowledgeRoot }, env };
}

export function writeNote(root: string, rel: string, content: string | Buffer, mtime?: string | number) {
  const path = resolve(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mtime !== undefined) {
    const time = typeof mtime === "string" ? new Date(mtime) : mtime;
    utimesSync(path, time, time);
  }
  return path;
}
