import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { acquireLock, inspectLock, LockError, optionalStat, type LockOptions, type LockStatus } from "../core/safe-fs.js";
import { canonicalPath } from "../path-utils.js";

export type InstanceLockDependencies = Omit<LockOptions, "payload">;
export type InstanceLockStatus = LockStatus;
export type InstanceLock = ReturnType<typeof acquireLock>;
export class InstanceLockError extends Error {
  constructor(readonly reason: "occupied" | "unsafe") { super("Instance lock " + reason + "."); }
}
export const instanceLockPath = (stateFile: string): string => resolve(dirname(canonicalPath(stateFile)), "wanda.lock");

function checkedPath(stateFile: string, deps: InstanceLockDependencies) {
  const parent = optionalStat(dirname(resolve(stateFile)), deps.fs ?? fs);
  if (parent && !parent.isDirectory()) throw new InstanceLockError("unsafe");
  return instanceLockPath(stateFile);
}

export function inspectInstanceLock(stateFile: string, deps: InstanceLockDependencies = {}): InstanceLockStatus {
  try { return inspectLock(checkedPath(stateFile, deps), deps); }
  catch { return "unknown"; }
}

export function acquireInstanceLock(stateFile: string, deps: InstanceLockDependencies = {}): InstanceLock {
  try { return acquireLock(checkedPath(stateFile, deps), deps); }
  catch (error) { throw new InstanceLockError(error instanceof LockError ? error.reason : "unsafe"); }
}
