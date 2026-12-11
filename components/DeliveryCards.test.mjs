import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import * as filePaths from "../lib/file-paths.ts";

const source = await readFile(new URL("./DeliveryCards.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

const file = { path: "C:/project/my report.pdf", description: "Final report" };

function mount({ apiFetch, onOpenFile, status = "completed", files = [file] } = {}) {
  let current;
  let id;
  const section = {};
  const cards = new Map(files.map(({ path }) => [path, { pending: { current: null } }]));
  const modules = {
    react: {
      useEffect(effect) { current.cleanup = effect(); },
      useId: () => `card-id-${id++}`,
      useRef: () => current.pending,
      useState(initial) {
        const component = current;
        return [component.value ?? initial, (value) => {
          component.value = typeof value === "function" ? value(component.value ?? initial) : value;
        }];
      },
    },
    "react/jsx-runtime": jsxRuntime,
    "@/hooks/useI18n": { useI18n: () => ({ t: (key, params) => params ? `${key}:${params.name ?? params.count}` : key }) },
    "@/lib/api-fetch": { apiFetch },
    "@/lib/file-paths": filePaths,
    "./FileIcons": { getFileIcon: () => null },
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (id) => modules[id], URLSearchParams, AbortController });
  const render = () => {
    current = section;
    id = 0;
    return exports.DeliveryCards({ delivery: { files, status }, sessionId: "source-session", onOpenFile }).props.children;
  };
  const renderButton = (index = 0) => {
    const card = render()[1].props.children[index];
    current = cards.get(card.props.file.path);
    return card.type(card.props).props.children.props;
  };
  return { file, heading: render()[0], render, renderButton, unmount: () => cards.get(files[0].path).cleanup() };
}

const secondary = (button) => button.children[1].props.children[1].props.children;
const message = (button) => secondary(button)[0].props.children;

test("completed deliveries are unheaded and show descriptions, extension or file fallback", () => {
  const { render, renderButton } = mount({ files: [file, { path: "C:/project/notes.Md", description: "  " }, { path: "C:/project/LICENSE" }] });
  const [heading, list, fold] = render();
  assert.equal(heading, null);
  assert.equal(fold, false);
  assert.equal(list.props.children.length, 3);
  assert.equal(message(renderButton(0)), "Final report");
  assert.equal(message(renderButton(1)), "MD");
  assert.equal(message(renderButton(2)), "chat.deliveryFile");
  assert.equal(secondary(renderButton())[1].props.children, "chat.previewInSidebar");
  assert.equal(renderButton()["data-previewable"], true);
  assert.equal(mount().render()[1].props["data-single"], true);
});

test("remembers delivery order and folds after the first four cards", () => {
  const files = Array.from({ length: 6 }, (_, index) => ({ path: `/project/file-${index}.txt` }));
  const { render } = mount({ files });
  const [, list, fold] = render();
  assert.deepEqual(Array.from(list.props.children, (card) => card.props.file), files.slice(0, 4));
  assert.equal(fold.props["aria-expanded"], false);
  assert.equal(fold.props["aria-controls"], list.props.id);
  assert.equal(fold.props.children[0], "chat.allTailFiles:6");
  fold.props.onClick();
  const [, expandedList, expandedFold] = render();
  assert.deepEqual(Array.from(expandedList.props.children, (card) => card.props.file), files);
  assert.equal(expandedFold.props.children[0], "chat.collapseTailFiles:6");
  assert.equal(expandedFold.props["aria-expanded"], true);
  expandedFold.props.onClick();
  assert.equal(render()[1].props.children.length, 4);
});

test("handles a deleted file without losing the card, and retries via the same session authorization", async () => {
  let status = 404;
  const opened = [];
  const { file, heading, renderButton } = mount({
    status: "failed",
    async apiFetch(url) {
      assert.equal(url, "/files/C%3A/project/my%20report.pdf?type=meta&sessionId=source-session");
      return new Response(null, { status });
    },
    onOpenFile: (...args) => opened.push(args),
  });
  assert.equal(heading.props.children, "chat.deliveryBeforeFailure");
  assert.equal(message(renderButton()), "Final report");
  assert.equal(renderButton()["aria-label"], "chat.openDelivery:my report.pdf");
  await renderButton().onClick();
  assert.deepEqual(opened, []);
  assert.equal(message(renderButton()), "chat.deliveryUnavailable");
  assert.equal(renderButton()["data-previewable"], undefined);
  status = 200;
  await renderButton().onClick();
  assert.deepEqual(opened, [[file.path, "source-session"]]);
  assert.equal(message(renderButton()), "Final report");
});

test("leaving the card aborts its check and prevents opening a preview in another conversation", async () => {
  const request = Promise.withResolvers();
  let signal;
  const { heading, renderButton, unmount } = mount({
    status: "stopped",
    apiFetch(_url, options) { signal = options.signal; return request.promise; },
    onOpenFile() { assert.fail("opened an abandoned preview"); },
  });
  assert.equal(heading.props.children, "chat.deliveryBeforeStop");
  const opening = renderButton().onClick();
  assert.equal(renderButton().disabled, true);
  assert.equal(message(renderButton()), "chat.deliveryOpening");
  unmount();
  assert.equal(signal.aborted, true);
  request.resolve(new Response(null));
  await opening;
});
