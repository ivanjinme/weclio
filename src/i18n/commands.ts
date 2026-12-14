import { t, type Locale } from "./messages.js";

export const commandRegistry = {
  queue: { en: "[message/list/del/clear/resume] Queue tasks (pause on failure)", zh: "[消息/list/del/clear/resume] 显式排队（失败后暂停）", local: true, reserved: true },
  btw: { en: "<question> Standalone read-only quick ask", zh: "<问题> 独立只读旁路快问", local: false, reserved: true },
  bg: { en: "[task/list/cancel] Independent background tasks", zh: "[任务/list/cancel] 独立后台任务", local: true, reserved: true },
  provider: { en: "[api|sub] View or switch the global frontend provider", zh: "[api|sub] 查看或切换全局前台模式", local: false, reserved: true },
  review: { en: "[list/run/show] Review memory proposals and decide on the card", zh: "[list/run/show] 复盘记忆，在卡片上批准或拒绝提案", local: true, reserved: true },
  cron: { en: "[show/on/off/run/cancel/model] [id] Scheduled tasks (approval required)", zh: "[show/on/off/run/cancel/model] [id] 定时任务管理（自动执行需确认）", local: true, reserved: true },
  new: { en: "[force] [path] Start a new session", zh: "[force] [path] 开启新会话", local: false, reserved: true },
  model: { en: "[keyword] Switch model", zh: "[关键词] 切换模型", local: false, reserved: true },
  effort: { en: "[level] Set thinking effort", zh: "[档位] 调整思考强度", local: false, reserved: true },
  mode: { en: "[mode] Set execution mode", zh: "[模式] 调整执行模式", local: false, reserved: true },
  sessions: { en: "[all] Recent sessions and resume buttons", zh: "[all] 最近会话与恢复按钮", local: false, reserved: true },
  resume: { en: "<number or ID> Resume a session", zh: "<ID> 恢复会话", local: false, reserved: true },
  cancel: { en: "Cancel the current task", zh: "取消当前任务", local: false, reserved: true },
  cwd: { en: "[path] View or change the default working directory", zh: "[path] 查看或修改默认工作目录", local: false, reserved: true },
  status: { en: "View connection, session and context usage", zh: "查看连接、会话与上下文占用", local: false, reserved: true },
  compact: { en: "[--skip-flush] [instructions] Save memory, then compact", zh: "[--skip-flush] [说明] 先整理记忆再压缩", local: false, reserved: true },
  send: { en: "<path> [| caption] Fetch a file or media", zh: "<path> [| caption] 拉取文件或媒体", local: false, reserved: true },
  commands: { en: "List native commands for this session", zh: "查看当前会话原生命令", local: false, reserved: true },
  topic: { en: "[new/rename] <name> Create/rename; delete [force] Delete topic", zh: "[new/rename] <名称> 创建/重命名；delete [force] 删除话题", local: false, reserved: true },
  skills: { en: "[audit/name/draft/use/proposals/show/approve/reject/history/rollback] Skill audit, approval & rollback", zh: "[audit/name/draft/use/proposals/show/approve/reject/history/rollback] 技能检查、审批与回滚", local: true, reserved: true },
  memory: { en: "View long-term memory (read-only)", zh: "只读查看长期记忆", local: true, reserved: true },
  history: { en: "<keywords or regex> Search archived history", zh: "<关键词或正则> 搜索历史归档", local: true, reserved: true },
  note: { en: "[-a] [title |] <text> Quick capture to knowledge inbox", zh: "[-a] [标题 |] <内容> 快速记入知识库收件箱", local: false, reserved: true },
  usage: { en: "Query account quotas or current session usage", zh: "查询账号额度或当前会话用量", local: false, reserved: true },
  help: { en: "Command help", zh: "命令帮助", local: false, reserved: true },
  footer: { en: "[on|off|status] Toggle or check the reply footer (time, model, effort and context usage)", zh: "[on|off|status] 切换或查看回复底栏（耗时、模型、思考强度与上下文占用）", local: true, reserved: true },
} as const;
export const reservedCommands = new Set(Object.entries(commandRegistry).filter(([, spec]) => spec.reserved).map(([name]) => name));
export function commands(locale: Locale): Array<{ command: string; description: string }> {
  return Object.entries(commandRegistry).map(([command, spec]) => ({ command, description: spec[locale] }));
}
export function help(locale: Locale): string {
  return commands(locale).map(c => "/" + c.command + " " + c.description).join("\n") + "\n\n" + t(locale, "helpHint");
}
