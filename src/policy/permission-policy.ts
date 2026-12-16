// Shared with the directly loaded Pi extension. A guardrail, not an OS sandbox.
import { isPlainObject as isRecord } from "../core/values.js";
import { DISCOVERY_TOOL_NAMES, SHELL_TOOL_NAMES, type CapabilityTool } from "./capability-policy.js";
import { BRAIN_TOOLS, isBrainTool, type BrainToolName } from "./brain-tools.js";
import { isSensitivePath } from "./sensitive-paths.js";
import { FAIL_CLOSED_CMD, MAX_SHELL_PARSE_DEPTH, parseShellSegments, unwrapCommand, type LexedSegment } from "./shell-lexer.js";

export const APPROVAL_MODES = ["default", "auto", "plan"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return APPROVAL_MODES.some(mode => mode === value);
}

export function migrateApprovalMode(value: unknown): { mode: ApprovalMode; deprecated: boolean } | undefined {
  if (value === "accept-edits") return { mode: "default", deprecated: true };
  if (isApprovalMode(value)) return { mode: value, deprecated: false };
}

export const CONSECUTIVE_DENY_LIMIT = 3;

const protectedWrites = new RegExp([
  /(?:^|\/)(?:\.agents|shared)\/(?:\.\/)*skills(?:\/|$)/,
  /(?:^|\/)(?:etc|state|pi-sessions|memory-backups|gemini-api-profile)(?:\/|$)/,
  /(?:^|\/)(?:state|restart-guard|schedules|(?:cron|review|skill)-[^/]+)\.json(?:[./-]|$)/,
  /(?:^|\/)(?:wanda|skills?|skill-usage|memory|review)\.lock(?:[./-]|$)/,
  /(?:^|\/)(?:MEMORY|BOT)\.md$/,
  /(?:^|\/)\.(?:zshrc|zprofile|zshenv|zlogin|bashrc|bash_profile|bash_login|profile)$/,
].map(pattern => pattern.source).join("|"), "i");

export function isSensitiveCredentialPath(value?: string): boolean {
  return !!value && isSensitivePath(value.trim());
}
export const isSensitiveReadPath = isSensitiveCredentialPath;
export function isSensitiveWritePath(value?: string): boolean {
  return !value?.trim() || isSensitiveCredentialPath(value) || protectedWrites.test(value.trim().replace(/[\\/]+/g, "/"));
}

const dangerous = new Set([
  FAIL_CLOSED_CMD, "env", "printenv", "rmdir", "shred", "unlink", "truncate", "dd", "sudo", "doas", "su",
  "launchctl", "systemctl", "service", "shutdown", "reboot", "halt", "poweroff",
]);
const dangerousArgs = new Map([
  ["rm", /^-(?:[a-z]*[rf][a-z]*|-(?:recursive|force))$/i],
  ["diskutil", /^erase/i], ["find", /^-(?:delete|exec(?:dir)?|ok(?:dir)?)$/], ["security", /^find-.*-password$/i],
]);
const shells = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const mutators = new Set(["tee", "rm", "mv", "chmod", "chown", "chgrp", "touch"]);

type WriteCheck = (target?: string) => boolean;
function protectedDestination(args: string[], destinationOnly: boolean, sensitive: WriteCheck): boolean {
  let options = true, targeted = false, last: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const target = /^(?:-t|--target-directory=?)(.*)$/.exec(arg);
      if (target) {
        targeted = true;
        if (sensitive(target[1] || args[++i])) return true;
      }
    } else {
      if (!destinationOnly && sensitive(arg)) return true;
      last = arg;
    }
  }
  return destinationOnly && !targeted && sensitive(last);
}

