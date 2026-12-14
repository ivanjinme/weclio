import { localizeRedactions, type Locale } from "./i18n.js";
import { backendRequirements, isValidVersionString } from "./version.js";
import { redactSecrets } from "./core/secrets.js";
export { registerSecret, redactSecrets, redactStreamingSecrets } from "./core/secrets.js";

// Closed schema: never accept arbitrary error strings, RPC bodies or stderr.
export const LOG_EVENTS = [
  "deprecated_permission_policy", "deprecated_permission_policy_strict", "deprecated_approval_mode",
  "cwd_bookmark_invalid", "cwd_bookmark_limit",
  "tool_loop_hint_skipped", "unauthorized_blocked", "outbound_file_blocked", "topic_not_found",
  "bot_instructions_skipped", "shared_user_skipped", "shared_user_truncated", "memory_skipped", "memory_truncated", "topic_memory_skipped", "history_write_failed",
  "mcp_mount_conflict", "mcp_mount_unavailable", "skill_seed_failed", "backend_reset",
  "telegram_error", "session_listener_error", "background_task_failed", "startup_failed", "shutdown_failed", "started",
  "stopped", "state_invalid", "state_commit_uncertain", "stall_detected", "stall_recovery",
  "provider_switched", "provider_fallback_key_missing", "session_hibernated", "restart_circuit_open",
  "restart_guard_state_invalid", "pid_reuse_avoided", "review_run_started", "review_run_completed",
  "review_run_failed", "review_window_quarantined", "review_state_invalid", "review_auto_started", "review_auto_skipped_limit",
  "review_auto_skipped_busy", "skill_proposal_state_invalid", "skill_ledger_state_invalid", "skill_usage_state_invalid",
  "cron_config_invalid", "cron_state_invalid", "cron_delivery_failed",
  "instance_already_running", "instance_lock_failed", "instance_lock_recovered",
] as const;
export const LOG_EVENT_SET: ReadonlySet<string> = new Set(LOG_EVENTS);
export type LogEvent = (typeof LOG_EVENTS)[number];
let logStream: "stdout" | "stderr" = "stdout";
export function setLogStream(stream: "stdout" | "stderr"): void { logStream = stream; }

export function log(event: LogEvent, fields: { pid?: number; count?: number; attempt?: number; version?: string } = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), event,
    ...(event === "deprecated_permission_policy_strict" ? { hint: "PERMISSION_POLICY=strict 已取消。/mode default 自动放行常规编辑、命令和 MCP，高危操作仍需单次确认。只读请用 /mode plan。" } : {}),
    ...(event === "startup_failed" ? { hint: `请检查 .env、Node.js >=24 与所选后端（${Object.entries(backendRequirements()).map(([k, v]) => k + " " + v).join("、")}）；认证失败请在宿主机终端完成对应 CLI 登录。` } : {}),
    ...(typeof fields.pid === "number" ? { pid: fields.pid } : {}),
    ...(typeof fields.attempt === "number" ? { attempt: fields.attempt } : {}),
    ...(typeof fields.count === "number" ? { count: fields.count } : {}),
    ...(event === "started" && isValidVersionString(fields.version) ? { version: fields.version.trim() } : {}) });
  if (logStream === "stderr") process.stderr.write(line + "\n");
  else console.log(line);
}

export function redact(text: string, locale: Locale = "en"): string {
  return localizeRedactions(redactSecrets(text)
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL hidden]")
    .replace(/\b(?:bearer\s+)[\w.\-]+/gi, "[credential hidden]")
    .replace(/["']?(?:[\w-]*(?:token|secret|password|api[_-]?key|authorization|credential)[\w-]*)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, "[sensitive field hidden]")
    .replace(/--[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi, "[sensitive argument hidden]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[credential hidden]")
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{12,})\b/g, "[credential hidden]"), locale);
}
