// Shared by the launcher and Pi's dependency-free extension.
import { isPlainObject } from "../../core/values.js";
import { SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";

export interface PiMcpServerConfig {
  name: string;
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  description?: string;
}

export type StdioConfig = Pick<PiMcpServerConfig, "command" | "args" | "env">;
const stdioFields = ["command", "args", "env"];
const serverFields = [...stdioFields, "name", "description"];

function invalid(): never { throw new Error("invalid_pi_mcp_server"); }

// Snapshot data properties only. Do not retain host objects, getters or serializers.
function record(value: unknown, fields?: string[]): Record<string, unknown> {
  if (!isPlainObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || fields && !fields.includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid();
    copy[key] = descriptor.value;
  }
  return copy;
}

function array<T>(value: unknown, validate: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) invalid();
  const result: T[] = [];
  for (let i = 0; i < value.length; i++) result.push(validate(Object.getOwnPropertyDescriptor(value, i)?.value));
  return result;
}

function string(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0")) invalid();
  return value;
}

function stdio(value: Record<string, unknown>): StdioConfig {
  const command = string(value.command);
  if (!command || command !== command.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command)) invalid();
  const config: StdioConfig = { command };
  if (value.args !== undefined) config.args = array(value.args, string);
  if (value.env !== undefined) config.env = Object.fromEntries(Object.entries(record(value.env)).map(([key, entry]) => {
    if (!key || /[=\0]/.test(key)) invalid();
    const literal = string(entry);
    // Pi resolves env before tool approval: leading ! runs a command, and $ can
    // interpolate or escape characters. Never pass templates, even for built-in mounts.
    if (literal.startsWith("!") || literal.includes("$")) invalid();
    return [key, literal];
  }));
  return config;
}

export function stdioConfig(raw: string | undefined, strict = false): StdioConfig | undefined {
  if (!raw) return;
  try { return stdio(record(JSON.parse(raw), strict ? stdioFields : undefined)); } catch { return; }
}

export function approvedPiMcpServers(value: unknown = []): PiMcpServerConfig[] {
  const taken = new Set(["wanda_brain", SANDBOXED_FS_MCP_SERVER_NAME.replaceAll("-", "_")]);
  return array(value, item => {
    const server = record(item, serverFields);
    const name = string(server.name), identity = name.replaceAll("-", "_");
    // A normalized server identity must not introduce or overlap Pi's "__" delimiter.
    if (name.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || taken.has(identity)) invalid();
    taken.add(identity);
    const config: PiMcpServerConfig = { name, ...stdio(server) };
    if (server.description !== undefined) {
      config.description = string(server.description);
      if (config.description.length > 512) invalid();
    }
    return config;
  });
}
