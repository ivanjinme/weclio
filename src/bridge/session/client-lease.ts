import { capabilitiesFor, type CompatibleAgentBackend } from "../../backend/types.js";
import type { ExecutionIdentity } from "./execution-target.js";

export type IsolatedClientFactory = (identity: ExecutionIdentity) => CompatibleAgentBackend;

let nextKey = 0;
const keys = new WeakMap<CompatibleAgentBackend, number>();
export function clientKey(client: CompatibleAgentBackend): number {
  let key = keys.get(client);
  if (key === undefined) keys.set(client, key = ++nextKey);
  return key;
}

/** One subscription set per actual client. The foreground and each borrowed run
 * own one reference each; dropping a provider must not orphan its background work. */
export class ClientLease {
  readonly key: number;
  readonly capabilities;
  private references = 1;
  private subscriptions: Array<() => void> = [];
  constructor(readonly client: CompatibleAgentBackend) {
    this.key = clientKey(client);
    this.capabilities = Object.freeze({ ...capabilitiesFor(client.capabilities) });
  }
  subscribe(unsubscribe: () => void): void { this.subscriptions.push(unsubscribe); }
  retain(): this {
    if (!this.references) throw new Error("client_released");
    this.references++;
    return this;
  }
  async release(): Promise<void> {
    if (!this.references || --this.references) return;
    for (const unsubscribe of this.subscriptions.splice(0)) {
      try { unsubscribe(); } catch { /* One failed handler must not prevent disposal. */ }
    }
    await this.client.dispose();
  }
}
