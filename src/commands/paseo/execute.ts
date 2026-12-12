import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { canonicalPath, expandPath } from "../../path-utils.js";
import { acquireExclusiveLock, snapshotDirChain, verifyDirChain, type ExclusiveLockHandle } from "../../bridge/safe-io.js";
import {
  PASEO_CONFIG_MAX_BYTES, PROVIDERS_MAP_MAX_BYTES, BPA_PLUGIN_ID, BRAIN_PLUGIN_ID, type ParsedPaseoArgs,
  type PaseoExecResult, type PaseoCommandDeps, type PaseoPlanChange, type PaseoCommandResult,
} from "./model.js";
import { type AgyDetectContext, validateAndExtractObjects, detectPluginEnabled, resolveTargetBots, detectAgyProfiles } from "./detect.js";
import { safeFail, type SafeJsonRead, readJsonFileSafe, writeJsonAtomic } from "./io.js";
import { planPaseo } from "./planner.js";

function shellQuote(value: string): string {
  return /^[A-Za-z0-9._/@:~-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function resolvePaseoHome(override: string | undefined, env: NodeJS.ProcessEnv, home: string): string {
  return expandPath(override?.trim() || env.PASEO_HOME?.trim() || "~/.paseo", home);
}

function resolveProvidersMapPath(wandaHome: string, env: NodeJS.ProcessEnv, home: string): string {
  return env.WANDA_PASEO_PROVIDERS_FILE?.trim()
    ? expandPath(env.WANDA_PASEO_PROVIDERS_FILE, home)
    : resolve(wandaHome, "paseo-providers.json");
}

function resolveWandaBinary(wandaHome: string, home: string, override?: string): string {
  if (override?.trim()) return override.trim();
  for (const candidate of [resolve(home, ".local/bin/wanda"), resolve(wandaHome, "bin/wanda")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "wanda";
}

function resolvePaseoBinary(env: NodeJS.ProcessEnv, platform: string): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, "paseo");
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* continue */ }
  }
  if (platform === "darwin") {
    const bundled = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
    try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch { /* continue */ }
  }
  return undefined;
}

