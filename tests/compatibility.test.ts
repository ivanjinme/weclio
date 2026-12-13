import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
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
