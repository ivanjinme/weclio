import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { loadBrainConfig, loadConfig, type Config } from "../../config.js";
import { canonicalPath } from "../../path-utils.js";
import { LOG_EVENT_SET } from "../../logger.js";
import { guardProfileDirectory, inspectServiceEnvBinding, readProfileEnv, requireProfile } from "../../profiles.js";
import { RestartGuard, RESTART_TRIPPED_MESSAGE } from "../../runtime/restart-guard.js";
import { isValidVersionString } from "../../version.js";
import {
  OpsError, fail, clean, validateLabel, parseArgs, type Dependencies, servicePathDirectories,
  createDependencies, sensitiveKey, childEnvironment, resolvePersistentNode, parseDotEnv, statusSummary,
} from "./environment.js";
import { renderLaunchdPlist } from "./launchd.js";
import { renderSystemdUnit } from "./systemd.js";

// Create/check one component at a time; never traverse a symlink parent, even during mkdir.
function serviceDirectories(io: Dependencies["fs"], directory: string) {
  const paths: string[] = [];
  for (let p = resolve(directory);; p = dirname(p)) { paths.unshift(p); if (dirname(p) === p) break; }
  const dirs: Array<{ path: string; stat: fs.Stats }> = [];
  const verify = () => {
    for (const d of dirs) {
      const now = io.lstatSync(d.path);
      if (!now.isDirectory() || now.isSymbolicLink() || now.dev !== d.stat.dev || now.ino !== d.stat.ino)
        fail("Service configuration directory changed.");
    }
  };
  for (const path of paths) {
    verify();
    try { io.mkdirSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = io.lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("Refusing a symlink service directory.");
    dirs.push({ path, stat });
  }
  verify();
  return { dirs, verify };
}
function atomicServiceWrite(io: Dependencies["fs"], target: string, content: string): void {
  const { dirs, verify } = serviceDirectories(io, dirname(target));
  const checkTarget = () => {
    verify();
    try {
      const s = io.lstatSync(target);
      if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) fail("Refusing an unsafe service configuration.");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const temp = target + ".tmp." + randomBytes(8).toString("hex");
  let fd: number | undefined, dir: number | undefined, created = false;
  try {
    checkTarget();
    dir = io.openSync(dirname(target), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const parent = io.fstatSync(dir), expected = dirs.at(-1)!.stat;
    if (parent.dev !== expected.dev || parent.ino !== expected.ino) fail("Service configuration directory changed.");
    fd = io.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    created = true;
    const checkTemp = () => {
      verify();
      const a = io.fstatSync(fd!), b = io.lstatSync(temp);
      if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.dev !== b.dev || a.ino !== b.ino)
        fail("Service temporary configuration changed.");
    };
    checkTemp(); io.fchmodSync(fd, 0o644); io.writeFileSync(fd, content); io.fsyncSync(fd);
    checkTemp(); checkTarget();
    // rename replaces a raced-in symlink/hardlink entry, never truncates its referent.
    io.renameSync(temp, target); created = false; io.fsyncSync(dir);
  } finally {
    for (const descriptor of [fd, dir]) if (descriptor !== undefined) { try { io.closeSync(descriptor); } catch { /* Suppress native paths. */ } }
    if (created) { try { verify(); io.unlinkSync(temp); } catch { /* Never clean through changed parents. */ } }
  }
}
export function safeLogs(raw: string, lines: number): string {
  return raw.trimEnd().split("\n").slice(-lines).map(line => {
    try {
      // Journal's short format prefixes the JSON; never return that prefix or unknown fields.
      const record = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
      if (typeof record.event !== "string" || !LOG_EVENT_SET.has(record.event)) return "[log entry suppressed]";
      const safe: Record<string, unknown> = { event: record.event };
      if (typeof record.time === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.time)) safe.time = record.time;
      for (const key of ["pid", "count", "attempt"])
        if (Number.isSafeInteger(record[key]) && Number(record[key]) >= 0) safe[key] = record[key];
      if (record.event === "started" && isValidVersionString(record.version)) safe.version = record.version.trim();
      return JSON.stringify(safe);
    } catch { return "[log entry suppressed]"; }
  }).join("\n");
}
function launchdHasRunningPid(stdout: string): boolean {
  const match = /"?PID"?\s*=\s*(\d+)\s*;?(?:\s|$)/.exec(stdout);
  return !!match && Number(match[1]) > 0;
}
export interface ServiceResult { exitCode: number; output: string; hasWarnings?: boolean }
export async function runService(args: string[], deps = createDependencies()): Promise<ServiceResult> {
  const output: string[] = [];
  const secrets = new Set<string>();
  const remember = (env: NodeJS.ProcessEnv) => {
    for (const [key, value] of Object.entries(env)) {
      if (value && sensitiveKey.test(key)) {
        secrets.add(value);
        if (key === "TELEGRAM_ALLOWED_USER_IDS") for (const id of value.split(",")) if (id.trim()) secrets.add(id.trim());
      }
    }
  };
  remember(deps.env);
  let exitCode = 0, quietIfClean = false;
  try {
    const o = parseArgs(args);
    quietIfClean = o.quietIfClean === true;
    if (!["darwin", "linux"].includes(deps.platform)) fail("Unsupported platform: only macOS (launchd) and Linux (systemd --user) are supported.");
    const mac = deps.platform === "darwin";
    if (deps.profile && (o.label || o.envFile)) fail("Profile routing cannot be combined with --label or --env-file.");
    const label = validateLabel(deps.profile?.label ?? o.label ?? (mac ? "com.wanda.service" : "wanda"));
    const unit = label.endsWith(".service") ? label : label + ".service";
    const expand = (p: string) => resolve(deps.cwd, p === "~" ? deps.home : p.startsWith("~/") ? resolve(deps.home, p.slice(2)) : p);
    const wandaHome = deps.env.WANDA_HOME?.trim() ? expand(deps.env.WANDA_HOME.trim()) : resolve(deps.home, ".wanda");
    const repoEnv = resolve(deps.repoRoot, ".env"), homeEnv = resolve(wandaHome, ".env");
    const isFile = (path: string) => { try { return deps.fs.statSync(path).isFile(); } catch { return false; } };
    const defaultEnvFile = canonicalPath(deps.repoRoot) === canonicalPath(resolve(wandaHome, "app"))
      ? homeEnv : (isFile(repoEnv) ? repoEnv : isFile(homeEnv) ? homeEnv : repoEnv);
    const envFile = expand(deps.profile?.envFile ?? o.envFile ?? deps.env.WANDA_ENV_FILE?.trim() ?? defaultEnvFile);
    const logFile = expand(o.logFile ?? deps.profile?.logFile ?? resolve(deps.home, "Library/Logs", label + ".log"));
    const target = mac ? resolve(deps.home, "Library/LaunchAgents", label + ".plist")
      : resolve(deps.home, ".config/systemd/user", unit);
    const domain = `gui/${deps.uid}`, service = domain + "/" + label;
    if (deps.profile && deps.profile.name !== "default") requireProfile(deps.profile, deps.fs);
    let parsed: NodeJS.ProcessEnv | undefined;
    try {
      parsed = deps.profile ? readProfileEnv(deps.profile, { fs: deps.fs }) : parseDotEnv(deps.fs.readFileSync(envFile, "utf8"));
      remember(parsed);
    } catch (error) {
      if (deps.profile && (error as NodeJS.ErrnoException).code !== "ENOENT") fail("Unsafe or unreadable profile .env (details suppressed).");
      // Missing config is reported by doctor/install; stopping/removing a service remains possible.
    }
    const noSecrets = (values: string[]) => {
      if (values.some(value => [...secrets].some(secret => value.includes(secret)))) fail("A path or argument overlaps sensitive configuration; refusing to display or persist it.");
    };
    for (const value of [envFile, logFile, target, deps.repoRoot]) clean(value);
    noSecrets([label, envFile, logFile, target, deps.repoRoot, o.node ?? deps.execPath]);
    const childEnv = childEnvironment(deps.env);
    const call = (binary: string, argv: string[]) => deps.run(binary, argv, childEnv);
    const plan = (binary: string, argv: string[], ignoreFailure = false) => {
      noSecrets([binary, ...argv]);
      if (o.dryRun) { output.push(`Run: ${JSON.stringify([binary, ...argv])}`); return; }
      const result = call(binary, argv);
      if (result.code !== 0 && !ignoreFailure) fail("Service command failed; check the user service manager/session (raw output suppressed).");
    };
    const stopLaunchd = () => {
      if (o.dryRun) { plan("launchctl", ["bootout", service]); return; }
      if (call("launchctl", ["bootout", service]).code === 0) return;
      const probe = call("launchctl", ["list", label]);
      // A failed per-label query alone is ambiguous. Require a successful full
      // listing without the label, not just a missing PID or a particular exit code.
      if (probe.code !== 0 && !launchdHasRunningPid(probe.stdout)) {
        const listing = call("launchctl", ["list"]);
        const rows = listing.stdout.trim().split(/\r?\n/);
        const entries = rows.slice(1).map(row => /^(?:-|\d+)\s+-?\d+\s+(\S.*)$/.exec(row.trim()));
        if (listing.code === 0 && /^PID\s+Status\s+Label$/.test(rows[0] ?? "") &&
          entries.every(match => match !== null) && !entries.some(match => match?.[1] === label)) return;
      }
      fail("Service still loaded or stop status unknown; configuration retained.");
    };
    const statusCommand: [string, string[]] = mac ? ["launchctl", ["list", label]]
      : ["systemctl", ["--user", "status", unit, "--no-pager"]];
    const configEnv = (): NodeJS.ProcessEnv => {
      if (!parsed) fail(".env is missing or unreadable.");
      // The daemon runs in repoRoot, regardless of the invoking terminal's cwd.
      const env = { ...parsed };
      const configPath = (p: string) => p === "~" || p.startsWith("~/") ? p : resolve(deps.repoRoot, p);
      for (const key of ["DEFAULT_CWD", "STATE_FILE"]) if (env[key]) env[key] = configPath(env[key]);
      if (env.KNOWLEDGE_ROOT?.trim()) env.KNOWLEDGE_ROOT = configPath(env.KNOWLEDGE_ROOT.trim());
      if (env.ALLOWED_CWD_ROOTS?.trim()) env.ALLOWED_CWD_ROOTS = env.ALLOWED_CWD_ROOTS.split(",").map(p => configPath(p.trim())).join(",");
      return env;
    };
    const config = (): Config => {
      if (!parsed) fail(".env is missing or unreadable.");
      try { return loadConfig(configEnv(), deps.home, { readOnly: true }); }
      catch { return fail("Configuration or STATE_FILE / DEFAULT_CWD isolation invalid (values suppressed)."); }
    };
    const tryStateConfig = (): Pick<Config, "stateFile"> | undefined => {
      // Operational controls must work before Telegram credentials are filled in.
      // Reuse read-only brain validation for path/allowlist/isolation safety; never
      // guess a state path from missing or invalid configuration.
      try { return loadBrainConfig(configEnv(), deps.home, { readOnly: true }); }
      catch { return undefined; }
    };
    const distEntry = resolve(deps.repoRoot, "dist/index.js");
    const report = (level: "OK" | "WARN" | "FAIL", message: string) => {
      output.push(`[${level}] ${message}`); if (level === "FAIL") exitCode = 1;
    };
    const inspectGuard = (c: Pick<Config, "stateFile">) => {
      const guard = new RestartGuard(c.stateFile, { fs: deps.fs, log: () => {} });
      if (guard.inspect()?.trippedAt) report("FAIL", RESTART_TRIPPED_MESSAGE);
      if (guard.invalid) report("WARN", "restart-guard.json invalid or unreadable; retained without modification");
    };
    const resetGuard = (c: Pick<Config, "stateFile">) => {
      if (o.dryRun) return;
      const guard = new RestartGuard(c.stateFile, { fs: deps.fs, log: () => {} });
      if (!guard.reset()) report("WARN", "restart-guard.json invalid or unreadable; retained without modification");
    };
    const resetConfiguredGuard = () => {
      if (o.dryRun) return; // Do not even evaluate configuration during start/restart plans.
      const c = tryStateConfig();
      if (c) resetGuard(c);
    };
    if (o.command === "doctor") {
      const { runDoctor } = await import("./doctor.js");
      await runDoctor({ o, deps, mac, parsed, envFile, distEntry, target, output, statusCommand,
        config, isFile, call, plan, report, inspectGuard });
    } else if (o.command === "install") {
      const node = resolvePersistentNode(o.node, deps);
      if (!node.supported) fail("Node executable must be version >= 24.");
      if (!node.persistent) fail("Node path is transient; use --node /path/to/persistent/node.");
      if (!isFile(distEntry)) fail("Missing dist/index.js; run pnpm build first.");
      const installConfig = config();
      const paths = servicePathDirectories(deps, node.path);
      const render = { label, nodePath: node.path, envFile, distEntry, repoRoot: deps.repoRoot, logFile, path: paths, description: deps.profile?.description };
      noSecrets([node.path, distEntry, ...paths]);
      const content = mac ? renderLaunchdPlist(render) : renderSystemdUnit(render);
      if (o.dryRun) output.push(`Write (0644): ${target}\n${content}`);
      else {
        // Refuse symlinks rather than overwrite an unrelated file through a service-file alias.
        try { if (deps.fs.lstatSync(target).isSymbolicLink()) fail("Refusing a symlink service configuration."); }
        catch (error) { if (error instanceof OpsError || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (deps.profile) {
          const binding = inspectServiceEnvBinding(deps.profile, deps.fs);
          if (binding !== "missing" && binding !== "matches") {
            fail("Existing user service does not clearly bind this bot's .env (such as a legacy profiles/ or custom service); uninstall or migrate it before installing.");
          }
        }
        if (mac) serviceDirectories(deps.fs, dirname(logFile));
        atomicServiceWrite(deps.fs, target, content);
      }
      resetGuard(installConfig);
      if (mac) {
        plan("launchctl", ["bootout", service], true);
        if (o.dryRun) {
          plan("launchctl", ["bootstrap", domain, target]);
          plan("launchctl", ["kickstart", service]);
        } else {
          // bootout can finish asynchronously on macOS; retry bootstrap briefly on transient unload races.
          const wait = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
          let bootstrapped = false;
          for (const delay of [0, 300, 600, 1000]) {
            if (delay > 0) await wait(delay);
            noSecrets(["launchctl", "bootstrap", domain, target]);
            if (call("launchctl", ["bootstrap", domain, target]).code === 0) { bootstrapped = true; break; }
          }
          if (!bootstrapped) fail("Service command failed; check the user service manager/session (raw output suppressed).");
          // RunAtLoad=true already starts the freshly bootstrapped service; use non-killing kickstart
          // only to ensure startup, and tolerate a transient race when launchd already reports a live PID.
          noSecrets(["launchctl", "kickstart", service]);
          if (call("launchctl", ["kickstart", service]).code !== 0) {
            const probe = call("launchctl", ["list", label]);
            if (probe.code !== 0 || !launchdHasRunningPid(probe.stdout)) {
              fail("Service command failed; check the user service manager/session (raw output suppressed).");
            }
          }
        }
      } else {
        plan("systemctl", ["--user", "daemon-reload"]);
        plan("systemctl", ["--user", "reset-failed", unit], true);
        plan("systemctl", ["--user", "enable", "--now", unit]);
      }
      output.push("[OK] Install " + (o.dryRun ? "plan only" : "completed"));
    } else if (o.command === "uninstall") {
      if (deps.profile) {
        let targetPresent = false;
        try { deps.fs.lstatSync(target); targetPresent = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (targetPresent) {
          guardProfileDirectory(dirname(target), deps.fs);
          if (!o.dryRun) {
            const binding = inspectServiceEnvBinding(deps.profile, deps.fs);
            if (binding !== "matches") {
              fail("Existing user service does not clearly bind this bot's .env (such as a legacy profiles/, symlink, or custom service); refusing to uninstall.");
            }
          }
        }
      }
      if (mac) stopLaunchd();
      else plan("systemctl", ["--user", "disable", "--now", unit]);
      if (o.dryRun) output.push(`Remove: ${target} (keep .env, state.json and logs)`);
      else deps.fs.rmSync(target, { force: true });
      if (!mac) plan("systemctl", ["--user", "daemon-reload"]);
      output.push("[OK] Uninstall " + (o.dryRun ? "plan only" : "completed; .env, state.json and logs retained"));
    } else if (o.command === "start") {
      if (!o.dryRun && !isFile(target)) fail("User service is not installed; run install first.");
      resetConfiguredGuard();
      if (mac) {
        plan("launchctl", ["bootstrap", domain, target], true);
        plan("launchctl", ["kickstart", service]);
      } else {
        plan("systemctl", ["--user", "reset-failed", unit], true);
        plan("systemctl", ["--user", "start", unit]);
      }
      output.push("[OK] Start " + (o.dryRun ? "plan only" : "requested"));
    } else if (o.command === "stop") {
      if (mac) stopLaunchd();
      else plan("systemctl", ["--user", "stop", unit]);
      output.push("[OK] Stop " + (o.dryRun ? "plan only" : "requested"));
    } else if (o.command === "restart") {
      resetConfiguredGuard();
      if (mac) plan("launchctl", ["kickstart", "-k", service]);
      else {
        plan("systemctl", ["--user", "reset-failed", unit], true);
        plan("systemctl", ["--user", "restart", unit]);
      }
      output.push("[OK] Restart " + (o.dryRun ? "plan only" : "requested"));
    } else if (o.command === "status") {
      const c = tryStateConfig();
      if (c) inspectGuard(c);
      report(isFile(target) ? "OK" : "WARN", "User service configuration " + (isFile(target) ? "exists" : "not installed"));
      if (o.dryRun) plan(...statusCommand);
      else {
        const result = call(...statusCommand);
        report(result.code === 0 ? "OK" : "FAIL", "User service " + statusSummary(deps.platform, result));
      }
    } else {
      if (mac) {
        if (o.dryRun) output.push(`Read last ${o.lines} lines: ${logFile}`);
        else if (!isFile(logFile)) output.push("[WARN] Log file does not exist yet; check service status.");
        else output.push(safeLogs(deps.fs.readFileSync(logFile, "utf8"), o.lines));
      } else {
        const argv = ["--user", "-u", unit, "-n", String(o.lines), "--no-pager"];
        if (o.dryRun) plan("journalctl", argv);
        else {
          const result = call("journalctl", argv);
          if (result.code !== 0) fail("Journal unavailable; check the user session (raw output suppressed).");
          output.push(safeLogs(result.stdout, o.lines));
        }
      }
    }
  } catch (error) {
    exitCode = 1;
    output.push("[FAIL] " + (error instanceof OpsError ? error.message : "Operation failed (details suppressed to protect credentials)."));
  }
  let text = output.join("\n");
  const cleanReport = exitCode === 0 && !/\[(?:WARN|FAIL)\]/.test(text);
  // Defense in depth, including numerals in status/log summaries and escaped dry-run paths.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), secret.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!)]))
      text = text.split(form).join("[redacted]");
  return { exitCode, output: quietIfClean && cleanReport ? "[[NO_NOTIFY]]" : text,
    // Keep severity out-of-band: redaction can legitimately remove a literal WARN token.
    ...(output.some(line => line.includes("[WARN]")) ? { hasWarnings: true } : {}) };
}
