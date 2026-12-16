import type { Locale } from "../i18n.js";
import { extractSafeErrorCode, log } from "../logger.js";
import { RestartGuard, RESTART_WINDOW_MS } from "./restart-guard.js";
import { acquireInstanceLock, instanceLockPath, InstanceLockError, type InstanceLock } from "./instance-lock.js";

export interface RuntimeHooks {
  stopping(): boolean;
  started(): void;
  shutdown(callback: () => Promise<void>): void;
}
export interface GuardedRuntimeOptions {
  stateFile?: string;
  instanceLock?: InstanceLock;
  locale?: Locale;
  events?: Pick<NodeJS.Process, "on" | "off">;
  exit?: (code: number) => void;
  setExitCode?: (code: number) => void;
  schedule?: (callback: () => void, ms: number, keepAlive?: boolean) => () => void;
}
/** Injectable lifecycle seam: tests never initialize ACP, Telegram or a service manager. */
export async function runGuardedRuntime(run: (hooks: RuntimeHooks) => Promise<void>, guard: RestartGuard,
  options: GuardedRuntimeOptions = {}): Promise<number> {
  let lock: InstanceLock | undefined;
  try {
    const stateFile = options.stateFile ?? guard.path;
    lock = options.instanceLock ?? acquireInstanceLock(stateFile);
    if (lock.path !== instanceLockPath(stateFile)) throw new InstanceLockError("unsafe");
    lock.verify();
  } catch (error) {
    if (!options.instanceLock) lock?.release();
    log(error instanceof InstanceLockError && error.reason === "occupied" ? "instance_already_running" : "instance_lock_failed");
    return 1;
  }
  try {
    if (lock.recovered) log("instance_lock_recovered");
    return await runLockedRuntime(run, guard, options);
  } finally { lock.release(); }
}
async function runLockedRuntime(run: (hooks: RuntimeHooks) => Promise<void>, guard: RestartGuard,
  options: GuardedRuntimeOptions): Promise<number> {
  if (!guard.begin()) return 0;
  const events = options.events ?? process;
  const schedule = options.schedule ?? ((callback, ms, keepAlive) => {
    const timer = setTimeout(callback, ms); if (!keepAlive) timer.unref(); return () => clearTimeout(timer);
  });
  let cancelStable: (() => void) | undefined, cleanup: (() => Promise<void>) | undefined;
  let cleanupPromise: Promise<void> | undefined, fatalCleanup: Promise<number> | undefined;
  let signalCleanup: Promise<void> | undefined, cancelSignalWatchdog: (() => void) | undefined;
  let signalled = false, terminated = false, shutdownFailedLogged = false, failureCode: number | undefined;
  const clean = () => cleanupPromise ??= Promise.resolve().then(() => cleanup?.());
  const logShutdownFailure = () => {
    if (!shutdownFailedLogged) { shutdownFailedLogged = true; log("shutdown_failed"); }
  };
  const terminate = (code: number) => {
    if (!terminated) { terminated = true; (options.exit ?? (code => process.exit(code)))(code); }
  };
  const armSignalWatchdog = () => {
    // Watchdog covers both cleanup and run() exit after a signal; must stay referenced.
    cancelSignalWatchdog ??= schedule(() => terminate(failureCode ?? 0), 10_000, true);
  };
  const startSignalShutdown = () => {
    if (!signalled || !cleanup || signalCleanup || fatalCleanup || failureCode !== undefined) return;
    armSignalWatchdog();
    signalCleanup = clean().catch(() => { logShutdownFailure(); });
  };
  const fatal = (error: unknown): Promise<number> => {
    if (fatalCleanup) return fatalCleanup;
    // Account before cleanup: shutdown may hang or cross the stable-window deadline.
    cancelStable?.();
    if (!signalled) log("startup_failed", { code: extractSafeErrorCode(error), locale: options.locale });
    const code = failureCode = signalled ? 0 : guard.failure();
    (options.setExitCode ?? (code => { process.exitCode = code; }))(code);
    fatalCleanup = (async () => {
      // This watchdog MUST stay referenced; unresolved promises do not keep Node alive.
      const cancelExit = cancelSignalWatchdog ? undefined : schedule(() => terminate(code), 10_000, true);
      try { await clean(); } catch { if (signalled) logShutdownFailure(); /* Unsignalled fatal failure already accounted. */ }
      finally { cancelExit?.(); }
      return code;
    })();
    return fatalCleanup;
  };
  const onSignal = () => {
    signalled = true; cancelStable?.();
    if (failureCode === undefined) { armSignalWatchdog(); startSignalShutdown(); }
  };
  const onFatal = (error: unknown) => {
    if (failureCode !== undefined) return;
    void fatal(error).then(terminate);
  };
  events.on("SIGINT", onSignal); events.on("SIGTERM", onSignal);
  events.on("uncaughtException", onFatal); events.on("unhandledRejection", onFatal);
  try {
    await run({
      stopping: () => signalled || failureCode !== undefined,
      started: () => { if (!signalled && failureCode === undefined && !cancelStable) cancelStable = schedule(() => { guard.reset(); }, RESTART_WINDOW_MS); },
      shutdown: callback => { cleanup = callback; if (signalled) startSignalShutdown(); },
    });
    cancelStable?.();
    if (signalled) {
      startSignalShutdown();
      await (signalCleanup ?? clean().catch(() => { logShutdownFailure(); }));
      return failureCode ?? 0;
    }
    if (cleanup) {
      const cancelExit = schedule(() => terminate(failureCode ?? 0), 10_000, true);
      try { await clean(); } finally { cancelExit(); }
    }
    return failureCode ?? 0;
  } catch (error) { return await fatal(error); }
  finally {
    cancelStable?.();
    cancelSignalWatchdog?.();
    events.off("SIGINT", onSignal); events.off("SIGTERM", onSignal);
    events.off("uncaughtException", onFatal); events.off("unhandledRejection", onFatal);
  }
}