function outputRisk(cmd: string, args: string[], sensitive: WriteCheck) {
  const short = cmd === "wget" ? "-O" : "-o", long = cmd === "wget" ? "--output-document" : "--output";
  const directory = cmd === "wget" ? /^(?:-[qnv]*P|--directory-prefix(?==|$))/ : /^--output-dir(?==|$)/;
  let dir: string | undefined;
  const files: string[] = [];
  for (const [i, arg] of args.entries()) {
    if (cmd === "dd" && arg.startsWith("of=") && sensitive(arg.slice(3))) return true;
    if (cmd !== "curl" && cmd !== "wget") continue;
    const prefix = directory.exec(arg)?.[0];
    if (prefix) {
      const path = arg === prefix ? args[i + 1] : arg.slice(prefix.length).replace(/^=/, "");
      if (!path || sensitive(path) || dir && dir !== path) return true;
      dir = path;
      continue;
    }
    const flag = arg.replace(cmd === "wget" ? /^-[qnv]+O/ : /^-[sSfLk]+o/, short);
    if (flag === short || flag === long) {
      files.push(args[i + 1] ?? "");
    } else if (flag.startsWith(short) || flag.startsWith(long + "=")) {
      files.push(flag.slice(flag.startsWith(short) ? short.length : long.length).replace(/^=/, ""));
    }
  }
  return files.some(file => sensitive(file) || !!dir && cmd === "curl" && !file.startsWith("/") && sensitive(dir + "/" + file));
}

// Lexical only: the Pi extension must load without Node built-ins.
function lexicalPath(cwd: string, path: string) {
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : cwd + "/" + path).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return "/" + parts.join("/");
}

// wanda-fs resolves relative targets against the session cwd and rejects traversal and links.
export function isSensitiveFsWritePath(path?: string, cwd = "."): boolean {
  return !path || isSensitiveWritePath(path) || isSensitiveWritePath(lexicalPath(cwd, path));
}

function shellRisk(command: string, depth: number, parent?: { cwd: string; guarded: boolean }): boolean {
  // A cd in a conditional may not run. Once a protected directory is possible,
  // keep gating relative writes, without turning directory reads into writes.
  let { cwd, guarded } = parent ?? { cwd: ".", guarded: false };
  return parseShellSegments(command).some(part => {
    // Shell redirections use the outer cwd. env -C affects only its wrapped command.
    const local = { cwd, guarded };
    const sensitive = (path?: string) => isSensitiveWritePath(path) || !!path &&
      (isSensitiveWritePath(lexicalPath(local.cwd, path)) || local.guarded && !path.startsWith("/"));
    if (part.outputRedirects.some(sensitive)) return true;
    let wrapperRisk = false;
    const exec = unwrapCommand(part.words, (kind, path) => {
      if (kind === "output") wrapperRisk ||= sensitive(path);
      else {
        local.cwd = lexicalPath(local.cwd, path);
        local.guarded ||= path.includes("$") || isSensitiveWritePath(local.cwd);
      }
    });
    if (wrapperRisk || segmentRisk(part, exec, sensitive, local, depth)) return true;
    if (exec && (exec.cmd === "cd" || exec.cmd === "pushd")) {
      const target = exec.args.at(-1);
      if (!target || target.startsWith("-") || target.includes("$")) guarded = true;
      else {
        cwd = lexicalPath(cwd, target);
        guarded ||= isSensitiveWritePath(cwd);
      }
    }
    return false;
  });
}

