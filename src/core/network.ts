import * as net from "node:net";

export const DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2000;

// Give each address a chance on slow routes without shortening a user-supplied timeout.
export function ensureNetworkAutoSelectFamilyTimeout(minTimeoutMs = DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS): void {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < minTimeoutMs)
    net.setDefaultAutoSelectFamilyAttemptTimeout(minTimeoutMs);
}
