import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AGENT_BACKENDS, capabilitiesFor, type AgentBackendKind } from "../src/backend/types.js";
import { approvalPayload, type CronDefaults } from "../src/bridge/cron/definition.js";
import { CronScheduler, CronStateStore, jobDigest, legacyJobDigest } from "../src/bridge/cron/scheduler.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { temp, until } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

const daily = { id: "daily", cron: "* * * * *", prompt: "Check" };
function fixture(t: TestContext) {
  const root = temp(t), cwd = join(root, "work"), stateFile = join(root, "state/state.json");
  mkdirSync(cwd); mkdirSync(join(root, "state"));
  const put = (...jobs: unknown[]) => writeFileSync(join(cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
  const starts: IsolatedTaskOptions[] = [];
  let now = Date.parse("2026-01-01T00:00:00Z");
  const create = (backend: AgentBackendKind, response: (o: IsolatedTaskOptions) => Partial<IsolatedTaskResult> = () => ({}), defaults: CronDefaults = {}) => {
    const scheduler = new CronScheduler({ defaultCwd: cwd, stateFile, allowedCwdRoots: [root], allowedIds: new Set([1]),
      cronMaxConcurrency: 1, cronEnabled: true, ...defaults }, { backendCapabilities: () => capabilitiesFor(backend),
      runIsolatedTask: async o => { starts.push(o); return { status: "ok", cwd, durationMs: 1, text: "done", ...response(o) }; },
    }, async (_, result) => result.status, { now: () => new Date(now) });
    t.after(() => scheduler.stop());
    const view = (id = "daily") => scheduler.listJobs().jobs.find(j => j.id === id)!;
    const approve = () => { for (const j of scheduler.listJobs().jobs) assert.equal(scheduler.approveJob(j.id, jobDigest(j)).kind, "ok"); };
    const idle = () => until(() => scheduler.listJobs().jobs.every(j => !j.running && !j.queued));
    const manual = async () => { assert.equal(scheduler.triggerJob("daily"), "started"); await idle(); };
    const tick = async () => { now += 60_000; scheduler.tick(); await idle(); };
    return { scheduler, view, approve, manual, tick };
  };
  return { put, starts, create, stateFile, now: () => now };
}

test("/cron show uses the SHA-256 payload; equivalent Pi spellings execute the reviewed target", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" }), starts: IsolatedTaskOptions[] = [];
  const put = (model: string, provider?: string) => writeFileSync(join(h.cwd, "schedules.json"), JSON.stringify({ version: 1,
    jobs: [{ ...daily, backend: "pi", provider, model, effort: "low", mirrorToSession: true }] }));
  put("small", "local");
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
    backendCapabilities: () => capabilitiesFor("claude"), runIsolatedTask: async o => {
      starts.push(o); return { status: "ok", cwd: o.cwd, text: "yes", durationMs: 1 };
    },
  }, async (_, r) => r.status);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron show daily");
  const text = h.calls.filter(c => c.method === "sendMessage").map(c => c.payload.text).join("\n");
  const [, json, digest] = /\n\n(\{\n[\s\S]+?\n\})\n\nSHA-256: ([a-f0-9]{64})/.exec(text)!;
  const job = scheduler.listJobs().jobs[0]!;
  const { enabled, ...payload } = JSON.parse(json!);
  assert.equal(enabled, true); assert.equal(payload.cwd, "[path hidden]"); payload.cwd = job.cwd;
  assert.deepEqual(payload, approvalPayload(job));
  assert.equal(createHash("sha256").update(JSON.stringify(payload)).digest("hex"), digest);
  assert.equal(payload.version, 2); assert.equal(payload.model, "local/small"); assert.equal(payload.mode, "full");
  put("other/small"); assert.equal(scheduler.approveJob("daily", digest!).kind, "digest_mismatch");
  put("local/small"); assert.equal(scheduler.approveJob("daily", digest!).kind, "ok");
  scheduler.tick(); await until(() => !scheduler.listJobs().jobs[0]?.running);
  assert.equal(starts.length, 1);
  for (const field of ["backend", "model", "provider", "effort", "mode", "cwd", "prompt"] as const) assert.equal(starts[0]![field], payload[field]);
  assert.equal(scheduler.listJobs().jobs[0]!.lastExecutionDigest, digest);
});

for (const piModel of ["", "opaque", "invalid/   "]) test(`Pi native default ${JSON.stringify(piModel)} cannot grant or replay automatic consent`, async t => {
  const h = fixture(t); h.put(daily);
  const old = h.create("pi", undefined, { piModel });
  const approvedDigest = jobDigest(old.view()); await old.scheduler.stop();
  const store = new CronStateStore(h.stateFile);
  assert.ok(store.set("daily", { approvedDigest, approvedTarget: "pi:subscription" }));
  const current = h.create("pi", undefined, { piModel });
  assert.equal(current.view().approved, false);
  assert.equal(current.scheduler.approveJob("daily", approvedDigest).kind, "invalid");
  await current.tick(); assert.equal(h.starts.length, 0);
  await current.manual();
  assert.equal(h.starts[0]?.source, "manual");
  assert.equal(current.view().lastTarget, undefined);
  assert.equal(current.view().approved, false);
});

test("Pi scripts without an agent do not require a model provider", t => {
  const h = fixture(t); h.put({ ...daily, backend: "pi", preflight: { command: "offline", noAgent: true } });
  const current = h.create("pi"); current.approve();
  assert.equal(current.view().approved, true);
});

