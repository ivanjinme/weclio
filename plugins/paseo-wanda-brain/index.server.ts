import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadProviderBinding, type LoadBindingOptions, type ResolvedProviderBinding } from "./server/config.js";
import { defaultWandaCliRunner, type WandaCliRunner } from "./server/wanda-cli.js";

export interface ContributionOptions extends LoadBindingOptions { cli?: WandaCliRunner }
type Snapshot = { binding: ResolvedProviderBinding; defaultCwd: string; source: string };
type Cursor = { epoch: string; seq: number };
type Page = { entries: readonly { turnId?: string; item: { type: string; text?: string } }[]; hasOlder: boolean; startCursor: Cursor | null };

function boundText(text: string) {
  let out = text.slice(0, 256 * 1024);
  while (Buffer.byteLength(JSON.stringify(out)) > 480 * 1024) out = out.slice(0, Math.floor(out.length * .75));
  return out;
}
async function messages(turnId: string, refetch: (options: {
  direction: "tail" | "before"; cursor?: Cursor; limit: number; wholeTurns: boolean;
}) => Promise<Page>) {
  let cursor: Cursor | undefined;
  for (let page = 0; page < 4; page++) {
    const result = await refetch({ direction: cursor ? "before" : "tail", cursor, limit: 8, wholeTurns: true });
    const entries = result.entries.filter(e => e.turnId === turnId);
    if (entries.length) {
      const text = (type: string) => boundText(entries.filter(e => e.item.type === type && typeof e.item.text === "string")
        .map(e => e.item.text!.trim()).filter(Boolean).join("\n\n"));
      return { user: text("user_message"), assistant: text("assistant_message") };
    }
    if (!result.hasOlder || !result.startCursor) return;
    cursor = result.startCursor;
  }
}

export function createContribution(options: ContributionOptions = {}) {
  const cli = options.cli ?? defaultWandaCliRunner;
  return function contribute(server: PluginServerContext) {
    const sessions = new Map<string, Snapshot>(), archived = new Set<string>(), pending = new Set<string>();
    const opening = new Map<string, ResolvedProviderBinding>();
    const forget = async ({ agent }: { agent: { id: string } }) => { opening.delete(agent.id); sessions.delete(agent.id); };
    const open = server.addHook("agent.open.before", async ({ request }, { signal }) => {
      if (request.purpose === "history" || request.background) return;
      const id = request.agentId;
      opening.delete(id); sessions.delete(id);
      const lookup = loadProviderBinding(request.provider, options);
      if (lookup.kind === "unbound") return;
      if (lookup.kind === "config_error") { console.error("[paseo-wanda-brain] " + lookup.reason); return; }
      if (lookup.kind === "invalid_binding") throw new Error("Invalid Wanda provider binding: " + lookup.reason);
      const { binding } = lookup;
      // A later open, close or dispose supersedes this request during the CLI call.
      opening.set(id, binding);
      let brain;
      try {
        brain = await cli.fetchBrainContext(binding, request.cwd, signal);
        if (signal.aborted || opening.get(id) !== binding) return;
      } finally { if (opening.get(id) === binding) opening.delete(id); }
      // Changes to the provider map take effect on next open, never mid-turn.
      if (brain.historyArchiveEnabled && binding.archiveHistory !== false) {
        sessions.set(id, { binding, defaultCwd: brain.defaultCwd, source: binding.proxySource ?? brain.proxySource });
        if (sessions.size > 512) sessions.delete(sessions.keys().next().value!);
      }
      const m = brain.mcpEnabled && binding.mcpEnabled !== false && brain.mcpServer;
      return { ...request,
        appendSystemPrompt: brain.instructions ? [...(request.appendSystemPrompt ?? []), brain.instructions] : request.appendSystemPrompt,
        mcpServers: m ? { ...request.mcpServers, [m.name || "wanda-brain"]: {
          type: "stdio" as const, command: m.command, args: m.args, env: m.env,
        } } : request.mcpServers };
    });
    const turn = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo, signal }) => {
      const snapshot = sessions.get(agent.id);
      if (!snapshot || agent.background || !turnId || snapshot.binding.providerId !== agent.provider) return;
      try {
        const ref = paseo.agents.ref(agent.id), texts = await messages(turnId, opts => ref.timeline.refetch(opts));
        if (!texts) return;
        for (const role of ["user", "assistant"] as const) {
          if (signal.aborted || sessions.get(agent.id) !== snapshot) return;
          const key = "paseo:" + agent.id + ":" + turnId + ":" + role;
          if (!texts[role] || archived.has(key) || pending.has(key)) continue;
          pending.add(key);
          try {
            const result = await cli.appendHistory(snapshot.binding, {
              role, kind: role === "assistant" && outcome.kind !== "completed" ? "partial" : "message",
              origin: "interactive", chatKey: snapshot.source, sessionId: agent.id, cwd: agent.cwd,
              expectedDefaultCwd: snapshot.defaultCwd, text: texts[role], idempotencyKey: key,
            }, signal);
            if (result.status === "target_mismatch") return;
            if (result.kind === "error" || result.status === "failed") throw new Error("append_failed");
            archived.add(key);
            if (archived.size > 2048) archived.delete(archived.values().next().value!);
          } catch { console.error("[paseo-wanda-brain] History append failed."); }
          finally { pending.delete(key); }
        }
      } catch { console.error("[paseo-wanda-brain] Timeline fetch failed."); }
    });
    const close = server.addHook("agent.close.after", forget);
    const archive = server.addHook("agent.archive.after", forget);
    return () => { opening.clear(); sessions.clear(); archived.clear(); pending.clear(); open(); turn(); close(); archive(); };
  };
}
export default createContribution();
