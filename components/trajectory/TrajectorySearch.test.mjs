import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";

const jiti = createJiti(import.meta.url);
const layout = await jiti.import("./layout.ts");
const labels = await jiti.import("./labels.ts");
const lazyLoad = await jiti.import("../../lib/chat-lazy-load.ts");
const source = await readFile(new URL("./TrajectoryView.tsx", import.meta.url), "utf8");
const viewModule = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;
const TrajectoryDetails = () => null;
const TrajectoryTimeline = () => null;
const nodes = (tree) => Array.isArray(tree) ? tree.flatMap(nodes)
  : tree?.props ? [tree, ...nodes(tree.props.children)] : [];
const turns = Array.from({ length: 240 }, (_, i) => ({ id: `turn-${i}`, rows: [
  { id: `assistant-${i}`, kind: "assistant", label: "Reply", children: [
    { id: `tool-${i}`, kind: "tool", label: "read", output: [30, 120, 210].includes(i) ? "needle" : "result" },
    { id: `other-${i}`, kind: "tool", label: "write" },
  ] },
] }));

function mount() {
  const hooks = [];
  let cursor = 0;
  const react = {
    useLayoutEffect() {},
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial;
      return [hooks[i], (next) => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
    },
    useMemo(factory, deps) {
      const i = cursor++;
      if (!hooks[i] || deps.some((dep, index) => !Object.is(dep, hooks[i].deps[index]))) {
        hooks[i] = { deps, value: factory() };
      }
      return hooks[i].value;
    },
  };
  const exports = {};
  runInNewContext(viewModule, { exports, require: (id) => ({
    react, "react/jsx-runtime": jsxRuntime, "./layout": layout, "./labels": labels,
    "./TrajectoryView.module.css": { default: {} },
    "@/hooks/useI18n": { useI18n: () => ({ locale: "en" }) },
    "@/lib/chat-lazy-load": lazyLoad,
    "./TrajectoryDetails": { TrajectoryDetails }, "./TrajectoryTimeline": { TrajectoryTimeline },
  })[id] });
  function render() {
    cursor = 0;
    return nodes(exports.TrajectoryView({ turns }));
  }
  return {
    search(value) { render().find(({ props }) => props.type === "search").props.onChange({ currentTarget: { value } }); },
    timeline() { return render().find(({ type }) => type === TrajectoryTimeline).props; },
    row(id) { return render().find(({ props }) => props["data-record-id"] === id)?.props; },
    rows() { return render().flatMap(({ props }) => props["data-record-id"] ?? []); },
    clickButton(label) {
      render().find(({ type, props }) => type === "button" && (props["aria-label"] === label || props.children === label)).props.onClick();
    },
  };
}

const hitRows = ["assistant-30", "tool-30", "assistant-120", "tool-120", "assistant-210", "tool-210"];
const rangeRows = ({ overview, range }) => Array.from(overview.spans)
  .filter((span) => layout.overlaps(span, range)).map(({ entry }) => entry.row.id);

test("branch-wide search finds older ledger rows without extending the timeline or changing its browse window", () => {
  const view = mount();
  view.timeline().onLoadOlder();
  const original = view.timeline().overview;
  assert.equal(original.spans[0].entry.turn, 141);
  assert.ok(view.rows().length < original.spans.length);

  view.search("needle");
  assert.deepEqual(view.rows(), hitRows);
  assert.equal(view.timeline().overview, original);
  assert.equal(view.timeline().overview.byId.has("tool-30"), false);

  view.search("reply");
  assert.equal(view.timeline().search.size, turns.length);
  assert.ok(view.rows().length < 30);
  assert.equal(view.timeline().overview, original);

  view.search("");
  assert.equal(view.timeline().overview, original);
  assert.equal(view.row("tool-30"), undefined);
});

test("clicking an older result opens its bounded timeline; clearing search preserves the located record", () => {
  const view = mount();
  view.search("needle");
  view.row("tool-30").onClick();
  const located = view.timeline();
  assert.ok(located.overview.byId.has("tool-30"));
  assert.ok(located.overview.byId.has("tool-29"));
  assert.ok(located.overview.byId.has("tool-31"));
  assert.equal(located.overview.spans.length, lazyLoad.VISIBLE_PAGE_SIZE * 3);
  assert.equal(located.overview.byId.has("tool-239"), false);
  assert.equal(located.selected, "tool-30");

  view.search("");
  assert.equal(view.timeline().overview, located.overview);
  assert.equal(view.timeline().selected, "tool-30");
});

test("clearing search opens only the parents needed to keep the selected detail visible", () => {
  const view = mount();
  const { collapse, calls } = labels.trajectoryLabels.en;
  view.clickButton(`${collapse} ${calls}`);
  view.search("needle");
  view.row("tool-210").onClick();
  assert.equal(view.timeline().selected, "tool-210");

  view.search("");
  assert.equal(view.timeline().selected, "tool-210");
  assert.ok(view.row("assistant-190"));
  assert.equal(view.row("tool-190"), undefined);
});

test("keyboard location lets an older range intersect search and survive clearing search and loading earlier", () => {
  const view = mount();
  view.search("needle");
  const target = {};
  let prevented = false;
  view.row("tool-30").onKeyDown({ key: "Enter", target, currentTarget: target, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const located = view.timeline();
  const range = { start: located.overview.byId.get("tool-30").start, end: located.overview.byId.get("other-30").end };
  located.onSelect(range);

  assert.deepEqual(view.rows(), ["assistant-30", "tool-30"]);
  view.search("nothing matches");
  assert.deepEqual(view.rows(), []);
  view.clickButton(labels.trajectoryLabels.en.clear);
  assert.deepEqual(view.rows(), ["assistant-30", "tool-30", "other-30"]);
  assert.deepEqual(rangeRows(view.timeline()), ["tool-30", "other-30"]);

  view.timeline().onLoadOlder();
  assert.equal(view.timeline().overview.spans[0].entry.turn, 1);
  assert.equal(view.timeline().overview.byId.has("tool-239"), false);
  assert.deepEqual(rangeRows(view.timeline()), ["tool-30", "other-30"]);
  assert.deepEqual(view.rows(), ["assistant-30", "tool-30", "other-30"]);

  view.clickButton(labels.trajectoryLabels.en.backToRecent);
  assert.equal(view.timeline().range, null);
  assert.equal(view.timeline().overview.byId.has("tool-239"), true);
});
