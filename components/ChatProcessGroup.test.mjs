import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { interpolateMessage } from "../lib/i18n/format.ts";
import { enLocale } from "../lib/i18n/messages/en.ts";
import { zhCNLocale } from "../lib/i18n/messages/zh-CN.ts";

const source = await readFile(new URL("./ChatProcessGroup.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("./ChatProcessGroup.css", import.meta.url), "utf8");
const shimmerCss = await readFile(new URL("./ChatTextShimmer.css", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

function mount(t, props = {}, locale = enLocale, bodyNode = null) {
  const slots = [];
  let cursor = 0;
  let effects = [];
  function useEffect(effect, deps) {
    const slot = slots[cursor++] ??= {};
    if (slot.deps && deps.every((value, i) => Object.is(value, slot.deps[i]))) return;
    effects.push(() => {
      slot.cleanup?.();
      slot.deps = deps;
      slot.cleanup = effect();
    });
  }
  const modules = {
    react: {
      useId: () => "automatic-id",
      useMemo: (compute) => compute(),
      useRef: (current) => slots[cursor++] ??= { current },
      useState(initial) {
        const slot = slots[cursor++] ??= { value: initial };
        return [slot.value, (value) => { slot.value = value; }];
      },
      useLayoutEffect: useEffect,
    },
    "react/jsx-runtime": jsxRuntime,
    "@/hooks/useI18n": { useI18n: () => ({ t: (key, params) => interpolateMessage(locale.messages[key], params) }) },
    "./ChatProcessGroup.css": {},
    "./ChatWorkIcon": { ChatWorkIcon: () => null },
    "./ChatTextShimmer": { ChatTextShimmer: ({ text }) => jsxRuntime.jsx("span", { children: text }) },
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (id) => modules[id], Date, setTimeout, clearTimeout });
  t.after(() => slots.forEach((slot) => slot.cleanup?.()));
  return {
    render(changes = {}) {
      props = { ...props, ...changes };
      cursor = 0;
      effects = [];
      const group = exports.ChatProcessGroup({ steps: [], ...props });
      const [header, body] = group.props.children;
      body.props.ref.current = bodyNode;
      effects.forEach((effect) => effect());
      return { group, header: unwrap(header), body };
    },
  };
}

function unwrap(node) {
  return typeof node?.type === "function" ? unwrap(node.type(node.props)) : node;
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string") return node;
  return unwrap(node)?.props ? text(unwrap(node).props.children) : "";
}

const step = (id, category, props) => ({ id, category, ...props });
const toggle = (header) => header.props.onClick({ currentTarget: { focus() {} } });

test("closed headings rank counts, break ties by first appearance, and omit counts", (t) => {
  const { render } = mount(t, { steps: [
    step("1", "commands"), step("2", "read"), step("3", "write"), step("4", "read"), step("5", "search"),
  ] });
  assert.equal(text(render().header), "Read files, ran commands, wrote files, etc.");
  assert.equal(render().header.props["data-process-activity"], "read");
  assert.equal(text(render({ steps: [step("1", "commands"), step("2", "analysis"), step("3", "read")] }).header), "Ran commands and read files");
  assert.equal(text(render({ steps: [] }).header), "Analysis completed");
});

test("Chinese headings share the completed prefix and use localized next-step copy", (t) => {
  const { render } = mount(t, {
    steps: [step("1", "read"), step("2", "search")],
    live: { category: "analysis" },
  }, zhCNLocale);
  assert.equal(text(render().header), "已读取文件并搜索代码，正在思考下一步");
  assert.equal(text(render({ live: undefined }).header), "已读取文件并搜索代码");
});

test("expanded rows contain only the projected classification, detail and status", (t) => {
  const { render } = mount(t, {
    id: "turn-process-0",
    steps: [
      step("1", "read", { detail: "src/main.ts", status: "failed", args: "RAW_ARGS" }),
      step("2", "analysis", { reasoning: "RAW_REASONING" }),
      step("3", "commands", { status: "stopped", result: "RAW_RESULT" }),
      step("4", "write", { detail: "notes.md", status: "running" }),
    ],
  });
  const collapsed = render();
  assert.equal(collapsed.group.props.id, "turn-process-0");
  assert.equal(collapsed.header.props["aria-expanded"], false);
  assert.equal(collapsed.header.props["aria-controls"], collapsed.body.props.id);
  assert.equal(collapsed.body.props.hidden, true);
  assert.equal(text(collapsed.body), "");
  toggle(collapsed.header);
  const expanded = render();
  assert.equal(expanded.header.props["aria-expanded"], true);
  assert.equal(expanded.body.props.hidden, false);
  const rows = expanded.body.props.children.props.children;
  assert.deepEqual(rows.map((row) => row.type), ["li", "li", "li", "li"]);
  assert.deepEqual(rows.map((row) => row.props["data-process-status"]), ["failed", undefined, "stopped", "running"]);
  assert.deepEqual(rows.map(text), ["Read files · src/main.tsFailed", "Analysis completed", "Ran commandsStopped", "Writing files · notes.mdRunning"]);
  assert.doesNotMatch(text(expanded.body), /RAW_/);
});

test("a controlled body survives the live-to-settled move and reports its new state", (t) => {
  const { render } = mount(t, { steps: [step("1", "read")] });
  const changes = [];
  const live = render({ live: { category: "read" }, expanded: false, onExpandedChange: (next) => changes.push(next) });
  toggle(live.header);
  assert.deepEqual(changes, [true]);
  assert.equal(render().body.props.hidden, true, "the owner decides when a controlled group opens");
  const settled = render({ live: undefined, expanded: true });
  assert.equal(settled.body.props.hidden, false);
  assert.equal(settled.header.props["aria-expanded"], true);
});

test("live titles keep the latest pending value, hold for 150ms, and settle without waiting or closing", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { render } = mount(t, { live: { category: "analysis" } });
  const analysis = render();
  assert.equal(text(analysis.header), "Analyzing the request");
  assert.equal(analysis.group.props["data-live"], true);
  toggle(analysis.header);
  t.mock.timers.tick(60);
  assert.equal(text(render({ live: { category: "read", detail: "first.ts" } }).header), "Analyzing the request");
  t.mock.timers.tick(60);
  assert.equal(text(render({ live: { category: "search", detail: "latest.ts" } }).header), "Analyzing the request");
  t.mock.timers.tick(29);
  assert.equal(text(render().header), "Analyzing the request");
  t.mock.timers.tick(1);
  assert.equal(text(render().header), "Searching code · latest.ts");
  assert.equal(render().header.props["data-process-activity"], "search");
  assert.equal(text(render({ live: { category: "write" } }).header), "Searching code · latest.ts");
  const closed = render({ live: undefined, steps: [step("1", "read")] });
  assert.equal(text(closed.header), "Read files");
  assert.equal(closed.group.props["data-live"], undefined);
  assert.equal(closed.header.props["aria-expanded"], true);
  t.mock.timers.tick(150);
  assert.equal(text(render().header), "Read files");
});

test("an expanded live body only follows growth while the reader is at its bottom", (t) => {
  const edges = {};
  let scrollTop = 0;
  const node = {
    scrollHeight: 250,
    clientHeight: 100,
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { scrollTop = Math.min(value, this.scrollHeight - this.clientHeight); },
    toggleAttribute(name, value) { edges[name] = value; },
  };
  const { render } = mount(t, { live: { category: "read" } }, enLocale, node);
  toggle(render().header);
  const expanded = render();
  assert.equal(node.scrollTop, 150);
  assert.deepEqual(edges, { "data-scroll-up": true, "data-scroll-down": false });
  node.scrollTop = 80;
  expanded.body.props.onScroll({ currentTarget: node });
  node.scrollHeight = 300;
  render({ steps: [step("1", "read")] });
  assert.equal(node.scrollTop, 80);
  assert.deepEqual(edges, { "data-scroll-up": true, "data-scroll-down": true });
  node.scrollTop = 200;
  expanded.body.props.onScroll({ currentTarget: node });
  node.scrollHeight = 350;
  render({ steps: [step("1", "read"), step("2", "read")] });
  assert.equal(node.scrollTop, 250);
  const closed = render({ live: undefined });
  assert.equal(node.scrollTop, 250);
  toggle(closed.header);
  toggle(render().header);
  render();
  assert.equal(node.scrollTop, 0);
});

test("process rows keep the compact disclosure geometry and styles", (t) => {
  const { render } = mount(t, { steps: [step("1", "read")] });
  const { header } = render();
  assert.equal(header.props.className, "chat-process-title");
  assert.equal(header.props["aria-controls"], "automatic-id-body");
  assert.equal(header.props["aria-expanded"], false);
  assert.deepEqual(Array.from(header.props.children[0].props.children, (child) => child.props.className),
    ["chat-process-icon", "chat-process-chevron"]);
  assert.match(css, /\[aria-expanded="true"\]\s*\{ padding-bottom: 8px; \}/);
  assert.match(css, /\.chat-process-body\s*\{[^}]*max-height: min\(400px, 50vh\);/);
  assert.match(css, /\.chat-process-steps\s*\{[^}]*gap: 4px;/);
  assert.match(shimmerCss, /animation-duration: 1\.5s;/);
  assert.match(shimmerCss, /@media \(prefers-reduced-motion: reduce\)/);
});
