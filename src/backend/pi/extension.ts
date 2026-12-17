// Loaded directly by Pi as well as imported by the RPC client. Keep this module
// dependency-free: importing the client/logger here would pull in app packages.
import { isPlainObject as isRecord } from "../../core/values.js";
import { capabilityDenial, deserializeCapabilityPolicy, serializeCapabilityPolicy, type NormalizedCapabilityPolicy } from "../../policy/capability-policy.js";
import { SANDBOXED_FS_MCP_SERVER_NAME, SANDBOXED_FS_TOOLS } from "../../policy/sandboxed-fs-tools.js";
import { INTERNAL_POLICY_COMMAND, PI_TOOL_NAME, POLICY_REPORT, piCapabilityTool, piToolAllowed } from "./capabilities.js";
export { PI_TOOL_NAME } from "./capabilities.js";
import { BRAIN_TOOLS, brainToolEnabled, type BrainToolName } from "../../policy/brain-tools.js";
import {
  APPROVAL_MODES, type ApprovalMode, isApprovalMode, migrateApprovalMode,
  assessShellCommand, type ApprovalRiskReason, pathRisk, isSensitiveFsWritePath, isSensitiveReadPath, isSensitiveWritePath,
} from "../../policy/permission-policy.js";

export const APPROVAL_PREFIX = "[WANDA_APPROVAL] ";
export const INTERNAL_MODE_COMMAND = "wanda-internal-mode";
export { APPROVAL_MODES, type ApprovalMode };

type Environment = Record<string, string | undefined>;
type Block = { block: true; reason: string };
type ToolCall = { toolName: string; input: unknown };
type Context = {
  hasUI: boolean;
  ui: { select(title: string, options: string[]): Promise<string | undefined> };
};
type ToolHandler = (event: ToolCall, ctx: Context) => Promise<Block | undefined>;
type BrainConfig = { command: string; args?: string[]; env?: Record<string, string> };

// Structural subset of Pi 1.8's API; no dependency on its runtime or type packages.
interface PiAPI {
  on(event: "tool_call", handler: ToolHandler): unknown;
  on(event: "session_start" | "session_shutdown", handler: () => void): unknown;
  getActiveTools?(): string[];
  getAllTools?(): { name: string }[];
  registerCommand(name: string, options: {
    description: string;
    handler: (args: string, ctx?: { ui: { notify(message: string): void } }) => Promise<void>;
  }): void;
  registerMcpServer(name: string, config: BrainConfig & {
    exposure: "direct";
    description: string;
  }): void;
}

const BASE_READ_ONLY_TOOLS = new Set([
  "read", "grep", "find", "ls",
  // QuickJS sandbox / tool discovery: zero direct OS/FS/network access;
  // every nested tools.<name>() call re-enters tool_call and is checked individually.
  "codemode", "tool_search",
]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const KNOWLEDGE_CAPTURE = "mcp__wanda_brain__knowledge_capture";
const EXTERNAL_MCP_TOOL_PATTERN = /^mcp__(?!wanda[-_]brain__)[a-z0-9_-]+__[a-z0-9_-]+$/i;
export const SUMMARY_FIELDS = ["command", "path", "file_path", "cwd", "url", "query"] as const;
const RESERVED_TOOLS = new Set([
  ...BASE_READ_ONLY_TOOLS, ...WRITE_TOOLS, ...SHELL_TOOLS, ...Object.keys(BRAIN_TOOLS), "call_mcp_tool",
  "read_file", "write_file", "edit_file", "view_file", "view_file_outline", "view_code_item", "patch_file",
  "move_file", "rename_file", "create_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "list_dir", "find_by_name", "grep_search", "rm_file",
]);
const MAX_INPUT_KEYS = 64;
const MAX_ARRAY_ITEMS = 32;
const MAX_FIELD_CHARS = 16_384;
const REDACTED = "[REDACTED]";

function ownValue(input: object, field: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, field);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function ownString(input: unknown, field: string): string | undefined {
  const value = isRecord(input) ? ownValue(input, field) : undefined;
  return typeof value === "string" ? value : undefined;
}

// Do not iterate caller-owned arrays: holes, inherited values and getters are ambiguous.
function stringValues(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return;
  const length = ownValue(value, "length");
  if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > MAX_ARRAY_ITEMS) return;
  const items: string[] = [];
  for (let i = 0; i < length; i++) {
    const item = ownValue(value, i);
    if (typeof item !== "string") return;
    items.push(item);
  }
  return items;
}

