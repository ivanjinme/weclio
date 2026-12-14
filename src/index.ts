import { homedir } from "node:os";
import { normalizeLaunchEnv } from "./env-file.js";
import { resolveRuntimeBotRouting, type LaunchContext } from "./runtime-routing.js";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { expandPath } from "./core/paths.js";
import { log, registerSecret } from "./logger.js";
import { createSessionClient } from "./session-client.js";
import { seedSkillManager } from "./bridge/skills/skills.js";
import { backendCli } from "./backend/registry.js";
import { DEFAULT_BACKEND } from "./backend/types.js";
import { StateStore } from "./bridge/state-store.js";
import { CronScheduler } from "./bridge/cron/scheduler.js";
import { reviewPrompt } from "./backend/review.js";
import { autoReview } from "./bridge/review/review.js";
import { SessionManager, sessionManagerOptions } from "./bridge/session/manager.js";
import { createTelegramBot } from "./telegram/bot.js";
import { RestartGuard } from "./runtime/restart-guard.js";
import { type InstanceLock } from "./runtime/instance-lock.js";
import { runGuardedRuntime, type GuardedRuntimeOptions, type RuntimeHooks } from "./runtime/guarded-runtime.js";
import { readWandaVersion } from "./version.js";

export const { checkVersion: checkAgyVersion, parse: parseSupportedVersion } = backendCli.agy;
export { runGuardedRuntime, type GuardedRuntimeOptions, type RuntimeHooks };
export async function main(instanceLock?: InstanceLock, launchContext?: LaunchContext): Promise<number> {
  const baseDir = process.cwd(), home = homedir();
  const launch = launchContext ?? { baseDir, home, env: normalizeLaunchEnv(process.env, baseDir, home) };
  const stateFile = expandPath(launch.env.STATE_FILE ?? "~/.wanda/state/state.json", launch.home);
  const guard = new RestartGuard(stateFile);
  return runGuardedRuntime(hooks => runBot(hooks, launch), guard, { stateFile, instanceLock });
}
async function runBot(hooks: RuntimeHooks, launch: LaunchContext): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("需要 Node.js >= 24");
  const telegramConfig = loadConfig(launch.env, launch.home);
  const { token, allowedIds, ...config } = telegramConfig;
  const routing = resolveRuntimeBotRouting(config, launch);
  registerSecret(launch.env.GEMINI_API_KEY);
  const kind = config.agentBackend ?? DEFAULT_BACKEND, cli = backendCli[kind];
  const version = await cli.checkVersion(cli.binary(config));
  if (hooks.stopping()) return;
  seedSkillManager({ defaultCwd: config.defaultCwd, allowedRoots: config.allowedCwdRoots,
    stateFile: config.stateFile, autoSeedSkillManager: config.autoSeedSkillManager });
  const store = new StateStore(config.stateFile);
  const client = createSessionClient(kind, config, routing, launch.env);
  // loadConfig supplies the production idle timeout; standalone managers default to disabled.
  const manager = new SessionManager(client, store, sessionManagerOptions(config));
  const telegram = createTelegramBot(telegramConfig, manager, () => ({ version, pid: manager.client.pid,
    connected: manager.client.connected ?? false }), { runReviewPrompt: reviewPrompt(config, launch.env) });
  const scheduler = new CronScheduler({
    allowedIds, defaultCwd: config.defaultCwd, allowedCwdRoots: config.allowedCwdRoots, stateFile: config.stateFile,
    cronEnabled: config.cronEnabled, cronMaxConcurrency: config.cronMaxConcurrency, cronModel: config.cronModel,
    cronEffort: config.cronEffort, agentBackend: kind, historyArchiveEnabled: config.historyArchiveEnabled, knowledgeRoot: config.knowledgeRoot,
  }, manager, telegram.deliverScheduledResult);
  telegram.setCronScheduler(scheduler);
  const reviewAuto = autoReview({ reviewAutoEnabled: config.reviewAutoEnabled, historyArchiveEnabled: config.historyArchiveEnabled,
    reviewAutoIntervalMinutes: config.reviewAutoIntervalMinutes, reviewAutoMaxRunsPerDay: config.reviewAutoMaxRunsPerDay },
    telegram.review, telegram.deliverAutoReview, telegram.isReviewBusy);
  await runBotLifecycle({ client, manager, telegram, scheduler, reviewAuto }, hooks);
}

export interface BotLifecycleDeps {
  client: { ensureConnected(): Promise<unknown>; readonly pid?: number };
  manager: { dispose(): Promise<void> };
  telegram: {
    bot: { isRunning(): boolean; stop(): Promise<void>; start(options?: { allowed_updates?: ReadonlyArray<"message" | "callback_query"> }): Promise<void> };
    registerCommands(): Promise<void>;
    abortPendingOperations(): void;
    dispose(): Promise<void>;
  };
  scheduler: { start(): void; stop(): Promise<void> };
  reviewAuto: { start(): void; stop(): Promise<void> };
}

export async function runBotLifecycle(deps: BotLifecycleDeps, hooks: RuntimeHooks): Promise<void> {
  const { client, manager, telegram, scheduler, reviewAuto } = deps;
  const isAbortError = (error: unknown) => error instanceof Error && error.name === "AbortError";
  let stopping: Promise<void> | undefined;
  const shutdown = () => {
    stopping ??= (async () => {
      telegram.abortPendingOperations();
      const polling = telegram.bot.isRunning() ? telegram.bot.stop() : Promise.resolve();
      // Observe polling rejection immediately, then preserve cleanup ordering even on failure.
      void polling.catch(() => {});
      try { await reviewAuto.stop(); }
      finally {
        try { await scheduler.stop(); }
        finally {
          try { await manager.dispose(); }
          finally {
            try { await polling.catch(error => { if (!isAbortError(error)) throw error; }); }
            finally { await telegram.dispose(); }
          }
        }
      }
      log("stopped");
    })();
    return stopping;
  };
  hooks.shutdown(shutdown);
  if (hooks.stopping()) return;
  await client.ensureConnected(); // Cold start performs handshake only, no session.
  if (hooks.stopping() || stopping) return;
  await telegram.registerCommands();
  if (hooks.stopping() || stopping) return;
  scheduler.start();
  reviewAuto.start();
  log("started", { pid: client.pid, version: readWandaVersion() });
  hooks.started();
  await telegram.bot.start({ allowed_updates: ["message", "callback_query"] });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().then(code => { process.exitCode = code; }).catch(() => { log("startup_failed"); process.exitCode = 1; });
}
