import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";

const jiti = createJiti(import.meta.url);
const layout = await jiti.import("./layout.ts");
const labels = await jiti.import("./labels.ts");
const lazyLoad = await jiti.import("../../lib/chat-lazy-load.ts");
const nodes = (tree) => Array.isArray(tree) ? tree.flatMap(nodes)
  : tree?.props ? [tree, ...nodes(tree.props.children)] : [];

async function mount(name, modules) {
  const source = await readFile(new URL(`./${name}.tsx`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const hooks = [];
  let cursor = 0;
  const react = {
    Fragment: jsxRuntime.Fragment,
    useLayoutEffect() {},
    useId: () => "test",
    useRef: (initial) => hooks[cursor++] ??= { current: initial },
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial;
      return [hooks[i], (next) => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
    },
    useMemo(factory, deps) {
      const i = cursor++;
      const previous = hooks[i];
      if (!previous || deps.some((dep, index) => !Object.is(dep, previous.deps[index]))) {
        hooks[i] = { deps, value: factory() };
      }
      return hooks[i].value;
    },
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (id) => ({
    react, "react/jsx-runtime": jsxRuntime, "./layout": layout, "./labels": labels,
    "./TrajectoryView.module.css": { default: {} }, ...modules,
  })[id] });
  return (props) => {
    cursor = 0;
    return exports[name](props);
  };
}

const tool = { id: "call", kind: "tool", label: "read", schemaSource: { assistantIndex: 0, toolName: "read" } };
const schema = { name: "read", description: "Read a file", parameters: { type: "object" } };

test("trajectory resolves schemas only for open details and reuses lookup across row rebuilds", async () => {
  const TrajectoryDetails = () => null;
  const render = await mount("TrajectoryView", {
    "@/hooks/useI18n": { useI18n: () => ({ locale: "en" }) },
    "@/lib/chat-lazy-load": lazyLoad,
    "./TrajectoryDetails": { TrajectoryDetails },
    "./TrajectoryTimeline": { TrajectoryTimeline: () => null },
  });
  const sources = [];
  const findToolSchema = ({ assistantIndex, toolName }) => {
    sources.push([assistantIndex, toolName]);
    return schema;
  };
  const user = { id: "user", kind: "user", label: "Question" };
  const view = (row) => nodes(render({ turns: [{ id: "turn", rows: [user, row] }], findToolSchema }));
  const toggle = (tree, id) => tree.find(({ props }) => props["data-record-id"] === id).props.onClick();
  const detail = (tree) => tree.find(({ type }) => type === TrajectoryDetails);

  toggle(view(tool), user.id);
  assert.equal(detail(view(tool)).props.toolSchema, undefined);
  assert.equal(sources.length, 0);
  toggle(view(tool), tool.id);
  assert.equal(detail(view(tool)).props.toolSchema, schema);
  const updated = { ...tool, schemaSource: { ...tool.schemaSource }, output: "stream update" };
  assert.equal(detail(view(updated)).props.toolSchema, schema);
  assert.deepEqual(sources, [[0, "read"]]);
  toggle(view(updated), tool.id);
  assert.equal(detail(view(updated)), undefined);
  assert.equal(sources.length, 1);
});

test("Schema tab is conditional and serializes parameters only when selected", async () => {
  const render = await mount("TrajectoryDetails", { "@/lib/api-fetch": {} });
  const props = { entry: { row: tool, turn: 1, step: "2.1" }, labels: labels.trajectoryLabels.en, locale: "en" };
  const tab = (tree, label) => nodes(tree).find(({ props }) => props.role === "tab" && props.children === label);
  assert.equal(tab(render(props), "Schema"), undefined);

  let serializations = 0;
  const toolSchema = { ...schema, parameters: { toJSON() { serializations++; return schema.parameters; } } };
  const summary = render({ ...props, toolSchema });
  assert.ok(tab(summary, "Schema"));
  assert.doesNotMatch(renderToStaticMarkup(summary), /Read a file|Parameters/);
  assert.equal(serializations, 0);

  tab(summary, "Schema").props.onClick();
  const html = renderToStaticMarkup(render({ ...props, toolSchema }));
  assert.match(html, /<h4>read<\/h4><p>Read a file<\/p>/);
  assert.match(html, /<h4>Parameters<\/h4>/);
  assert.match(html, /&quot;type&quot;: &quot;object&quot;/);
  assert.equal(serializations, 1);
});
