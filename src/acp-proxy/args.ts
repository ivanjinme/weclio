/** Only fixed diagnostics: argv may contain credentials. */
export class ProxyArgumentError extends Error {}

export function parseProxyOptions(args: readonly string[]) {
  const forwardArgs: string[] = [];
  let acp = false, envFile: string | undefined, envCount = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      // The legacy delimiter belongs to agy, including the delimiter itself.
      for (; i < args.length; i++) forwardArgs.push(args[i]!);
      break;
    }
    if (arg === "--exec" || arg.startsWith("--exec=")) {
      if (forwardArgs.length || envCount > 1)
        throw new ProxyArgumentError("Only one optional --env-file may precede --exec.");
      const command = arg === "--exec" ? args[++i] : arg.slice("--exec=".length);
      if (!command?.trim() || command.startsWith("-") || !command.isWellFormed() || /\p{Cc}/u.test(command))
        throw new ProxyArgumentError("Expected a valid executable after --exec.");
      return { mode: "generic" as const, acp: true, command, envFile, forwardArgs: args.slice(i + 1) };
    }
    if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      envFile = arg === "--env-file" ? args[++i] : arg.slice("--env-file=".length);
      if (!envFile || envFile.startsWith("--")) throw new ProxyArgumentError("Missing --env-file path.");
      envCount++;
      continue;
    }
    if (arg === "acp") acp = true;
    forwardArgs.push(arg);
  }
  return { mode: "agy" as const, acp, envFile, forwardArgs };
}
