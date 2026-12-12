import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { capabilitiesFor } from "../src/backend/types.js";
import { CronScheduler, jobDigest, legacyJobDigest } from "../src/bridge/cron/scheduler.js";
import { proposalDigest } from "../src/bridge/review/review.js";
import { skillProposalDigest } from "../src/bridge/skills/proposals.js";
import { StateStore, sessionBackend } from "../src/bridge/state-store.js";
import { temp } from "./helpers.js";

test("v1 untagged sessions still belong to agy without rewriting the original file", t => {
  const file = join(temp(t), "state.json");
  const chat = { activeSessionId: "legacy", activeSessionCwd: "/work", defaultCwd: "/work", updatedAt: "2025-01-01T00:00:00Z" };
  const original = JSON.stringify({ version: 1, chats: { "1": chat } });
  writeFileSync(file, original);
  const store = new StateStore(file);
  assert.equal(store.activeProvider(), "subscription");
  assert.deepEqual(store.get("1"), chat);
  assert.equal(sessionBackend(store.get("1")!), "agy");
  assert.equal(readFileSync(file, "utf8"), original);
});

// Captured at 7336779. These pin the existing interpretation, not a recommendation
// that future execution targets should share approval across providers/backends.
const full = "bae4d8e96da5ca55c2b95aabb6ad1135c111bda0f4a6aa6c74be69916fabec22";
const plan = "b5d78a1389fd69d3dae155567c3b93ff96c9d66c3a4ead411d878ac8fb284232";
const scoped = {
  agy: ["e64a21b9cade8360df01c6d90823290e4fdf43cd0944c911ab7490007d738168", "e64a21b9cade8360df01c6d90823290e4fdf43cd0944c911ab7490007d738168"],
  pi: ["6c1c7a59489d95b58ea469e3c9f5176affdc1e88bc46a886611698d1ce687354", "6c1c7a59489d95b58ea469e3c9f5176affdc1e88bc46a886611698d1ce687354"],
  codex: ["509148e95abdb6b99cefea03776ff67844aca190764143baae1e47ee114d2479", "ec0c0f4d52585042dc4f9e1ab2696a28d9843026c408bd48cff956f0fcb6d0ab"],
  claude: ["512238129fc320b76c99022ef6e489b01dc1415c7854fabb1892ae5564f1e92b", "3a582dbb4154d248996474c3a9304edb38208f2d8cb6c7ae352957c20a1474f3"],
} as const;
for (const [kind, implicit, explicit] of [
  ["agy", full, full], ["pi", full, full],
  ["codex", plan, "6e318f93dc918ce39d29202d5ad642c7470f46f771cda79f485d1a262f93cc0d"],
  ["claude", plan, "68d7783f270edb23c85323d4bec3677e55604e11d3d297e505db955f10bcfc46"],
] as const) test(`legacy cron approval bytes: ${kind}, implicit and explicit full`, t => {
  const root = temp(t), cwd = join(root, "work");
  mkdirSync(cwd);
  const scheduler = new CronScheduler({ defaultCwd: cwd, allowedCwdRoots: [root], stateFile: join(root, "state/state.json"),
    cronEnabled: false, cronMaxConcurrency: 1, allowedIds: new Set([1]) }, {
    backendCapabilities: () => capabilitiesFor(kind), runIsolatedTask: async () => assert.fail("unexpected execution"),
  }, async () => assert.fail("unexpected delivery"));
  for (const [mode, expected] of [[undefined, implicit], ["full", explicit]] as const) {
    const jobs = [{ id: "daily", everyMinutes: 60, prompt: "摘要", mode }];
    writeFileSync(join(cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
    const result = scheduler.getJob("daily");
    assert.equal(result.kind, "ok");
    assert.equal(result.job.cwd, cwd);
    // The absolute path is consent material; substitute only the test's random directory.
    const job = { ...result.job, cwd: "/workspace" };
    assert.equal(legacyJobDigest(job), expected);
    assert.equal(jobDigest(job), scoped[kind][mode === undefined ? 0 : 1]);
  }
});

test("legacy skill and memory proposal consent bytes (nested data, Unicode and ordered anchors)", () => {
  const shared = { proposalId: "a".repeat(64), status: "pending", rationale: "兼容性",
    createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-01-08T00:00:00.000Z" } as const;
  assert.equal(skillProposalDigest({ ...shared, name: "demo", action: "create", baseSkillHash: "missing",
    content: "---\nname: demo\ndescription: Test\n---\n",
    files: [{ path: "scripts/demo.sh", action: "create", baseHash: "missing", content: "echo ok\n", executable: true }],
  }), "5d76342139fb387d1c6b05f88511ff8c04a4cd72b9ad93e42b4c59053b5d8cd2");
  assert.equal(proposalDigest({ ...shared, operation: { op: "add", text: "Hello 世界" },
    inputAnchors: ["row-2", "row-1"], sourceAnchors: ["row-1"], contextSummary: "preferences", uncertainty: "low",
    baseMemoryHash: "missing" }), "ffbcb1abb9571c65fb2eb3887cdbd75ccd825c605a6303644f1509bc47005e9e");
});
