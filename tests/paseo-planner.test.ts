import test from "node:test";
import assert from "node:assert/strict";
import { resolveProfileLayout } from "../src/profiles.js";
import { parsePaseoArgs } from "../src/commands/paseo.js";
import { validateAndExtractObjects } from "../src/commands/paseo/detect.js";
import { planPaseo } from "../src/commands/paseo/planner.js";

test("Paseo diff is repeatable and cannot mutate either input document or detection results", () => {
  const config = { agents: { providers: { pi: { models: [{ id: "small" }] } } } };
  const brainMap = { providers: {} };
  const input = {
    args: parsePaseoArgs(["sync"]), configPath: "/example/config.json", providersMapPath: "/example/providers.json",
    canonicalPaseoHome: "/example", wandaBinary: "wanda", bpaPluginEnabled: false, brainPluginEnabled: true,
    bots: [{ profile: resolveProfileLayout("/example", "default", "linux", "/example"), backend: "pi" as const,
      historyArchiveEnabled: false, mcpEnabled: false, piModel: "small" }],
    agyProfiles: new Map<string, string>(), documents: { ...validateAndExtractObjects(config, brainMap), brainMap },
  };
  const original = structuredClone(input);
  const first = planPaseo(input);
  assert.equal(first.kind, "changes");
  assert.ok(first.brainMapDirty && first.paseoConfigDirty);
  assert.equal(first.changes[0]?.action, "create");
  assert.deepEqual(planPaseo(input), first);
  assert.deepEqual(input, original);
});
