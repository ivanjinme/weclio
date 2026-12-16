import type { Readable, Writable } from "node:stream";
import { isAbsolute } from "node:path";
import { SandboxedFsError, sandboxedEdit, sandboxedList, sandboxedRead, sandboxedSearch, sandboxedWrite,
  type SandboxedFsPolicy } from "../core/sandboxed-fs.js";
import { redactSecrets } from "../core/secrets.js";
import { isSensitivePath } from "../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../policy/state-paths.js";
import { isSandboxedFsTool, SANDBOXED_FS_MCP_SERVER_NAME, type SandboxedFsToolName } from "../policy/sandboxed-fs-tools.js";
import { fsInputs, SANDBOXED_FS_TOOL_SCHEMAS } from "../sandboxed-fs-tool-schemas.js";
import { ToolSession, runToolSession } from "./protocol.js";

type Options = SandboxedFsPolicy & { stateFile?: string };
function invoke(name: SandboxedFsToolName, args: unknown, policy: SandboxedFsPolicy) {
  switch (name) {
    case "fs_read": {
      const a = fsInputs.fs_read.parse(args);
      return { content: sandboxedRead(a.path, policy, a).content };
    }
    case "fs_write": {
      const a = fsInputs.fs_write.parse(args);
      const { uncertain } = sandboxedWrite(a.path, a.content, policy, a);
      return { written: true, uncertain };
    }
    case "fs_edit": {
      const a = fsInputs.fs_edit.parse(args);
      const { replacements, uncertain } = sandboxedEdit(a.path, a, policy);
      return { replacements, uncertain };
    }
    case "fs_list": {
      const a = fsInputs.fs_list.parse(args);
      return { entries: sandboxedList(a.path, policy, a) };
    }
    case "fs_search": {
      const a = fsInputs.fs_search.parse(args);
      return { matches: sandboxedSearch(a.path, a.query, policy, a) };
    }
  }
}

export class SandboxedFsMcpSession extends ToolSession {
  protected readonly serverName = SANDBOXED_FS_MCP_SERVER_NAME;
  private readonly policy: SandboxedFsPolicy;
  constructor(options: Options) {
    super();
    const states = options.stateFile ? protectedStatePaths(options.stateFile) : [];
    const roots = [...options.allowedRoots];
    if (!roots.length || !roots.every(isAbsolute)) throw new SandboxedFsError("invalid_path");
    this.policy = { ...options, allowedRoots: roots, deniedPaths: options.deniedPaths?.slice(), readOnlyPaths: options.readOnlyPaths?.slice(),
      isSensitivePath: path => isSensitivePath(path) || !!options.isSensitivePath?.(path),
      isProtectedStatePath: path => isProtectedStatePath(path, states) || !!options.isProtectedStatePath?.(path) };
  }
  protected listTools(): typeof SANDBOXED_FS_TOOL_SCHEMAS { return SANDBOXED_FS_TOOL_SCHEMAS; }
  protected callTool(name: unknown, args: unknown) {
    if (!isSandboxedFsTool(name)) return;
    try {
      const data = invoke(name, args, this.policy);
      const text = JSON.stringify(data, (_, value) => typeof value === "string" ? redactSecrets(value) : value);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      const code = error instanceof SandboxedFsError ? error.code : "invalid_input";
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: code }) }] };
    }
  }
}
export function runSandboxedFsMcp(input: Readable, output: Writable, options: Options) {
  return runToolSession(input, output, new SandboxedFsMcpSession(options));
}
