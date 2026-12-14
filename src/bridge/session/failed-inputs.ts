import type { AcpConfigOption, AgentBackendKind, BackendErrorKind, PromptContentBlock } from "../../backend/types.js";
import { redactSecrets } from "../../logger.js";
import type { FrontendProvider } from "../state-store.js";

export const RETRY_TTL = 15 * 60_000;
const MIB = 1024 * 1024;
export interface RetryOffer {
  failureId: string; expiresAt: number; reason: BackendErrorKind | "upstream_aborted";
  replayRisk: boolean; canSwitchModel: boolean; modelOptions?: { name: string; value: string }[];
}
interface Input {
  chatKey: string; inputRevision: number; sessionId: string; backendKind: AgentBackendKind; provider: FrontendProvider; cwd: string;
  content: string | PromptContentBlock[]; archiveText: string; explicitSkill?: string;
}
export interface FailedInput extends Input {
  failureId: string; expiresAt: number; replayRisk: boolean; canProviderRetry: boolean;
  modelCandidates: string[]; currentModel?: string;
}

/** One budget covers both in-flight snapshots and failed inputs. Only failures have a TTL or can be claimed. */
export class FailedInputs {
  private entries = new Map<string, { input: Input | FailedInput; bytes: number; claim?: symbol }>();
  private bytes = 0;
  private timer?: ReturnType<typeof setInterval>;
  get size() { return this.entries.size; }
  capture(input: Input): void {
    this.delete(input.chatKey);
    const { content } = input;
    let bytes = Buffer.byteLength(input.archiveText) + Buffer.byteLength(input.explicitSkill ?? "");
    if (typeof content === "string") bytes += Buffer.byteLength(content);
    else for (const block of content) bytes += block.type === "text" ? Buffer.byteLength(block.text) : Buffer.byteLength(block.data) + Buffer.byteLength(block.mimeType);
    if (!content.length || bytes > 10 * MIB) return;
    this.prune();
    while (this.size >= 64 || this.bytes + bytes > 32 * MIB) this.delete(this.entries.keys().next().value!);
    this.entries.set(input.chatKey, { input, bytes }); this.bytes += bytes;
  }
  fail(chatKey: string, inputRevision: number, failure: Pick<RetryOffer, "failureId" | "reason" | "replayRisk" | "expiresAt">,
    options: AcpConfigOption[], canProviderRetry: boolean): RetryOffer | undefined {
    const entry = this.entries.get(chatKey);
    if (!entry || entry.input.inputRevision !== inputRevision || "failureId" in entry.input) return;
    const model = options.find(o => o.id === "model"), currentModel = model?.currentValue;
    const modelOptions: NonNullable<RetryOffer["modelOptions"]> = [];
    for (const { value, name } of model?.options ?? []) {
      if (!value || value === currentModel || value.length > 256 || redactSecrets(value) !== value || modelOptions.some(o => o.value === value)) continue;
      modelOptions.push({ value, name: redactSecrets(name || value).slice(0, 64) });
      if (modelOptions.length === 8) break;
    }
    entry.input = { ...entry.input, ...failure, canProviderRetry, currentModel, modelCandidates: modelOptions.map(o => o.value) };
    this.timer ??= setInterval(() => this.prune(), 60_000).unref();
    // Explicit projection: neither events nor Telegram action stores may retain the payload.
    return { ...failure, canSwitchModel: !!modelOptions.length, modelOptions };
  }
  /** Reserve by identity, not by payload. Expiry and eviction still work while awaiting a chat control. */
  claim(chatKey: string, failureId: string): symbol | undefined {
    const entry = this.entries.get(chatKey);
    if (!entry || this.get(chatKey)?.failureId !== failureId) return;
    return entry.claim = Symbol();
  }
  take(chatKey: string, failureId: string, claim?: symbol): FailedInput | undefined {
    const input = this.get(chatKey, claim);
    if (input?.failureId !== failureId) return;
    this.delete(chatKey);
    return input;
  }
  get(chatKey: string, claim?: symbol): FailedInput | undefined {
    const entry = this.entries.get(chatKey), input = entry?.input;
    if (!input || !("failureId" in input)) return;
    if (input.expiresAt <= Date.now()) { this.delete(chatKey); return; }
    return entry?.claim === claim ? input : undefined;
  }
  private stopPruning() { clearInterval(this.timer); this.timer = undefined; }
  delete(chatKey: string): void {
    this.bytes -= this.entries.get(chatKey)?.bytes ?? 0;
    this.entries.delete(chatKey);
    if (!this.size) this.stopPruning();
  }
  prune(): void { for (const key of this.entries.keys()) this.get(key); }
  clear(): void { this.stopPruning(); this.entries.clear(); this.bytes = 0; }
}