function extensionRisk(toolName: string, input: unknown): ApprovalRiskReason | undefined {
  const malformed: ApprovalRiskReason = { category: "malformed_request" };
  if (/(?:^|_)(?:delete|remove|unlink)(?:_|$)/i.test(toolName))
    return { category: "destructive_delete", subreason: "delete_tool" };
  if (RESERVED_TOOLS.has(toolName.toLowerCase()) || /^(?:mcp__|knowledge_)/i.test(toolName))
    return { category: "tool_approval", subreason: "unknown_tool" };
  if (input === undefined) return;
  if (!isRecord(input)) return malformed;
  const keys = Object.getOwnPropertyNames(input);
  if (keys.length > MAX_INPUT_KEYS) return malformed;
  let remaining = MAX_FIELD_CHARS;
  for (const key of keys) {
    if (key === "ServerName" || key === "ToolName" || key.length > 256) return malformed;
    const command = /^(?:command|commandline|cmd|commands)$/i.test(key);
    if (!command && !/path|dir|file|^(?:destination|dest|source|src|from|to|cwd)$/i.test(key)) continue;
    const values = stringValues(ownValue(input, key));
    if (!values) return malformed;
    for (const value of values) {
      remaining -= value.length;
      if (remaining < 0) return { category: "unverified_target", subreason: "parse_budget" };
      if (command) {
        const result = assessShellCommand(value);
        if (result.sensitive) return result.risk;
      } else if (isSensitiveWritePath(value)) return pathRisk(value);
    }
  }
}

function stdioConfig(raw: string | undefined, strict = false): BrainConfig | undefined {
  if (!raw) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || strict && Object.keys(value).some(key => !["command", "args", "env"].includes(key)) || typeof value.command !== "string" || !value.command.trim()
      || value.command.includes("\0")) return;
    if (value.args !== undefined && (!Array.isArray(value.args)
      || !value.args.every(arg => typeof arg === "string" && !arg.includes("\0")))) return;
    if (value.env !== undefined && (!isRecord(value.env)
      || !Object.entries(value.env).every(([key, entry]) => key.length > 0
        && !/[=\0]/.test(key) && typeof entry === "string" && !entry.includes("\0")))) return;
    // Pick only the permitted stdio fields. Never forward URL/exposure overrides.
    return {
      command: value.command,
      ...(value.args === undefined ? {} : { args: value.args as string[] }),
      ...(value.env === undefined ? {} : { env: value.env as Record<string, string> }),
    };
  } catch { return; }
}

function stripUrlSecrets(value: string) {
  return value.replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi, raw => {
    try {
      const url = new URL(raw);
      const omitted = !!(url.username || url.password || url.search || url.hash);
      url.username = ""; url.password = ""; url.search = ""; url.hash = "";
      return url.toString() + (omitted ? REDACTED : "");
    } catch { return REDACTED; }
  });
}