function defaultExecPaseo(binary: string, args: string[]): PaseoExecResult {
  const result = spawnSync(binary, args, { encoding: "utf8", shell: false, timeout: 30_000 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function runPaseoCommand(args: ParsedPaseoArgs, deps: PaseoCommandDeps): PaseoCommandResult {
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const defaultPaseoHome = expandPath(env.PASEO_HOME?.trim() || "~/.paseo", home);
  const paseoHome = resolvePaseoHome(args.paseoHome, env, home);
  const canonicalPaseoHome = canonicalPath(paseoHome);
  const targetIsDefaultDaemon = !args.paseoHome && !env.PASEO_HOST?.trim() && paseoHome === defaultPaseoHome;
  const configPath = resolve(paseoHome, "config.json");
  const providersMapPath = resolveProvidersMapPath(deps.wandaHome, env, home);
  const wandaBinary = resolveWandaBinary(deps.wandaHome, home, deps.wandaBinary);
  const warnings: string[] = [];
  const nextSteps: string[] = [];

  let pluginsEnabled = false;
  let bpaPluginEnabled = false;
  let brainPluginEnabled = false;
  let changes: PaseoPlanChange[] | undefined;

  const failResult = (error: string, customNextSteps?: string[]): PaseoCommandResult => ({
    kind: "error",
    action: args.action,
    exitCode: 1,
    dryRun: args.dryRun,
    paseoHome,
    configPath,
    providersMapPath,
    pluginsEnabled,
    bpaPluginEnabled,
    brainPluginEnabled,
    ...(changes ? { changes } : {}),
    warnings,
    nextSteps: customNextSteps ?? nextSteps,
    error,
  });

  const knownAcpProxyScripts = new Set<string>();
  for (const root of [deps.appRoot, resolve(deps.wandaHome, "app")]) {
    if (!root) continue;
    const script = resolve(root, "dist", "acp-proxy.js");
    knownAcpProxyScripts.add(script);
    knownAcpProxyScripts.add(canonicalPath(script));
  }
  const detectCtx: AgyDetectContext = { wandaHome: deps.wandaHome, home, knownAcpProxyScripts };

  // Cooperative lock protects read-modify-write across concurrent wanda paseo invocations.
  let syncLock: ExclusiveLockHandle | undefined;
  if (args.action !== "status" && !args.dryRun) {
    try {
      if (!fs.existsSync(deps.wandaHome)) fs.mkdirSync(deps.wandaHome, { recursive: true, mode: 0o700 });
      const wandaHomeDirs = snapshotDirChain(deps.wandaHome, safeFail);
      syncLock = acquireExclusiveLock(
        resolve(deps.wandaHome, "paseo-sync.lock"),
        () => verifyDirChain(wandaHomeDirs, safeFail),
        { waitMs: 5000, busy: () => { throw new Error("paseo_sync_busy"); }, fail: safeFail },
      );
    } catch (error) {
      return failResult(`Failed to acquire Wanda Paseo lock (${(error as Error).message}).`);
    }
  }

  try {
    let paseoConfigSnap: SafeJsonRead;
    try { paseoConfigSnap = readJsonFileSafe(configPath, PASEO_CONFIG_MAX_BYTES, { platform }); }
    catch (error) { return failResult(`Failed to safely read Paseo config (${(error as Error).message}).`); }

    let brainMapSnap: SafeJsonRead;
    try { brainMapSnap = readJsonFileSafe(providersMapPath, PROVIDERS_MAP_MAX_BYTES, { requirePrivate: true, platform }); }
    catch (error) { return failResult(`Failed to safely read ${providersMapPath} (${(error as Error).message}).`); }

    const paseoConfig = structuredClone(paseoConfigSnap.data);
    const originalBrain = brainMapSnap.data;
    let documents: ReturnType<typeof validateAndExtractObjects>;
    try {
      documents = validateAndExtractObjects(paseoConfig, originalBrain);
    } catch (error) {
      return failResult(`Refusing to modify malformed config structure (${(error as Error).message}).`);
    }

    pluginsEnabled = paseoConfig.pluginsEnabled === true;
    bpaPluginEnabled = detectPluginEnabled(paseoConfig, BPA_PLUGIN_ID);
    brainPluginEnabled = detectPluginEnabled(paseoConfig, BRAIN_PLUGIN_ID);

    const { bots, warnings: discoveryWarnings } = resolveTargetBots(args, deps);
    warnings.push(...discoveryWarnings);

    const plan = planPaseo({ args, bots, agyProfiles: detectAgyProfiles(documents.paseoProviders, detectCtx),
      documents: { ...documents, brainMap: originalBrain }, canonicalPaseoHome, wandaBinary, configPath,
      providersMapPath, bpaPluginEnabled, brainPluginEnabled });
    if (plan.kind === "status") return {
      kind: "ok", action: "status", exitCode: 0, paseoHome, configPath, providersMapPath,
      pluginsEnabled, bpaPluginEnabled, brainPluginEnabled, bots: plan.items, warnings, nextSteps: plan.nextSteps,
    };
    changes = plan.changes;
    warnings.push(...plan.warnings);
    const { paseoConfigDirty, brainMapDirty, bpaSlotStructureChanged, needsBrainPlugin,
      agents, paseoProviders, brainMap, brainProviders, managedProviders } = plan;

    const execPaseo = deps.execPaseo ?? defaultExecPaseo;
    const pluginDir = deps.appRoot
      ? resolve(deps.appRoot, "plugins", BRAIN_PLUGIN_ID)
      : resolve(deps.wandaHome, "app", "plugins", BRAIN_PLUGIN_ID);
    const shouldInstallPlugin = args.action === "sync" && needsBrainPlugin && !brainPluginEnabled && args.installPlugin && !args.dryRun;
    const shouldReloadBpaPlugin = bpaPluginEnabled && (bpaSlotStructureChanged || changes.some((c) => c.mode === "plugin"));
    let paseoBinForActions: string | undefined;

    // Preflight ALL external gates BEFORE persisting any config file.
    if (shouldInstallPlugin) {
      if (!targetIsDefaultDaemon) {
        return failResult(
          "Refusing to run --install-plugin when targeting a non-default Paseo home or remote PASEO_HOST; install the plugin on that daemon manually.",
          [`paseo plugin install ${shellQuote(pluginDir)}`],
        );
      }
      if (!pluginsEnabled) {
        return failResult(
          "Paseo plugins are disabled (pluginsEnabled is not true); refusing to enable plugins automatically.",
          ["Enable plugins in Paseo (Settings -> Plugins -> Enable plugins), then re-run with --install-plugin."],
        );
      }
      paseoBinForActions = deps.execPaseo ? "paseo" : resolvePaseoBinary(env, platform);
      if (!paseoBinForActions) return failResult("paseo CLI not found in PATH.", [`paseo plugin install ${shellQuote(pluginDir)}`]);
      if (!fs.existsSync(resolve(pluginDir, "paseo-plugin.json"))) {
        return failResult(`Bundled plugin directory not found at ${pluginDir}.`);
      }
    }

    if (args.reload && !args.dryRun) {
      if (!targetIsDefaultDaemon) {
        return failResult(
          "Refusing to run --reload against default daemon when --paseo-home or PASEO_HOST targets another daemon.",
          [shouldReloadBpaPlugin ? `paseo plugin reload ${BPA_PLUGIN_ID} && paseo reload` : "paseo reload"],
        );
      }
      paseoBinForActions ??= deps.execPaseo ? "paseo" : resolvePaseoBinary(env, platform);
      if (!paseoBinForActions) return failResult("paseo CLI not found in PATH; cannot reload Paseo.", ["paseo reload"]);
    }

    // Serialize and enforce byte budgets BEFORE writing either file.
    let nextPaseoText: string | undefined;
    let nextBrainText: string | undefined;
    if (paseoConfigDirty) {
      agents.providers = paseoProviders;
      paseoConfig.agents = agents;
      nextPaseoText = JSON.stringify(paseoConfig, null, 2) + "\n";
      if (Buffer.byteLength(nextPaseoText, "utf8") > PASEO_CONFIG_MAX_BYTES) {
        return failResult(`Serialized ${configPath} exceeds ${PASEO_CONFIG_MAX_BYTES} byte safety limit.`);
      }
    }
    if (brainMapDirty) {
      brainMap.providers = brainProviders;
      if (Object.keys(managedProviders).length > 0) brainMap.managedProviders = managedProviders;
      else delete brainMap.managedProviders;
      nextBrainText = JSON.stringify(brainMap, null, 2) + "\n";
      if (Buffer.byteLength(nextBrainText, "utf8") > PROVIDERS_MAP_MAX_BYTES) {
        return failResult(`Serialized ${providersMapPath} exceeds ${PROVIDERS_MAP_MAX_BYTES} byte safety limit.`);
      }
    }

    // Persist in safe convergence order (no cross-file rollback that could overwrite external edits):
    // - sync: write paseo-providers.json first, then Paseo config.json
    // - unlink: write Paseo config.json first, then paseo-providers.json
    if (!args.dryRun) {
      const tightenBrainParent = canonicalPath(dirname(providersMapPath)) === canonicalPath(deps.wandaHome);
      const writePaseo = () => {
        if (nextPaseoText !== undefined) {
          writeJsonAtomic(configPath, nextPaseoText, {
            expectedStat: paseoConfigSnap.stat,
            dirs: paseoConfigSnap.dirs,
            platform,
          });
        }
      };
      const writeBrain = () => {
        if (nextBrainText !== undefined) {
          writeJsonAtomic(providersMapPath, nextBrainText, {
            expectedStat: brainMapSnap.stat,
            dirs: brainMapSnap.dirs,
            mode: 0o600,
            tightenParentTo0700: tightenBrainParent,
            requirePrivate: true,
            platform,
          });
        }
      };
      try {
        if (args.action === "sync") { writeBrain(); writePaseo(); }
        else { writePaseo(); writeBrain(); }
      } catch (error) {
        return failResult(`Failed to persist configuration (${(error as Error).message}); re-run the command to converge.`);
      }
    }

    if (shouldInstallPlugin && paseoBinForActions) {
      const installRes = execPaseo(paseoBinForActions, ["plugin", "install", pluginDir]);
      if (installRes.status !== 0) {
        return failResult(
          `Failed to install ${BRAIN_PLUGIN_ID} via paseo CLI (exit ${installRes.status}).`,
          [`paseo plugin install ${shellQuote(pluginDir)}`],
        );
      }
    } else if (args.action === "sync" && needsBrainPlugin && !brainPluginEnabled) {
      nextSteps.push(`paseo plugin install ${shellQuote(pluginDir)}`);
    }

    if (args.reload && !args.dryRun && paseoBinForActions) {
      if (shouldReloadBpaPlugin) {
        const plugReload = execPaseo(paseoBinForActions, ["plugin", "reload", BPA_PLUGIN_ID]);
        if (plugReload.status !== 0) {
          return failResult(
            `paseo plugin reload ${BPA_PLUGIN_ID} failed (exit ${plugReload.status}).`,
            [`paseo plugin reload ${BPA_PLUGIN_ID} && paseo reload`],
          );
        }
      }
      const cfgReload = execPaseo(paseoBinForActions, ["reload"]);
      if (cfgReload.status !== 0) {
        return failResult(`paseo reload failed (exit ${cfgReload.status}).`, ["paseo reload"]);
      }
    } else if (paseoConfigDirty) {
      nextSteps.push(
        bpaSlotStructureChanged && bpaPluginEnabled
          ? `paseo plugin reload ${BPA_PLUGIN_ID} && paseo reload`
          : "paseo reload",
      );
    }

    return {
      kind: "ok", action: args.action, exitCode: 0, dryRun: args.dryRun,
      paseoHome, configPath, providersMapPath, pluginsEnabled, bpaPluginEnabled, brainPluginEnabled,
      changes, warnings, nextSteps,
    };
  } finally {
    syncLock?.release();
  }
}
