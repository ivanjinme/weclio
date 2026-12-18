import type { ApprovalRiskReason } from "./policy/permission-policy.js";
import { DEFAULT_BACKEND, type AgentBackendKind } from "./backend/kind.js";
import { localizeRedactions, t, type Locale, type LocalePreference, type MessageKey } from "./i18n/messages.js";

export * from "./i18n/messages.js";
export * from "./i18n/commands.js";

export function resolveLocale(languageCode?: string, preference: LocalePreference | "zh-CN" = "auto", fallback: Locale = "en"): Locale {
  if (preference !== "auto") return preference === "zh-CN" ? "zh" : preference;
  if (!languageCode?.trim()) return fallback;
  const tag = languageCode.trim().split(/[.@]/, 1)[0]!.replaceAll("_", "-");
  if (/^zh-(tw|hk|mo|hant)(-|$)/i.test(tag)) return "zh-TW";
  return /^zh(?:-(cn|sg|hans)(-|$)|$)/i.test(tag) ? "zh" : "en";
}

export function systemLocale(env: NodeJS.ProcessEnv = process.env): Locale {
  const preference = env.BOT_LOCALE;
  if (preference === "zh" || preference === "zh-TW" || preference === "zh-CN" || preference === "en") return resolveLocale(undefined, preference);
  const lang = env.LC_ALL?.trim() || env.LC_MESSAGES?.trim() || env.LANG?.trim();
  return resolveLocale(lang, "auto", "en");
}

export enum UiErrorCode {
  QueueFull = "queueFull", TaskTextInvalid = "taskTextInvalid", SideTaskLimitReached = "sideTaskLimitReached",
  TurnBusy = "turnBusy", BackendChanged = "backendChanged", SteerNotDelivered = "steerNotDelivered", SteerUncertain = "steerUncertain", CompactBusy = "compactBusy",
  ProviderUnavailable = "providerUnavailable", ProviderSwitching = "providerSwitching", ProviderChanged = "providerChanged",
  CwdNotDirectory = "cwdNotDirectory", CwdNotAllowed = "cwdNotAllowed", CwdContainsState = "cwdContainsState",
  TaskRunning = "taskRunning", ResumeWhileRunning = "resumeWhileRunning", Canceling = "cancelingError",
  InvalidApprovalMode = "invalidApprovalMode", UnsupportedOption = "unsupportedOption", SessionsRequired = "sessionsRequired", SessionNotUnique = "sessionNotUnique",
  SessionInUse = "sessionInUse", SessionUnavailable = "sessionUnavailable", UploadFailed = "uploadFailed", Stopping = "stopping",
}
export class UiError extends Error {
  constructor(readonly code: UiErrorCode) { super(code); this.name = "UiError"; }
}
export type AttachmentErrorCode = "attachmentTooLarge" | "attachmentDownloadFailed";
export type { NoticeCode } from "./notice-code.js";
export type CardStatus = { code: "reset" | "ended" | "cancelled" | "closed" | "submitted" | "textSubmitted" | "questionCancelled" }
  | { code: "selected"; value: string };

type BackendMessages = Record<"genericError" | "authNotice" | "resetNotice" | "status" | "connected" | "disconnected" | "providerUnsupported", MessageKey>;
const backendMessages = {
  agy: {
    genericError: "genericError", authNotice: "authNotice", resetNotice: "resetNotice",
    status: "status", connected: "connected", disconnected: "disconnected", providerUnsupported: "providerUnavailable",
  },
  claude: {
    genericError: "claudeGenericError", authNotice: "claudeAuthNotice", resetNotice: "claudeResetNotice",
    status: "claudeStatus", connected: "piPoolReady", disconnected: "piPoolStopped", providerUnsupported: "claudeProviderUnsupported",
  },
  codex: {
    genericError: "codexGenericError", authNotice: "codexAuthNotice", resetNotice: "codexResetNotice",
    status: "codexStatus", connected: "connected", disconnected: "disconnected", providerUnsupported: "codexProviderUnsupported",
  },
  pi: {
    genericError: "piGenericError", authNotice: "piAuthNotice", resetNotice: "piResetNotice",
    status: "piStatus", connected: "piPoolReady", disconnected: "piPoolStopped", providerUnsupported: "piProviderUnsupported",
  },
} as const satisfies Record<AgentBackendKind, BackendMessages>;

export function backendMessageKeys(kind: AgentBackendKind) { return backendMessages[kind]; }

export function formatUiError(code: UiErrorCode | AttachmentErrorCode, locale: Locale, backend: AgentBackendKind = DEFAULT_BACKEND): string {
  // Runtime guard: even a malformed/spoofed local error must never echo its payload.
  const allowed = [...Object.values(UiErrorCode), "attachmentTooLarge", "attachmentDownloadFailed"];
  return t(locale, allowed.includes(code) ? code : backendMessageKeys(backend).genericError);
}
export function formatApprovalReason(risk: ApprovalRiskReason, locale: Locale): string {
  const parts = [t(locale, `risk_${risk.category}`)];
  if (risk.subreason) parts.push(t(locale, `risk_${risk.subreason}`));
  if (risk.operation) parts.push(risk.operation);
  if (risk.line) parts.push(t(locale, "approvalLine", { line: risk.line }));
  return t(locale, "approvalReason", { reason: parts.join(" · ") });
}

export function formatCardStatus(status: CardStatus | undefined, kind: "approval" | "question", locale: Locale): string {
  if (!status) return t(locale, "operationExpired");
  if (status.code === "selected") return t(locale, "selected", { value: localizeRedactions(status.value, locale) });
  const keys = { reset: { approval: "approvalReset", question: "questionReset" }, ended: { approval: "approvalEnded", question: "questionEnded" },
    cancelled: { approval: "approvalCancelled", question: "questionCancelledStatus" }, closed: { approval: "approvalClosed", question: "questionClosed" } } as const;
  if (status.code in keys) return t(locale, keys[status.code as keyof typeof keys][kind]);
  return t(locale, status.code === "submitted" ? "answerSubmitted" : status.code === "textSubmitted" ? "textSubmitted" : "questionCancelled");
}

export function documentPrompt(locale: Locale, path: string, mime: string, bytes: number, caption?: string): string {
  return (caption ? caption + "\n\n" : "") + t(locale, "documentPrompt", { path: JSON.stringify(path), mime, bytes });
}
