import type { AgentBackend, BackendNotice } from "../src/backend/types.js";
import { AgySessions } from "../src/backend/agy/sessions.js";
import type { RecoveryOptions } from "../src/backend/agy/recovery.js";

// Run offline fake wires through the production agy session boundary, not a special manager mode.
export function agyFixture(client: AgentBackend, config?: RecoveryOptions) {
  const notices = new Set<BackendNotice>();
  const sessions = new AgySessions(client, (...args) => notices.forEach(fn => fn(...args)), config);
  if (client.capabilities.kind !== "agy") return sessions;
  const send = client.prompt.bind(client), cancel = client.cancel.bind(client), respond = client.respondPermission.bind(client);
  const close = client.closeSession.bind(client), dispose = client.dispose.bind(client), updates = client.onSessionUpdate.bind(client);
  const disconnect = client.onDisconnect.bind(client);
  Object.assign(client, { hasBackgroundWork: sessions.hasBackgroundWork, trackAcpPermission: sessions.trackAcpPermission });
  client.onNotice = fn => { notices.add(fn); return () => notices.delete(fn); };
  client.prompt = (...args) => sessions.prompt(send, ...args);
  client.cancel = (id, user) => { sessions.cancel(id, user); return cancel(id); };
  client.respondPermission = async (...args) => {
    const trip = sessions.decision(...args);
    await respond(...args); trip?.();
  };
  client.closeSession = (id, options) => { sessions.clear(id); return close(id, options); };
  client.dispose = () => { sessions.clear(); return dispose(); };
  client.onSessionUpdate = fn => updates((id, update) => { if (sessions.update(id, update)) fn(id, update); });
  client.onDisconnect = fn => disconnect((reason, id) => { sessions.clear(id); fn(reason, id); });
  return sessions;
}
