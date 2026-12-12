import type { ChatControl } from "./chat-control.js";
import type { Runtime } from "./types.js";

interface IdleHost {
  controls: ChatControl;
  canHibernate(key: string, runtime: Runtime): boolean;
  hibernate(key: string, runtime: Runtime): Promise<void>;
}

/** Measure awake intervals, then revalidate ownership inside the chat's queue.
 * Scheduling a newer control synchronously supersedes a pending hibernation. */
export function reapIdleSessions(runtimes: ReadonlyMap<string, Runtime>, delta: number,
  timeout: number, tickMs: number, host: IdleHost): void {
  if (timeout <= 0) return;
  const { controls } = host;
  const jumped = delta < 0 || delta > Math.max(5000, tickMs * 3);
  for (const [key, runtime] of runtimes) {
    if (controls.queues.has(key) || !host.canHibernate(key, runtime)) { runtime.idleMs = 0; continue; }
    if (jumped) continue;
    runtime.idleMs += delta;
    if (runtime.idleMs < timeout) continue;
    const job = controls.guarded(key, async () => {
      if (controls.queues.get(key) !== job || runtimes.get(key) !== runtime ||
          !host.canHibernate(key, runtime) || runtime.idleMs < timeout) return;
      await host.hibernate(key, runtime);
    }, undefined);
    void job.catch(() => {});
  }
}
