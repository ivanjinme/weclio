import { CapabilityPolicyError } from "../../policy/capability-policy.js";
import { providerFallback, type ProviderSettings } from "../../config.js";
import type { AgentBackend, BackendProvider, ProviderControl, ProviderLease } from "../types.js";

/** Subscription stays available to scheduled work. API sessions share a reference-counted lease. */
export class AgyProviders implements ProviderControl {
  private api?: ProviderLease;
  private attach?: (backend: AgentBackend) => ProviderLease;
  active: BackendProvider = "subscription";
  private readonly fallback: { model: string; effort: string };
  constructor(private subscription: AgentBackend, private create?: () => AgentBackend, settings: Omit<ProviderSettings, "geminiFallbackApiKey"> = {}) {
    this.fallback = providerFallback(settings);
  }
  defaults(provider: BackendProvider) {
    return provider === "gemini_api" ? { ...this.fallback } : {};
  }
  recoveryTarget() {
    return this.active === "subscription" && this.available ? "gemini_api" as const : undefined;
  }
  get available() { return !!this.create; }
  bind(saved: BackendProvider, attach: (backend: AgentBackend) => ProviderLease) {
    this.attach = attach;
    this.active = this.available ? saved : "subscription";
  }
  private target(provider: BackendProvider) {
    if (provider === "subscription") return this.subscription;
    if (!this.attach || !this.create) throw new Error("provider_unavailable");
    return (this.api ??= this.attach(this.create())).client;
  }
  get current() { return this.target(this.active); }
  async switchTo(provider: BackendProvider, commit: () => Promise<void>[]) {
    await Promise.resolve(); // Let the caller reserve foreground controls first.
    let closing;
    try {
      await this.target(provider).ensureConnected();
      closing = commit(); // Persist before retiring the previous foreground.
    } catch (error) {
      if (provider === "gemini_api") await this.dispose().catch(() => {});
      if (error instanceof CapabilityPolicyError) throw error;
      throw new Error("provider_unavailable");
    }
    await Promise.allSettled(closing);
    this.active = provider;
    if (provider === "subscription") await this.dispose();
  }
  async dispose() {
    const old = this.api;
    this.api = undefined;
    await old?.release();
  }
}