function segmentRisk(part: LexedSegment, exec: ReturnType<typeof unwrapCommand>, sensitive: WriteCheck, directory: { cwd: string; guarded: boolean }, depth: number): boolean {
  if (part.expansions?.some(name => /(?:^|_)(?:API_KEY|BOT_TOKEN|SECRET_KEY|PRIVATE_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET|SIGNING_KEY)$/i.test(name))) return true;
  for (const word of [...part.words, ...part.inputRedirects, ...part.outputRedirects]) {
    // Model the shell's numeric PID in paths such as /proc/$$/environ.
    const path = word.replace(/[,;:]+$/, "").replaceAll("$$", "0");
    const eq = path.indexOf("=");
    if (isSensitiveCredentialPath(path) || (eq >= 0 && isSensitiveCredentialPath(path.slice(eq + 1)))) return true;
  }
  if (!exec) return false;
  const { cmd, args } = exec;
  if (cmd === "set" && !args.length) return true;
  if (cmd === "export" || cmd === "declare" || cmd === "typeset") {
    const listing = cmd === "export" ? /p/ : /[px]/;
    for (const arg of args) {
      if (!/^-[a-zA-Z]+$/.test(arg)) break;
      if (listing.test(arg)) return true;
    }
    if (!args.length || args.length === 1 && args[0] === "--") return true;
  }
  if (outputRisk(cmd, args, sensitive)) return true;
  // An external ACP adapter is arbitrary execution. Do not interpret its argv.
  const runtime = /^(?:node(?:js)?|tsx|bun|deno)$/.test(cmd);
  const wanda = /^wanda(?:\.cmd)?$/.test(cmd) || /^cli\.[cm]?[jt]s$/.test(cmd) ||
    runtime && args.some(a => /(?:^|\/)cli\.[cm]?[jt]s$/.test(a));
  const entry = args.findIndex(arg => (wanda && arg === "acp-proxy") || (runtime && /(?:^|\/)acp-proxy\.[cm]?[jt]s$/.test(arg)));
  if (entry >= 0 || /^acp-proxy\.[cm]?[jt]s$/.test(cmd)) {
    for (const arg of args.slice(entry + 1)) {
      if (arg === "--") break;
      if (arg === "--exec" || arg.startsWith("--exec=")) return true;
    }
  }
  // Selectors and dotenv options can precede the operation (including review --json approve).
  if (wanda) {
    const words = new Set(args);
    if ((words.has("skills") || words.has("review")) && (words.has("approve") || words.has("rollback")) ||
        words.has("memory") && words.has("restore")) return true;
  }
  const risk = dangerousArgs.get(cmd);
  if (dangerous.has(cmd) || cmd.startsWith("mkfs") || (risk && args.some(arg => risk.test(arg)))) return true;
  // xargs constructs argv from untrusted input. Only allow a fixed display-only target.
  if (cmd === "xargs") return !/^(?:-0 )?(?:echo|wc(?: -l)?)$/.test(args.join(" "));
  if (shells.has(cmd)) {
    if (part.pipedIn) return true;
    // Codex commonly wraps a simple command in /bin/zsh -lc. Bound recursion even for wrappers.
    const flag = args.findIndex(a => /^-[a-z]*c[a-z]*$/i.test(a));
    if (flag < 0) return false;
    const script = args[flag + 1];
    return depth >= MAX_SHELL_PARSE_DEPTH || !script?.trim() || shellRisk(script, depth + 1, directory);
  }
  if (["cp", "ln", "install"].includes(cmd)) return protectedDestination(args, true, sensitive);
  const inPlace = ["sed", "perl"].includes(cmd) && args.some(a => /^-(?:[a-z]*i|-in-place)/i.test(a));
  return (inPlace || mutators.has(cmd)) && protectedDestination(args, false, sensitive);
}

export function isSensitiveCommand(value?: string, depth = 0): boolean {
  return depth > MAX_SHELL_PARSE_DEPTH || !value?.trim() || shellRisk(value, depth);
}

const COMMAND_KEYS = ["command", "commandline", "cmd"];
const PATH_KEYS = ["path", "file_path", "filepath", "targetfile", "target_file", "absolutepath", "destination", "dest", "source", "src", "from", "to"];

const shellTools = new Set(SHELL_TOOL_NAMES);
const WRITE_TOOL_NAMES = new Set([
  "write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "move_file", "rename_file", "create_file", "patch_file",
]);
const DELETE_TOOL_NAMES = new Set(["delete_file", "remove_file", "rm_file", "unlink_file"]);
const FILE_READ_TOOL_NAMES = new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "read"]);
const READ_TOOL_NAMES = new Set(["list_dir", "find_by_name", "grep_search", "grep", "find", "ls",
  "read_resource", "list_resources"]);
const NETWORK_TOOL_NAMES = new Set(["fetch", "search_web"]);

