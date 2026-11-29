import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { anchorRange, buildOverview, flattenTurns, keepMatches, matchSearch, overlaps, resolveRange, windowRows } = await jiti.import("./layout.ts");
const { trajectoryLabels } = await jiti.import("./labels.ts");

const fixture = [{ id: "a", rows: [
  { id: "u", kind: "user", label: "Check both files" },
  { id: "assistant", kind: "assistant", label: "Model", children: [
    { id: "one", kind: "tool", label: "read", output: "Result", durationMs: 340 },
    { id: "two", kind: "tool", label: "read", output: "Permission denied", status: "error", durationMs: 170 },
  ] },
  { id: "retry", kind: "assistant", label: "Model", children: [{ id: "three", kind: "tool", label: "read", output: "Result" }] },
] }];
const ids = (entries) => entries.map(({ row }) => row.id);

test("range and search intersect before retaining the matched record's ancestors", () => {
  const entries = flattenTurns(fixture);
  const overview = buildOverview(entries, false);
  const search = matchSearch(entries, "READ", trajectoryLabels.en);
  const span = overview.byId.get("two");
  const range = new Set(overview.spans.filter((item) => overlaps(item, span)).map(({ entry }) => entry.row.id));
  assert.deepEqual(ids(keepMatches(entries, search, range)), ["assistant", "two"]);
  assert.deepEqual(ids(keepMatches(entries, matchSearch(entries, "Result", trajectoryLabels.en), range)), []);
  assert.equal(entries.find(({ row }) => row.id === "two").step, "2.2");
});

test("duration widths respect the reported ratio and unknown measurements stay absent", () => {
  const overview = buildOverview(flattenTurns(fixture), true);
  const width = (id) => overview.byId.get(id).end - overview.byId.get(id).start;
  assert.equal(width("one"), width("two") * 2);
  assert.equal(overview.byId.get("three").duration, undefined);
  const allUnknown = buildOverview(flattenTurns([{ id: "old", rows: [fixture[0].rows[0]] }]), true);
  assert.equal(allUnknown.hasTiming, false);
  assert.equal(allUnknown.end, 1);
});

test("range stays on the same records when earlier turns are loaded", () => {
  const overview = buildOverview(flattenTurns(fixture), true);
  const anchor = anchorRange(overview.byId.get("two"), overview);
  const older = { id: "older", rows: [{ id: "old", kind: "user", label: "Older", durationMs: 6200 }] };
  const updated = buildOverview(flattenTurns([older, ...fixture]), true);
  const range = resolveRange(anchor, updated);
  assert.deepEqual(updated.spans.filter((span) => overlaps(span, range)).map((span) => span.entry.row.id), ["two"]);
});

test("range keeps both records selected when a tool receives its duration", () => {
  function overview(durationMs) {
    return buildOverview(flattenTurns([{ id: "turn", rows: [
      { id: "running", kind: "tool", durationMs },
      { id: "next", kind: "tool", durationMs: 100 },
      { id: "outside", kind: "tool", durationMs: 200 },
    ] }]), true);
  }
  const before = overview(undefined);
  const anchor = anchorRange({ start: 30, end: before.byId.get("next").end }, before);
  const after = overview(1500);
  const range = resolveRange(anchor, after);
  assert.deepEqual(range, { start: 750, end: 1600 });
  assert.deepEqual(after.spans.filter((span) => overlaps(span, range)).map((span) => span.entry.row.id), ["running", "next"]);
});

test("long ledgers mount only viewport rows and their overscan", () => {
  const window = windowRows(12000, 90120, 630, 60);
  assert.ok(window.start > 2500);
  assert.ok(window.end - window.start < 45);
  assert.equal(windowRows(7, 0, 630, 60).end, 7);
});