test("unchanged schedules cannot replay a digest after a default backend or Pi provider change", async t => {
  const h = fixture(t); h.put(daily);
  const a = h.create("agy"); a.approve(); const digest = jobDigest(a.view()); await a.scheduler.stop();
  const pi = h.create("pi", undefined, { piModel: "alpha/small" });
  assert.equal(pi.view().approved, false); assert.equal(pi.scheduler.approveJob("daily", digest).kind, "digest_mismatch");
  pi.approve(); assert.equal(pi.view().provider, "alpha"); await pi.tick();
  assert.equal(h.starts.pop()?.provider, "alpha"); await pi.scheduler.stop();
  const other = h.create("pi", undefined, { piModel: "beta/small" });
  assert.equal(other.view().approved, false); await other.tick(); assert.deepEqual(h.starts, []);
});

for (const backend of AGENT_BACKENDS) test(`legacy ${backend}: only provably scoped full consent survives; manual execution never grants consent`, async t => {
  const h = fixture(t); h.put({ ...daily, mode: "full" });
  const first = h.create(backend), legacy = legacyJobDigest(first.view()); await first.scheduler.stop();
  assert.ok(new CronStateStore(h.stateFile).set("daily", { approvedDigest: legacy }));
  const current = h.create(backend), guarded = capabilitiesFor(backend).approval === "guarded";
  assert.equal(current.view().approved, guarded);
  await current.tick(); assert.equal(h.starts.length, guarded ? 1 : 0);
  if (guarded) assert.equal(h.starts[0]?.approvedFull, true);
  h.put({ id: "daily", at: "2020-01-01T00:00:00Z", prompt: "changed", enabled: false, mode: "full" });
  assert.equal(current.view().expired, true); await current.manual();
  assert.equal(h.starts.at(-1)?.source, "manual"); assert.equal(h.starts.at(-1)?.approvedFull, false);
  assert.equal(current.view().approved, false); assert.equal(current.view().approvedDigest, legacy);
});

test("cross-backend full grant and incident attribution belong to the reviewed definition only", async t => {
  const h = fixture(t); h.put({ ...daily, backend: "codex", mode: "full" });
  const a = h.create("agy", () => ({ status: "error", errorKind: "authentication_required" }));
  await a.manual(); assert.equal(h.starts[0]?.approvedFull, false);
  a.approve(); const digest = jobDigest(a.view()); await a.tick(); assert.equal(h.starts[1]?.approvedFull, true);
  assert.equal(a.view().incident?.signature, "agent:authentication_required"); assert.ok(a.scheduler.ackIncident("daily"));
  h.put({ ...daily, backend: "claude", mode: "full" });
  assert.equal(a.scheduler.approveJob("daily", digest).kind, "digest_mismatch"); await a.tick(); assert.equal(h.starts.length, 2);
  await a.manual(); assert.equal(h.starts[2]?.approvedFull, false); assert.equal(a.view().lastTarget, "claude:subscription");
  assert.equal(a.scheduler.ackIncidentDetailed("daily", "agent:authentication_required", digest), "stale");
  assert.equal(a.view().incident?.acked, false); assert.equal(a.view().incident?.count, 1);
});

test("backend/provider quota lanes survive restart; blocked jobs cannot prevent or be cleared by another lane", async t => {
  const h = fixture(t); h.put(daily, { ...daily, id: "api", provider: "gemini_api" }, { ...daily, id: "other", backend: "codex" });
  const a = h.create("agy", () => ({ status: "error", errorKind: "rate_limited" }));
  a.approve(); const digest = jobDigest(a.view()); await a.manual(); await a.scheduler.stop();
  const b = h.create("agy"); await b.tick();
  assert.deepEqual(h.starts.map(o => [o.backend, o.provider]), [["agy", "subscription"], ["agy", "gemini_api"], ["codex", "subscription"]]);
  assert.equal(b.scheduler.getQuotaBackoff("agy:subscription")?.reason, "rate_limited");
  assert.equal(b.scheduler.getQuotaBackoff("agy:gemini_api"), undefined);
  assert.equal(b.scheduler.getQuotaBackoff("codex:subscription"), undefined);
  h.put({ ...daily, provider: "gemini_api" }); assert.equal(b.view().approved, false);
  assert.equal(b.scheduler.approveJob("daily", digest).kind, "digest_mismatch");
  h.put(daily); await b.manual(); assert.equal(b.scheduler.getQuotaBackoff(), undefined);
});

test("legacy singleton backoff migrates to the old subscription only", async t => {
  const h = fixture(t); h.put(daily, { ...daily, id: "pi", backend: "pi", model: "alpha/small" });
  const legacy = { reason: "overloaded", until: new Date(h.now() + 300_000).toISOString(), updatedAt: new Date(h.now()).toISOString(), consecutive: 2 };
  writeFileSync(new CronStateStore(h.stateFile).file, JSON.stringify({ version: 1, jobs: {}, quotaBackoff: legacy }));
  const a = h.create("claude"); a.approve(); await a.tick();
  assert.deepEqual(h.starts.map(o => o.id), ["pi"]); assert.deepEqual(a.scheduler.getQuotaBackoff(), legacy);
  const store = new CronStateStore(h.stateFile);
  assert.deepEqual(store.getQuotaBackoff("claude:subscription"), legacy); assert.equal(store.getQuotaBackoff(), undefined);
});

test("invalid backend/provider combinations and conflicting Pi model prefixes fail before queueing", t => {
  const h = fixture(t), a = h.create("agy");
  for (const target of [{ backend: "other" }, { backend: "claude", provider: "gemini_api" },
    { backend: "pi", provider: "alpha" }, { backend: "pi", provider: "alpha", model: "beta/small" }]) {
    h.put({ ...daily, ...target }); assert.equal(a.scheduler.triggerJob("daily"), "invalid");
  }
  assert.deepEqual(h.starts, []);
});
