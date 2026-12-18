// Also loaded by the portable policy extension: no Node imports here.
export interface PreWriteSnapshotPolicy {
  dir: string;
  relativeTo: string;
  lockPath: string;
  includePaths: readonly string[];
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxPerFile?: number;
  minKeepPerFile?: number;
}
export type SnapshotPolicy = Readonly<Required<PreWriteSnapshotPolicy>>;

const defaults = { maxFileBytes: 1048576, maxTotalBytes: 20971520, maxPerFile: 10, minKeepPerFile: 1 };
const allowed = new Set(["dir", "relativeTo", "lockPath", "includePaths", ...Object.keys(defaults)]);
function invalid(): never { throw new Error("invalid_snapshot_policy"); }
function absolute(path: string) {
  if (typeof path !== "string" || !path.startsWith("/") || !path.isWellFormed() || path.trim() !== path ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u.test(path) || path.split("/").includes("..")) invalid();
  return "/" + path.split("/").filter(part => part && part !== ".").join("/");
}

export function normalizeSnapshotPolicy(input: PreWriteSnapshotPolicy): SnapshotPolicy {
  if (!input || typeof input !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) invalid();
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.has(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key)!, "value")) invalid();
  }
  const dir = absolute(input.dir), lockPath = absolute(input.lockPath), relativeTo = absolute(input.relativeTo);
  if (dir === "/" || lockPath === "/" || lockPath === dir || !Array.isArray(input.includePaths) || !input.includePaths.length) invalid();
  const paths = new Set<string>();
  for (let i = 0; i < input.includePaths.length; i++) {
    const path = absolute(Object.getOwnPropertyDescriptor(input.includePaths, i)?.value);
    if (relativeTo !== "/" && path !== relativeTo && !path.startsWith(relativeTo + "/")) invalid();
    paths.add(path);
  }
  const limits = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    const value = input[key] === undefined ? defaults[key] : input[key];
    if (!Number.isSafeInteger(value) || value < 1) invalid();
    limits[key] = value;
  }
  if (limits.minKeepPerFile > limits.maxPerFile) invalid();
  return Object.freeze({ dir, relativeTo, lockPath, includePaths: Object.freeze([...paths].sort()), ...limits });
}
