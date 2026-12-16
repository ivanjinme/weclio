// Shared by the RPC launcher and the directly loaded extension.
import { capabilityDenial, type CapabilityPolicy, type CapabilityTool, type NormalizedCapabilityPolicy } from "../../policy/capability-policy.js";
import { isBrainTool } from "../../policy/brain-tools.js";
import { isSandboxedFsTool, SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";

export const PI_TOOL_NAME = /^[\w.:-]{1,128}$/;
export const INTERNAL_POLICY_COMMAND = "wanda-internal-policy";
export const POLICY_REPORT = "[WANDA_POLICY_V1] ";
const shell = ["bash", "powershell"], dynamic = ["codemode", "tool_search"];
const files = ["read", "write", "edit", "grep", "find", "ls"];
const builtins = new Set([...shell, ...dynamic, ...files]);
const aliases = new Set(["read_file", "write_file", "edit_file", "view_file", "view_file_outline", "view_code_item", "patch_file",
  "move_file", "rename_file", "create_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "list_dir", "list_directory", "find_by_name", "grep_search", "rm_file", "delete_file", "remove_file", "unlink_file",
  "apply_patch", "multiedit", "multi_edit", "glob", "notebookedit"]);

export function piCapabilityTool(name: string): CapabilityTool | undefined {
  if (!PI_TOOL_NAME.test(name)) return;
  const lower = name.toLowerCase();
  if (lower.startsWith("mcp__")) {
    const parts = name.split("__"), server = parts[1], tool = parts[2];
    if (parts.length !== 3 || parts[0] !== "mcp" || !server || !tool || !/^[\w-]+$/.test(server) || !/^[\w-]+$/.test(tool)) return;
    if (server === "wanda_brain" && isBrainTool(tool)) return { name, mcpServer: "wanda-brain" };
    if (server === "wanda_fs" && isSandboxedFsTool(tool)) return { name, mcpServer: SANDBOXED_FS_MCP_SERVER_NAME };
    if (/^wanda[-_](brain|fs)$/i.test(server)) return;
    return { name, mcpServer: server, untrustedExtension: true };
  }
  if (lower === "call_mcp_tool") return;
  return { name, shell: shell.includes(lower), dynamicDiscovery: dynamic.includes(lower),
    nativeFile: files.includes(lower) || aliases.has(lower), untrustedExtension: !builtins.has(name) };
}

export function piToolAllowed(policy: NormalizedCapabilityPolicy, name: string) {
  const tool = piCapabilityTool(name);
  return !!tool && !capabilityDenial(policy, tool);
}

export function requiresPiProfileIsolation(policy?: CapabilityPolicy): boolean {
  return !!policy?.disableUntrustedExtensions || policy?.allowedMcpServers !== undefined ||
    policy?.allowedTools !== undefined || !!policy?.filesystem;
}

export function piPolicyArgs(policy: NormalizedCapabilityPolicy, servers: string[]) {
  const args = policy.disableUntrustedExtensions
    ? ["--no-extensions", "--no-prompt-templates", "--no-context-files", "--no-skills"] : [];
  // Project MCP configuration can override controlled registrations before the handshake.
  if (requiresPiProfileIsolation(policy)) args.push("--no-approve");
  const excluded = [...(policy.disableShell ? shell : []), ...(policy.disableDynamicToolDiscovery ? dynamic : []),
    ...(policy.filesystem ? files : [])];
  if (excluded.length) args.push("--exclude-tools", excluded.join(","));
  const allowed = policy.allowedTools?.filter(name => !name.startsWith("-") && piToolAllowed(policy, name));
  if (allowed && policy.allowedMcpServers && !policy.allowedTools?.some(name => /^mcp__/i.test(name))) {
    // Pi keeps MCP tools indirectly callable by default, but --tools must name
    // them explicitly for direct exposure when discovery is disabled.
    for (const server of servers) allowed.push(`mcp__${server.replaceAll("-", "_")}__*`);
  }
  if (allowed) {
    if (allowed.length) args.push("--tools", allowed.join(","));
    else args.push("--no-tools");
  }
  if (policy.allowedMcpServers?.length === 0 || allowed && !allowed.some(name => name.startsWith("mcp__"))) args.push("--no-mcp");
  // --no-extensions disables builtin:mcp as well as extension discovery.
  else if (policy.disableUntrustedExtensions) args.push(...(servers.length ? ["-e", "builtin:mcp"] : ["--no-mcp"]));
  return args;
}
