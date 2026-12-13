import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { redactHistory } from "../src/bridge/memory/history.js";
import { canonicalReview } from "../src/core/canonical-hash.js";
import { scanSkillScriptWarnings } from "../src/bridge/skills/skills.js";
import { scanSkillRegressionWarnings, SkillProposalService } from "../src/bridge/skills/store.js";
import { details } from "../src/bridge/skills/format.js";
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
  const service = new SkillProposalService(f.options, { now: () => epoch });
  assert.deepEqual(skillOk(service.show(p.proposalId)).proposal, p);
  for (const locale of ["zh", "en"] as const) {
    assert.match(details(p, locale), /content_shrink, non_ascii_shrink/);
  }
  skillOk(service.approve(p.proposalId));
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
