import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

export const flag = { type: "boolean" } as const;
export const value = { type: "string" } as const;
export const brainFlags = { json: flag, "env-file": value };

/** Do not expose Node's argv excerpts (possibly credentials) or accept last-flag-wins. */
export function argumentsFor<const T extends ParseArgsOptionsConfig>(args: string[], options: T, positional = false) {
  try {
    const parsed = parseArgs({ args, options, tokens: true, allowPositionals: positional });
    const names = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind === "option-terminator" && !positional) throw new Error();
      if (token.kind !== "option") continue;
      if (names.has(token.name) || token.value === "" || token.value?.startsWith("--")) throw new Error();
      names.add(token.name);
    }
    return parsed;
  } catch { throw new Error("invalid_arguments"); }
}
