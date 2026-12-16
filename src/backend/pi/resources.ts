import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilePolicyError, isMissing, optionalStat, readBoundedFile, writeFileAtomic } from "../../core/safe-fs.js";

export function approvedPiExtensions(paths: readonly string[] = []): readonly string[] {
  if (!Array.isArray(paths)) throw new Error("invalid_pi_extension");
  const snapshot = [...paths];
  if (snapshot.some(path => typeof path !== "string" || !isAbsolute(path) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)))
    throw new Error("invalid_pi_extension");
  return snapshot;
}

/** Snapshot only provider configuration, never discovery settings or MCP overrides. */
export function copyPiProviderFiles(destination: string, source = join(os.homedir(), ".pi", "agent")) {
  if (!isAbsolute(source)) return; // An explicit empty value opts out of home fallback.
  try {
    if (!optionalStat(source)?.isDirectory()) return;
    for (const name of ["auth.json", "models.json"]) {
      let data: Buffer;
      try {
        ({ data } = readBoundedFile(join(source, name), 4 * 1024 * 1024,
          { noFollow: true, singleLink: true, rejectBinary: true }));
      } catch (error) {
        if (isMissing(error) || error instanceof FilePolicyError) continue;
        throw error;
      }
      writeFileAtomic(join(destination, name), data, { mode: 0o600, createOnly: true });
    }
  } catch { throw new Error("pi_provider_config_unavailable"); }
}

/** Source tests use TS; installed builds must use their adjacent compiled extension. */
export function piExtensionPath(): string {
  let path = fileURLToPath(new URL("./extension.js", import.meta.url));
  if (!existsSync(path) && import.meta.url.endsWith(".ts")) path = fileURLToPath(new URL("./extension.ts", import.meta.url));
  return realpathSync(path);
}
