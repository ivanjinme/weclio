import { UiError, UiErrorCode } from "../../i18n.js";
import type { FrontendProvider } from "../state-store.js";
import type { CompatibleAgentBackend } from "../../backend/types.js";

interface SwitchHost {
  target(): CompatibleAgentBackend;
  stopping(): boolean;
  persist(): void;
  retireForeground(): Promise<void>[];
  activate(): void;
  completed(): void;
  disposeApi(): Promise<void>;
}

/** The caller reserves the switch synchronously. Defer even client acquisition until
 * that reservation is visible; never tear down foreground sessions before commit. */
export function switchForegroundProvider(provider: FrontendProvider, host: SwitchHost): Promise<boolean> {
  return Promise.resolve().then(async () => {
    try {
      await host.target().ensureConnected();
      if (host.stopping()) throw new UiError(UiErrorCode.Stopping);
      host.persist();
    } catch {
      if (provider === "gemini_api") await host.disposeApi().catch(() => {});
      throw new UiError(UiErrorCode.ProviderUnavailable);
    }
    await Promise.allSettled(host.retireForeground());
    host.activate();
    if (provider === "subscription") await host.disposeApi();
    host.completed();
    return true;
  });
}
