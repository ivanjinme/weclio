import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { redactHistory } from "../src/bridge/memory/history.js";
import { canonicalReview } from "../src/core/canonical-hash.js";
import { scanSkillScriptWarnings } from "../src/bridge/skills/supporting-files.js";
import { scanSkillRegressionWarnings, SkillProposalService, skillProposalDigest } from "../src/bridge/skills/proposals.js";
import { formatSkillProposalDetails, formatSkillProposalSummary } from "../src/bridge/skills/proposal-format.js";
import { fixture, body, ok as skillOk, sha, epoch } from "./skill-lifecycle-helpers.js";

for (const [marked, value] of [
  ["api_key=sk_live_abcdefgh99", "sk_live_abcdefgh99"],
  ['password="SuperSecret99!"', "SuperSecret99!"],
  ["Bearer BearerSecret99", "BearerSecret99"],
  ["https://example.org/?token=QuerySecret99&x=1", "QuerySecret99"],
  ["--api-key 'CliSecret99.*'", "CliSecret99.*"],
  ["ghp_abcdefghijklmnop", "ghp_abcdefghijklmnop"],
  ["https://user:UrlSecret99@example.org/page", "UrlSecret99"],
] as const) test("history learns hidden values and redacts bare repeats: " + marked.split(/[=: ]/)[0], () => {
  const result = redactHistory(`${marked}\nRepeated: ${value}\nhttps://example.org/page normal prose`);
  assert.ok(!result.includes(value));
  assert.ok(result.includes("Repeated: [credential hidden]"));
  assert.ok(result.endsWith("https://example.org/page normal prose"));
  assert.equal(redactHistory(result), result);
});
test("history preserves placeholders, short/common prose, ordering and regex literals", () => {
  for (const value of ["true", "false", "null", "password", "localhost", "tiny", "undefined"]) {
    assert.equal(redactHistory(`password=${value}\nBare ${value}`), `[sensitive field hidden]`.replace(/^/, "password=") + `\nBare ${value}`);
  }
  const placeholders = "api_key=[sensitive field hidden]\n--secret [sensitive argument hidden]\n[credential hidden]";
  assert.equal(redactHistory(placeholders), placeholders);
  assert.equal(redactHistory("password='LongSecret99' token='LongSecret99.extra'\nLongSecret99.extra LongSecret99"),
    "password=[sensitive field hidden] token=[sensitive field hidden]\n[credential hidden] [credential hidden]");
  assert.equal(redactHistory("See https://example.org/docs?q=normal and localhost."), "See https://example.org/docs?q=normal and localhost.");
});

test("skill regression compares bodies with strict thresholds and Unicode counts", () => {
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "a".repeat(120)), body("demo", "a".repeat(89))), ["content_shrink"]);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "a".repeat(120)), body("demo", "a".repeat(90))), []);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "a".repeat(100) + "中".repeat(20)), body("demo", "a".repeat(120) + "中".repeat(14))), ["non_ascii_shrink"]);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "中".repeat(120)), body("demo", "中".repeat(80))), ["content_shrink", "non_ascii_shrink"]);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "中".repeat(119)), body("demo", "small")), []);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "中".repeat(120)), body("demo", "中".repeat(100))), []);
});
test("skill regression warnings survive reload, show bilingually, and remain non-blocking", t => {
  const f = fixture(t); f.put("SKILL.md", body("demo", "操作说明".repeat(40)));
  const p = skillOk(f.service.propose({ name: "demo", action: "update", rationale: "Reviewed simplification", content: body() })).proposal!;
  assert.deepEqual(p.regressionWarnings, ["content_shrink", "non_ascii_shrink"]);
  const service = new SkillProposalService(f.options, { now: () => epoch });
  assert.equal(skillOk(service.show(p.proposalId)).proposal!.digest, p.digest);
  for (const locale of ["zh", "en"] as const) for (const text of [formatSkillProposalSummary(p, 0, locale), formatSkillProposalDetails(p, locale)]) {
    assert.match(text, /25%/); assert.match(text, /非阻断|non-blocking/); assert.match(text, /ASCII/);
  }
  skillOk(service.approve(p.proposalId, p.digest));
});
test("script warnings flag sensitive paths and common core writes, not ordinary reads", () => {
  for (const path of [".env", "~/.ssh/config", "~/.aws/credentials", "~/.gnupg", "id_rsa", "id_ed25519", "/etc/shadow", "~/.wanda/.env"]) {
    assert.ok(scanSkillScriptWarnings(`cat ${path}`).includes("sensitive_path"), path);
  }
  for (const script of ['echo x > BOT.md', 'echo x >> MEMORY.md', "sed -i 's/a/b/' AGENTS.md", 'cp template CLAUDE.md', 'fs.writeFileSync("schedules.json", data)', 'open(".env", "w")', 'Path("BOT.md").write_text(text)']) {
    assert.ok(scanSkillScriptWarnings(script).includes("core_config_write"), script);
  }
  assert.deepEqual(scanSkillScriptWarnings("cat README.md\ncat BOT.md\necho ordinary"), []);
});
test("legacy skill proposals keep pre-extension IDs/digests and approve with old script warnings", t => {
  const f = fixture(t);
  const p = skillOk(f.service.propose({ name: "demo", action: "create", rationale: "Legacy", content: body(), files: [
    { path: "scripts/check.sh", action: "create", content: "cat ~/.ssh/config\necho note > BOT.md\n" },
  ] })).proposal!;
  const path = resolve(f.state, "skill-proposals.json"), store = JSON.parse(readFileSync(path, "utf8"));
  const legacy = store.proposals[0]; legacy.files[0].warnings = ["network_access"];
  const { name, action, baseSkillHash, content, rationale, files } = legacy;
  legacy.proposalId = sha(canonicalReview({ name, action, baseSkillHash, content, rationale, files }));
  const { status: _status, digest: _digest, ...material } = legacy;
  legacy.digest = sha(canonicalReview(material));
  assert.equal(skillProposalDigest(legacy), legacy.digest);
  writeFileSync(path, JSON.stringify(store));
  const service = new SkillProposalService(f.options, { now: () => epoch });
  const loaded = skillOk(service.show(legacy.proposalId)).proposal!;
  assert.equal(loaded.digest, legacy.digest); assert.notEqual(p.digest, loaded.digest);
  assert.match(formatSkillProposalDetails(loaded, "en"), /Sensitive credential path/);
  skillOk(service.approve(loaded.proposalId, loaded.digest));
});