function maskCommandArguments(command: string): string {
  // Scope short flags to each command, not an entire pipeline. Quoted and
  // escaped separators belong to the argument. Hide ambiguous quoting.
  const segment = /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^"'\\;|&])+|[;|&]+/gy;
  const network = /(?:^|[\s/("'\\])(?:curl|wget2?|https?|xh|httpie)(?:\.exe)?(?=[\s"']|$)/i;
  const flag = /(^|[\s;|&("'<>])(--(?:data[\w-]*|body|header|password|user)(?=[=\s"']|$)|-(?!-)[^\s"'\\;|&=]*?[uHd])=?/g;
  const word = /\s*(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s"'\\;|&])+/y;
  let safe = "";
  while (segment.lastIndex < command.length) {
    const part = segment.exec(command)?.[0];
    if (!part) return REDACTED;
    const maskShort = network.test(part);
    let start = 0;
    for (let match; (match = flag.exec(part));) {
      if (!maskShort && !match[2]!.startsWith("--")) continue;
      if (/["']/.test(match[1]!) && /["']/.test(part[flag.lastIndex] ?? "")) return REDACTED;
      word.lastIndex = flag.lastIndex;
      if (!word.test(part) || /['"\\]/.test(part[word.lastIndex] ?? "")) return REDACTED;
      safe += part.slice(start, match.index) + match[1] + match[2] + " " + REDACTED;
      start = flag.lastIndex = word.lastIndex;
    }
    safe += part.slice(start);
  }
  return safe;
}

function summarizeField(value: string, field: string): string {
  if (value.length > MAX_FIELD_CHARS) return REDACTED;
  let inspected: string;
  // Strip raw URLs first: decoding %20 must not split a credential or query.
  try { inspected = decodeURIComponent(stripUrlSecrets(value)); } catch { return REDACTED; }
  inspected = inspected.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ");
  if (field === "command") inspected = maskCommandArguments(inspected);
  const safe = stripUrlSecrets(inspected);
  if (/(?:api[-_ ]?key|token|secret|passw(?:or)?d(?! \[REDACTED\])|authorization|bearer|cookie|credential|private[-_ ]?key|\bsk[-_]|\bgh[pousr]_|github_pat_|\bAIza|\bAKIA|\bASIA|\beyJ|\b\d{6,}:[a-z\d_-]+)/i.test(safe)
    || /(?:^|[\s=:"'])(?=[\w+/-]*\d)[\w+-]{32,}={0,2}(?=[\s:"']|$)/.test(safe)) return REDACTED;
  const limit = field === "command" ? 1000 : field === "title" ? 80 : 500;
  return safe.length > limit ? safe.slice(0, limit - 1) + "…" : safe;
}

function summary(input: unknown, toolName?: string): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!isRecord(input)) return fields;
  for (const field of SUMMARY_FIELDS) {
    const value = ownString(input, field);
    if (value !== undefined) fields[field] = summarizeField(value, field);
    else if (field === "query" || field === "url") {
      const values = stringValues(ownValue(input, field === "query" ? "queries" : "urls"));
      if (values) fields[field] = values.map(item => summarizeField(item, field)).join(", ").slice(0, 500);
    }
  }
  if (toolName === KNOWLEDGE_CAPTURE) {
    const modeVal = ownString(input, "mode");
    fields.mode = modeVal === "append" ? "append" : "note";
    const titleVal = ownString(input, "title");
    if (titleVal && titleVal.trim()) fields.title = summarizeField(titleVal.trim(), "title");
    const contentVal = ownString(input, "content");
    if (contentVal !== undefined) fields.contentLength = `${Buffer.byteLength(contentVal)} bytes`;
  }
  return fields;
}

// Account for JSON escaping, including lone surrogates. Only shorten already masked fields.
function approvalFrame(toolName: string, summary: Record<string, string>, risk: ApprovalRiskReason): string {
  const encode = () => APPROVAL_PREFIX + JSON.stringify({ toolName, summary, risk });
  let frame = encode();
  for (const key of Object.keys(summary).reverse()) {
    if (frame.length <= 4096) break;
    summary[key] = "…";
    frame = encode();
  }
  return frame;
}

/** Pi extension factory; env injection is optional and intended for tests. */
export default function wandaPiExtension(pi: PiAPI, env: Environment = process.env): void {
  let mode: ApprovalMode = migrateApprovalMode(env.WANDA_PI_APPROVAL_MODE)?.mode ?? "default";
  const isolated = env.WANDA_PI_ISOLATED === "1";
  let policy: NormalizedCapabilityPolicy | undefined;
  try { policy = deserializeCapabilityPolicy(env.WANDA_PI_CAPABILITY_POLICY); } catch { /* Lock down below. */ }
  const allowServer = (name: string) => !policy?.allowedMcpServers || policy.allowedMcpServers.includes(name);
  const config = allowServer("wanda-brain") ? stdioConfig(env.WANDA_PI_BRAIN_MCP) : undefined;
  const wantsFs = policy?.filesystem && allowServer(SANDBOXED_FS_MCP_SERVER_NAME);
  const fs = wantsFs ? stdioConfig(env.WANDA_PI_SANDBOXED_FS_MCP, true) : undefined;
  const locked = env.WANDA_PI_CAPABILITY_POLICY !== undefined && !policy || !!(wantsFs && !fs && policy?.failClosed);
  const fsTools = new Map<string, boolean>();
  if (fs) for (const [name, metadata] of Object.entries(SANDBOXED_FS_TOOLS)) fsTools.set("mcp__wanda_fs__" + name, metadata.readOnly);
  const brainReadTools = new Set<string>();
  const brainWriteTools = new Set<string>();
  if (config) {
    const enabled = { historyArchiveEnabled: config.env?.HISTORY_ARCHIVE_ENABLED !== "false", knowledgeRoot: config.env?.KNOWLEDGE_ROOT };
    for (const name of Object.keys(BRAIN_TOOLS) as BrainToolName[]) {
      if (!brainToolEnabled(name, enabled)) continue;
      const tools = BRAIN_TOOLS[name].readOnly ? brainReadTools : brainWriteTools;
      tools.add("mcp__wanda_brain__" + name);
    }
  }
  let revision = 0;
  const resetApprovals = () => { revision++; };

  pi.registerCommand(INTERNAL_MODE_COMMAND, {
    description: "Set Wanda approval mode (internal client command)",
    handler: async args => {
      const next = args.trim();
      if (!isApprovalMode(next)) throw new Error("Invalid Wanda approval mode.");
      mode = next;
      resetApprovals();
    },
  });
  if (policy && !locked) {
    const snapshot = policy;
    pi.registerCommand(INTERNAL_POLICY_COMMAND, {
      description: "Verify Wanda capability policy (internal client command)",
      handler: async (_, ctx) => {
        if (!ctx || !pi.getAllTools || !pi.getActiveTools) return;
        // Pi connects direct MCP servers asynchronously at session_start.
        const expected = [...fsTools.keys(), ...brainReadTools, ...brainWriteTools].filter(name => piToolAllowed(snapshot, name));
        const deadline = Date.now() + 5000;
        let tools: Set<string>;
        do {
          tools = new Set([...pi.getActiveTools(), ...pi.getAllTools().map(tool => tool.name)]);
          if (expected.every(name => tools.has(name))) break;
          if (Date.now() >= deadline) return;
          await new Promise(resolve => setTimeout(resolve, 50));
        } while (true);
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serializeCapabilityPolicy(snapshot)));
        ctx.ui.notify(POLICY_REPORT + JSON.stringify({ digest: Buffer.from(hash).toString("hex"), mode, tools: [...tools] }));
      },
    });
  }
  pi.on("session_start", resetApprovals);
  pi.on("session_shutdown", resetApprovals);
  pi.on("tool_call", async (event, ctx) => {
    const { toolName, input } = event;
    if (typeof toolName !== "string" || !PI_TOOL_NAME.test(toolName)) return { block: true, reason: "Invalid tool name." };
    if (locked) return { block: true, reason: "Invalid capability policy." };
    if (policy) {
      const tool = piCapabilityTool(toolName);
      if (!tool || capabilityDenial(policy, tool) ||
          tool.mcpServer === "wanda-brain" && !brainReadTools.has(toolName) && !brainWriteTools.has(toolName) ||
          tool.mcpServer === SANDBOXED_FS_MCP_SERVER_NAME && !fsTools.has(toolName))
        return { block: true, reason: "Blocked by capability policy." };
    }
    if (mode === "auto") return;
    if (fsTools.get(toolName)) return;
    const target = () => ownString(input, "path") ?? ownString(input, "file_path");
    const read = BASE_READ_ONLY_TOOLS.has(toolName) || brainReadTools.has(toolName);
    let risk: ApprovalRiskReason = { category: "malformed_request" };
    if (read) try {
      const path = target();
      if (!isSensitiveReadPath(path)) return;
      risk = pathRisk(path);
    } catch { /* Uninspectable reads require approval too. */ }
    if (isolated) return { block: true, reason: "Denied in unattended isolated task." };
    if (mode === "plan") return { block: true, reason: "Blocked in plan mode (read-only)." };
    // A gated write must never be reconsidered as an ordinary extension or external MCP.
    if (!read) try {
      if (fsTools.has(toolName)) {
        const path = ownString(input, "path"), cwd = fs?.env?.DEFAULT_CWD;
        if (!isSensitiveFsWritePath(path, cwd)) return;
        risk = pathRisk(path, cwd);
      } else if (WRITE_TOOLS.has(toolName)) {
        const path = target();
        if (!isSensitiveWritePath(path)) return;
        risk = pathRisk(path);
      } else if (SHELL_TOOLS.has(toolName)) {
        const result = assessShellCommand(ownString(input, "command"));
        if (!result.sensitive) return;
        risk = result.risk;
      } else if (brainWriteTools.has(toolName) || EXTERNAL_MCP_TOOL_PATTERN.test(toolName)) return;
      else if (!policy?.disableUntrustedExtensions && !policy?.allowedTools) {
        const hit = extensionRisk(toolName, input);
        if (!hit) return;
        risk = hit;
      } else risk = { category: "tool_approval" };
    } catch { /* Inspection failed: ask instead of granting access. */ }

    const requestedRevision = revision;
    if (ctx.hasUI) try {
      let fields: Record<string, string> = {};
      try { fields = summary(input, toolName); } catch { /* Never serialize uninspectable input. */ }
      const choice = await ctx.ui.select(
        approvalFrame(toolName, fields, risk), ["allow_once", "deny"]);
      if (revision === requestedRevision && choice === "allow_once") return;
    } catch { /* A failed dialog never grants access. */ }
    return { block: true, reason: "Denied by user." };
  });

  if (locked) return;
  if (fs) pi.registerMcpServer(SANDBOXED_FS_MCP_SERVER_NAME, {
    ...fs, exposure: "direct", description: "Bounded text operations inside approved directories",
  });
  if (config) pi.registerMcpServer("wanda-brain", {
    ...config,
    exposure: "direct",
    description: "Wanda shared-brain read-only memory/history/knowledge search and optimistic memory_write",
  });
}