export interface ToolPermissionClassification {
  sensitive: boolean;
  allowInDefault: boolean;
  allowInPlan: boolean;
  brainTool?: BrainToolName;
  reason: string;
}
const gate = (reason: string): ToolPermissionClassification =>
  ({ sensitive: true, allowInDefault: false, allowInPlan: false, reason });
const ordinary = (reason: string, allowInPlan = false): ToolPermissionClassification =>
  ({ sensitive: false, allowInDefault: true, allowInPlan, reason });
const mcpShaped = (value: unknown) => isRecord(value) && ("ServerName" in value || "ToolName" in value);
const identifier = (v: unknown): v is string => typeof v === "string" && !!v && v.trim() === v;

function mcpIdentity(call: Record<string, unknown>) {
  const { name, rawInput, args } = call;
  if (name !== "call_mcp_tool" || !isRecord(rawInput)) return "malformed_mcp";
  const { ServerName: server, ToolName: tool, Arguments: input } = rawInput;
  if (!identifier(server) || !identifier(tool) || (input !== undefined && !isRecord(input))) return "malformed_mcp";
  if (args !== undefined && (!isRecord(args) || args.ServerName !== server || args.ToolName !== tool ||
      args.Arguments !== undefined && !isRecord(args.Arguments))) return "mismatched_mcp_args";
  return { server, tool };
}

function classifyMcp(call: Record<string, unknown>): ToolPermissionClassification {
  const identity = mcpIdentity(call);
  if (typeof identity === "string") return gate(identity);
  const { server, tool } = identity;
  if (server.toLowerCase() !== "wanda-brain") return ordinary("mcp_tool");
  if (server !== "wanda-brain") return gate("spoofed_brain_server");
  if (!isBrainTool(tool)) return gate("unknown_brain_tool");
  const read = BRAIN_TOOLS[tool].readOnly;
  return { ...ordinary(read ? "brain_read" : "brain_write", read), brainTool: tool };
}

const lower = (v: unknown) => typeof v === "string" ? v.trim().toLowerCase() : "";
function acpTargets(call: Record<string, unknown>) {
  const commands: string[] = [], paths: string[] = [], extraPaths: string[] = [];
  if (call.locations != null) {
    if (!Array.isArray(call.locations)) return "malformed_locations";
    for (const location of call.locations) {
      if (!isRecord(location) || typeof location.path !== "string" || !location.path.trim()) return "malformed_locations";
      paths.push(location.path);
    }
  }
  for (const source of [call.rawInput, call.args]) {
    if (source === undefined) continue;
    if (!isRecord(source)) return "malformed_input";
    for (const [key, value] of Object.entries(source)) {
      const field = key.toLowerCase();
      const target = COMMAND_KEYS.includes(field) ? commands : PATH_KEYS.includes(field) ? paths : undefined;
      if (!target) {
        // Extra fields may veto a decision but cannot supply required targets.
        if (/path|dir|file/.test(field) && typeof value === "string" && value.trim()) extraPaths.push(value);
        continue;
      }
      if (typeof value !== "string" || !value.trim()) return "malformed_input";
      if (source !== call.rawInput && !target.length) return "ambiguous_input";
      target.push(value);
    }
  }
  return { commands, paths, extraPaths };
}

const toolIdentifier = (value: unknown): value is string => typeof value === "string" && /^[\w.:-]{1,128}$/.test(value);
const dynamicTools = new Set(DISCOVERY_TOOL_NAMES);

export function mcpCapabilityTool(server: string, tool: string): CapabilityTool | undefined {
  if (!toolIdentifier(server) || !toolIdentifier(tool) || server.includes("__") || tool.includes("__") ||
      server.toLowerCase() === "wanda-brain" && (server !== "wanda-brain" || !isBrainTool(tool))) return;
  return { name: `mcp__${server}__${tool}`, mcpServer: server, shell: shellTools.has(tool.toLowerCase()),
    dynamicDiscovery: dynamicTools.has(tool.toLowerCase()), untrustedExtension: server !== "wanda-brain" };
}

// A constrained callback needs a real identity, not a display title. Never
// authorize a generic MCP wrapper on behalf of every tool behind it.
export function acpCapabilityTool(call: Record<string, unknown>): CapabilityTool | undefined {
  if (!isRecord(call) || !toolIdentifier(call.name) || call.kind != null && typeof call.kind !== "string" ||
      call.title != null && typeof call.title !== "string") return;
  const name = call.name.toLowerCase(), title = lower(call.title), kind = lower(call.kind);
  if (name === "call_mcp_tool" || title.startsWith("mcp tool ") || mcpShaped(call.rawInput) || mcpShaped(call.args)) {
    const mcp = mcpIdentity(call);
    if (typeof mcp === "string" || kind === "execute" || [call.rawInput, call.args].some(input => isRecord(input) &&
        Object.keys(input).some(k => !["ServerName", "ToolName", "Arguments"].includes(k)))) return;
    return mcpCapabilityTool(mcp.server, mcp.tool);
  }
  if (name.startsWith("mcp__")) return;
  const targets = acpTargets(call);
  if (typeof targets === "string") return;
  const matches = (names: Set<string>) => names.has(name) || names.has(title);
  const shell = kind === "execute" || matches(shellTools) || !!targets.commands.length;
  const file = matches(FILE_READ_TOOL_NAMES) || matches(WRITE_TOOL_NAMES) || matches(DELETE_TOOL_NAMES);
  if (shell && !targets.commands.length || file && !targets.paths.length) return;
  const nativeFile = file || ["read", "edit", "move", "delete", "search"].includes(kind) || matches(READ_TOOL_NAMES) ||
    !!targets.paths.length || !!targets.extraPaths.length;
  const known = [shellTools, FILE_READ_TOOL_NAMES, WRITE_TOOL_NAMES, DELETE_TOOL_NAMES, READ_TOOL_NAMES,
    NETWORK_TOOL_NAMES, dynamicTools].some(names => names.has(name));
  return { name: call.name, shell, nativeFile, dynamicDiscovery: matches(dynamicTools), untrustedExtension: !known };
}

export function classifyAcpPermissionToolCall(call: Record<string, unknown>): ToolPermissionClassification {
  const name = lower(call.name), kind = lower(call.kind), title = lower(call.title);
  const label = name || title;
  const matches = (set: Set<string>) => set.has(name) || set.has(title);
  if (name === "call_mcp_tool" || title.startsWith("mcp tool ") || mcpShaped(call.rawInput) || mcpShaped(call.args))
    return classifyMcp(call);
  if (kind === "delete" || matches(DELETE_TOOL_NAMES) || /\b(?:delete|remove)_file\b/.test(label)) return gate("delete_tool");

  const targets = acpTargets(call);
  if (typeof targets === "string") return gate(targets);
  const { commands, paths, extraPaths } = targets;
  const write = ["edit", "move"].includes(kind) || matches(WRITE_TOOL_NAMES);
  if (extraPaths.some(path => write ? isSensitiveWritePath(path) : isSensitiveReadPath(path))) return gate("sensitive_path");

  const shell = kind === "execute" || matches(shellTools) || commands.length > 0;
  if (shell && (!commands.length || commands.some(command => isSensitiveCommand(command)))) return gate("sensitive_command");
  if (write && (!paths.length || paths.some(isSensitiveWritePath))) return gate("sensitive_write");
  if (paths.some(isSensitiveReadPath)) return gate("sensitive_read");
  if (shell) return ordinary("ordinary_command");
  if (write) return ordinary("ordinary_write");
  const fileRead = matches(FILE_READ_TOOL_NAMES);
  if (fileRead && !paths.length) return gate("missing_read_path");
  if (kind === "fetch" || matches(NETWORK_TOOL_NAMES)) return ordinary("network");
  if (fileRead || ["read", "search", "think"].includes(kind) || matches(READ_TOOL_NAMES))
    return ordinary("ordinary_read", true);
  if (paths.some(isSensitiveWritePath)) return gate("sensitive_path_other");
  return label ? ordinary("other_tool") : gate("unknown_unnamed");
}
