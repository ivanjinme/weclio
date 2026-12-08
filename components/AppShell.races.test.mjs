import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const [filePaths, artifactTabs, projectFolders, composer, draftStore, imageLimits] = await Promise.all([
  jiti.import("../lib/file-paths.ts"), jiti.import("../lib/artifact-tabs.ts"), jiti.import("../lib/project-folders.ts"),
  jiti.import("../lib/composer.ts"), jiti.import("../lib/draft-store.ts"), jiti.import("../lib/image-attachments.ts"),
]);
const { PROJECT_FOLDER_CONFIRMED_EVENT } = projectFolders;
const compiled = Object.fromEntries(await Promise.all(["AppShell", "FileExplorer", "ChatInput"].map(async (name) => {
  const source = await readFile(new URL(`./${name}.tsx`, import.meta.url), "utf8");
  return [name, ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText];
})));

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== "object") return [];
  return [tree, ...nodes(tree.props.children)];
}

// 执行组件真实回调与 effect，只替换 React 提交、DOM 与网络边界。
function mount(name, { exportsName = name, props = {}, mocks = {}, apiFetch, XMLHttpRequest, storage = new Map() } = {}) {
  const slots = [];
  const layout = [];
  const passive = [];
  let cursor = 0;
  let dirty = true;
  let tree;
  function cached(value, deps, queue) {
    const index = cursor++;
    const previous = slots[index];
    if (!previous || !deps || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
      const slot = slots[index] = { deps };
      if (queue) queue.push(() => { previous?.cleanup?.(); slot.cleanup = value(); });
      else slot.value = value();
    }
    return slots[index].value;
  }
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (update) => {
        const value = typeof update === "function" ? update(slots[index]) : update;
        if (!Object.is(value, slots[index])) { slots[index] = value; dirty = true; }
      }];
    },
    useReducer(reduce, initial) {
      const [state, setState] = react.useState(initial);
      return [state, (action) => setState((value) => reduce(value, action))];
    },
    useRef: (initial) => slots[cursor++] ??= { current: initial },
    useMemo: (factory, deps) => cached(factory, deps),
    useCallback: (fn, deps) => cached(() => fn, deps),
    useLayoutEffect: (fn, deps) => cached(fn, deps, layout),
    useEffect: (fn, deps) => cached(fn, deps, passive),
    useSyncExternalStore(subscribe, snapshot) {
      cached(() => subscribe(() => { dirty = true; }), [subscribe], passive);
      return snapshot();
    },
    useImperativeHandle() {},
    forwardRef: (render) => render,
  };
  react.default = react;
  const element = (type, props, key) => ({ type, props: props ?? {}, key });
  const modules = {
    react, "react/jsx-runtime": { jsx: element, jsxs: element },
    "@/lib/api-base": { apiUrl: (path) => path }, "@/lib/api-fetch": { apiFetch },
    "@/lib/file-paths": filePaths, "@/lib/agent-credential": { agentAuthHeaders: () => new Headers() },
    "@/hooks/useI18n": { useI18n: () => ({ locale: "en", t: (key) => key }) },
    ...mocks,
  };
  const window = Object.assign(new EventTarget(), {
    innerWidth: 1200,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    requestAnimationFrame() {}, cancelAnimationFrame() {},
  });
  const exports = {};
  const expose = name === "AppShell" ? "\nexports.ConfiguredAppShell = ConfiguredAppShell;" : "";
  runInNewContext(compiled[name] + expose, {
    exports, require: (id) => modules[id] ?? (id.startsWith("./") ? { [id.slice(2)]: id.slice(2) } : {}),
    AbortController, DOMException, FormData, XMLHttpRequest, URLSearchParams, console,
    MutationObserver: class { observe() {} disconnect() {} },
    window,
    document: Object.assign(new EventTarget(), { documentElement: { style: { setProperty() {} } }, head: {} }),
  });
  function flush() {
    for (let count = 0; dirty; count++) {
      assert.ok(count < 20, "component entered a render loop");
      cursor = 0;
      dirty = false;
      tree = exports[exportsName](props);
      for (const effect of layout.splice(0)) effect();
      for (const effect of passive.splice(0)) effect();
    }
  }
  flush();
  return {
    flush, window,
    find: (test) => nodes(tree).find(test),
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
    update(values) { Object.assign(props, values); dirty = true; flush(); },
    async settle() { await new Promise((resolve) => setImmediate(resolve)); flush(); },
  };
}

function shell(apiFetch, storage) {
  const urls = [];
  const router = { replace: (url) => urls.push(url) };
  const app = mount("AppShell", { exportsName: "ConfiguredAppShell", apiFetch, storage, mocks: {
    "@/lib/navigation": { useRouter: () => router, useSearchParams: () => new URLSearchParams() },
    "@/lib/initial-navigation": { getInitialNavigation: () => ({ requestedCwd: null, sessionId: null }) },
    "@/hooks/useKeyboardShortcuts": { useGlobalKeyboardShortcuts() {} },
    "@/hooks/useFileDraft": { createFileDraftCoordinator() {} },
    "@/hooks/useIsMobile": { useIsMobile: () => false },
    "@/hooks/useAudio": { useAudio: () => ({}) },
    "@/hooks/useCodexUsage": { useCodexUsage() {} },
    "@/lib/window-controls-overlay": { bindWindowControlsOverlay() {} },
    "@/lib/artifact-tabs": artifactTabs,
    "@/lib/project-folders": projectFolders,
    "@/lib/draft-store": draftStore,
  } });
  return {
    ...app, urls,
    chat: () => app.find((node) => node.type === "ChatWindow"),
    select(id, cwd) {
      app.find((node) => node.type === "SessionSidebar").props.onSelectSession({ id, cwd });
      app.flush();
    },
  };
}

for (const lateStage of ["preflight", "upload"]) {
  test(`Explorer ignores a ${lateStage} conflict delivered after switching projects`, async () => {
    const deferredCheck = deferred();
    const uploads = [];
    class FakeXHR {
      upload = {};
      open(_method, url) { this.url = url; }
      setRequestHeader() {}
      send() { uploads.push(this); }
    }
    const explorer = mount("FileExplorer", {
      props: { cwd: "/a", changesCollapsed: true }, XMLHttpRequest: FakeXHR,
      apiFetch: async (url) => url.endsWith("type=upload-check")
        ? (lateStage === "preflight" ? deferredCheck.promise : Response.json({}))
        : Response.json({ entries: [], isGitRepository: false }),
    });
    const conflict = { conflicts: ["same.txt"] };
    explorer.find((node) => node.type === "input").props.onChange({ target: { files: [new File(["a"], "same.txt")] } });
    await explorer.settle();
    assert.equal(uploads.length, lateStage === "preflight" ? 0 : 1);
    explorer.update({ cwd: "/b" });
    if (lateStage === "preflight") deferredCheck.resolve(Response.json(conflict));
    else {
      uploads[0].status = 409;
      uploads[0].responseText = JSON.stringify(conflict);
      uploads[0].onload();
    }
    await explorer.settle();
    assert.equal(explorer.find((node) => node.type === "button" && node.props.children === "files.replace"), undefined);
    assert.ok(uploads.every(({ url }) => url.startsWith("/files/a?")));
  });
}

test("Explorer refreshes the current tree when an earlier visit's upload succeeds", async () => {
  const lists = [];
  const uploads = [];
  class FakeXHR {
    upload = {};
    setRequestHeader() {}
    open() {}
    send() { uploads.push(this); }
  }
  const explorer = mount("FileExplorer", {
    props: { cwd: "/a", changesCollapsed: true }, XMLHttpRequest: FakeXHR,
    apiFetch: async (url) => {
      if (url.endsWith("type=list")) lists.push(url);
      return Response.json({ entries: [], isGitRepository: false });
    },
  });
  explorer.find((node) => node.type === "input").props.onChange({ target: { files: [new File(["a"], "new.txt")] } });
  await explorer.settle();
  assert.equal(uploads.length, 1);
  const [upload] = uploads;
  explorer.update({ cwd: "/b" });
  await explorer.settle();
  explorer.update({ cwd: "/a" });
  await explorer.settle();
  assert.deepEqual(lists, ["/files/a?type=list", "/files/b?type=list", "/files/a?type=list"]);
  upload.status = 200;
  upload.responseText = JSON.stringify({ uploaded: ["new.txt"] });
  upload.onload();
  await explorer.settle();
  assert.deepEqual(lists.slice(3), ["/files/a?type=list"]);
  assert.equal(explorer.find((node) => node.props["aria-label"] === "1 uploaded"), undefined);
});

for (const callback of ["onSessionCreated", "onSessionForked"]) {
  test(`AppShell ignores ${callback} from a previous chat`, async () => {
    const app = shell(async () => Response.json({}));
    app.select("a", "/a");
    const sidebar = app.find((node) => node.type === "SessionSidebar");
    if (callback === "onSessionCreated") {
      sidebar.props.onNewSession("draft-a", "/a");
      app.flush();
    }
    const late = app.chat().props[callback];
    app.select("b", "/b");
    const before = app.urls.length;
    late(callback === "onSessionCreated" ? { id: "late-a", cwd: "/a" } : "late-a");
    app.flush();
    await app.settle();
    assert.equal(app.chat().props.session.id, "b");
    assert.equal(app.chat().props.session.cwd, "/b");
    assert.equal(app.urls.length, before);
  });
}

test("fork navigation keeps only the new session ID and project", () => {
  const app = shell(async () => Response.json({}));
  const { onSelectSession } = app.find((node) => node.type === "SessionSidebar").props;
  onSelectSession({ id: "parent", cwd: "/project", name: "Parent title", firstMessage: "Parent message" });
  app.flush();
  app.chat().props.onSessionForked("child");
  app.flush();
  assert.deepEqual({ ...app.chat().props.session }, { id: "child", cwd: "/project" });
  assert.equal(app.urls.at(-1), "?session=child");
});

test("an unassigned draft delegates the default workspace to session creation", async () => {
  const requests = [];
  const app = shell(async (url) => {
    requests.push(url);
    return Response.json({ requiresTrust: false });
  });
  await app.settle();
  assert.equal(app.chat(), undefined);

  app.select("previous", "/previous-project");
  await app.settle();
  requests.length = 0;
  app.find((node) => node.type === "SessionSidebar").props.onNewSession("draft", null);
  app.flush();
  const draft = app.chat();
  assert.equal(draft.props.newSessionCwd, null, "a default draft must not inherit the previous project");
  assert.equal(draft.props.workspaceCwd, null, "do not browse the previous project while waiting for the default cwd");
  assert.equal(app.find((node) => node.type === "SessionSidebar").props.skipInitialProjectSelection, true);
  assert.deepEqual(requests, []);
  draft.props.onDraftWorkspace("/service-default");
  app.flush();
  assert.equal(app.chat().props.workspaceCwd, "/service-default");
  assert.equal(app.chat().props.newSessionCwd, null, "the runtime directory is not an explicit project selection");
  assert.equal(app.find((node) => node.type === "SessionSidebar").props.selectedCwd, null);
  const input = { parts: composer.textParts("next message"), images: [{ data: "AA==", mimeType: "image/png" }] };
  draft.props.draft.edit(() => input);
  draft.props.onSessionCreated({ id: "saved", cwd: "/service-default" });
  app.flush();
  assert.equal(app.chat().key, draft.key);
  assert.equal(app.chat().props.draft, draft.props.draft);
  assert.deepEqual({ ...app.chat().props.session }, { id: "saved", cwd: "/service-default" });
  app.select("other", "/other");
  app.select("saved", "/service-default");
  assert.equal(app.chat().props.draft.getSnapshot().input, input);
});

test("switching a draft project invalidates the previous chat before it can submit", async () => {
  const app = shell(async () => Response.json({ requiresTrust: false }));
  app.find((node) => node.type === "SessionSidebar").props.onNewSession("draft-a", null);
  app.flush();
  const draft = app.chat();
  assert.equal(draft.props.isCurrentChat(), true);

  draft.props.draft.edit(() => ({ parts: composer.textParts("draft text"), images: [] }));
  app.find((node) => node.type === "SessionSidebar").props.onProjectChange("/another");
  assert.equal(draft.props.isCurrentChat(), false);
  app.flush();
  assert.notEqual(app.chat().key, draft.key);
  assert.equal(app.chat().props.newTaskDraftId, draft.props.newTaskDraftId);
  assert.equal(app.chat().props.newSessionCwd, "/another");
  assert.equal(app.chat().props.workspaceCwd, "/another");
  assert.equal(app.find((node) => node.type === "SessionSidebar").props.selectedCwd, "/another");
  draft.props.onSessionCreated({ id: "old-runtime", cwd: "/default" });
  app.flush();
  assert.equal(app.chat().props.session, null);
  assert.equal(app.chat().props.draft, draft.props.draft, "switching projects preserves the composer");
  const sidebar = app.find((node) => node.type === "SessionSidebar");
  sidebar.props.onNewSession("draft-b", sidebar.props.selectedCwd);
  app.flush();
  assert.equal(app.chat().props.newSessionCwd, "/another");
  assert.notEqual(app.chat().props.draft, draft.props.draft);
  assert.notEqual(draftStore.composerDraft("new:draft-a"), draft.props.draft, "starting another task retires its predecessor");
});

const mountComposer = (draft, onSend) => mount("ChatInput", {
  props: { draft, onSend, isStreaming: false },
  mocks: {
    "@/lib/composer": composer,
    "@/lib/draft-store": draftStore,
    "@/lib/image-attachments": imageLimits,
    "./composer/ComposerEditor": { ComposerEditor: "ComposerEditor" },
    "./composer/ComposerControls": {},
  },
});
const sendButton = (input) => input.find((node) => node.props["aria-label"] === "chat.send");
const editor = (input) => input.find((node) => node.type === "ComposerEditor");
const editorText = (input) => composer.composerText(editor(input).props.parts);

test("editing during preparation cancels the old submission without clearing the new edit", async () => {
  const draft = draftStore.createComposerDraft();
  draft.edit(() => ({ parts: composer.textParts("old"), images: [] }));
  const ready = deferred();
  const input = mountComposer(draft, async (_message, _images, _parts, take) => {
    await ready.promise;
    assert.equal(take(), false);
    return "rejected";
  });
  const sending = sendButton(input).props.onClick();
  input.flush();
  editor(input).props.onChange(composer.textParts("new"));
  ready.resolve();
  await sending;
  input.flush();
  assert.equal(editorText(input), "new");
  assert.deepEqual(draft.getSnapshot().rejected, []);
  input.unmount();
});

test("pre-dispatch cancellation preserves text and attachments across a remount", async () => {
  const draft = draftStore.createComposerDraft();
  const submitted = { parts: composer.textParts("keep this"), images: [{ data: "AA==", mimeType: "image/png" }] };
  draft.edit(() => submitted);
  const decision = deferred();
  const oldInput = mountComposer(draft, () => decision.promise);
  const sending = sendButton(oldInput).props.onClick();
  oldInput.unmount();

  const newInput = mountComposer(draft, async () => "accepted");
  decision.resolve("rejected");
  await sending;
  newInput.flush();
  assert.equal(draft.getSnapshot().input, submitted);
  assert.equal(editorText(newInput), "keep this");
  newInput.unmount();
});

for (const result of ["accepted", "rejected", "unknown"]) {
  test(`a ${result} submission never clears later input`, async () => {
    const draft = draftStore.createComposerDraft();
    const otherDraft = draftStore.createComposerDraft();
    const text = result === "accepted" ? "!npm test" : "first prompt";
    const images = result === "accepted" ? [] : [{ data: "AA==", mimeType: "image/png" }];
    const submitted = { parts: composer.textParts(text), images };
    draft.edit(() => submitted);
    const decision = deferred();
    const oldInput = mountComposer(draft, (message, sentImages, _parts, take) => {
      assert.equal(message, text);
      assert.deepEqual(sentImages?.map(({ data, mimeType }) => ({ data, mimeType })) ?? [], images);
      assert.equal(take(), true);
      return decision.promise;
    });
    const sending = sendButton(oldInput).props.onClick();
    oldInput.flush();
    assert.equal(editorText(oldInput), "", "dispatch clears before completion");
    editor(oldInput).props.onChange(composer.textParts("next message"));
    oldInput.flush();
    otherDraft.edit(() => submitted);
    const otherInput = mountComposer(otherDraft, async () => "accepted");

    decision.resolve(result);
    await sending;
    oldInput.flush();
    otherInput.flush();
    assert.equal(editorText(oldInput), "next message");
    assert.equal(editorText(otherInput), text);
    if (result === "rejected") {
      assert.deepEqual(draft.getSnapshot().rejected, [submitted]);
      assert.equal(oldInput.find((node) => node.props.children === "chat.restoreDraft").props.disabled, true);
      editor(oldInput).props.onChange([]);
      oldInput.flush();
      oldInput.find((node) => node.props.children === "chat.restoreDraft").props.onClick();
      oldInput.flush();
      assert.equal(draft.getSnapshot().input, submitted);
      assert.equal(editorText(oldInput), text);
    }
    assert.deepEqual(draft.getSnapshot().rejected, []);
    oldInput.unmount();
    otherInput.unmount();
  });
}

test("AppShell persists the trajectory opt-in without persisting the view or remounting chat", async () => {
  const storage = new Map();
  const viewButton = (app, name) => app.find((node) => node.type === "button" && node.props.children === `chat.${name}View`);
  const settings = (app) => app.find((node) => node.type === "SettingsModal").props;
  const openSettings = (app) => {
    app.find((node) => node.props["aria-haspopup"] === "menu" && node.props["aria-label"] === "settings.title").props.onClick();
    app.flush();
    app.find((node) => node.props.role === "menuitem"
      && Array.isArray(node.props.children) && node.props.children.includes("settings.title")).props.onClick();
    app.flush();
  };
  const closeSettings = (app) => {
    settings(app).onClose();
    app.flush();
  };
  const mountSession = async () => {
    const app = shell(async () => Response.json({}), storage);
    app.select("a", "/a");
    await app.settle();
    openSettings(app);
    return app;
  };
  const clickView = (app, name) => {
    viewButton(app, name).props.onClick();
    app.flush();
  };
  const setEnabled = (app, enabled) => {
    settings(app).onTrajectoryEnabledChange(enabled);
    app.flush();
  };
  const assertView = (app, chatKey, showTrajectory) => {
    assert.equal(app.chat().key, chatKey, "changing the view must not remount ChatWindow");
    assert.equal(app.chat().props.showTrajectory, showTrajectory);
    assert.equal(viewButton(app, "conversation").props["aria-pressed"], !showTrajectory);
    assert.equal(viewButton(app, "trajectory").props["aria-pressed"], showTrajectory);
  };
  const assertDisabled = (app, chatKey) => {
    assert.equal(settings(app).trajectoryEnabled, false);
    assert.equal(app.chat().key, chatKey, "disabling trajectory must not remount ChatWindow");
    assert.equal(app.chat().props.showTrajectory, false);
    assert.equal(viewButton(app, "trajectory"), undefined);
    assert.equal(viewButton(app, "conversation"), undefined);
  };

  const app = await mountSession();
  const chatKey = app.chat().key;
  assertDisabled(app, chatKey);
  setEnabled(app, true);
  assert.equal(settings(app).trajectoryEnabled, true);
  closeSettings(app);
  assertView(app, chatKey, false);
  clickView(app, "trajectory");
  assertView(app, chatKey, true);
  clickView(app, "conversation");
  assertView(app, chatKey, false);
  clickView(app, "trajectory");
  assertView(app, chatKey, true);

  const reloaded = await mountSession();
  const reloadedChatKey = reloaded.chat().key;
  assert.equal(settings(reloaded).trajectoryEnabled, true);
  closeSettings(reloaded);
  assertView(reloaded, reloadedChatKey, false);
  clickView(reloaded, "trajectory");
  assertView(reloaded, reloadedChatKey, true);
  openSettings(reloaded);
  setEnabled(reloaded, false);
  assertDisabled(reloaded, reloadedChatKey);

  const reloadedDisabled = await mountSession();
  assertDisabled(reloadedDisabled, reloadedDisabled.chat().key);
  setEnabled(reloaded, true);
  assertView(reloaded, reloadedChatKey, false);
});

test("confirming the current project folder refreshes trust without resetting the chat or dialog", async () => {
  const refresh = deferred();
  const requests = [];
  const app = shell(async (url, { signal }) => {
    assert.equal(url, "/project-trust?cwd=%2Fa");
    requests.push(signal);
    return requests.length === 1 ? Response.json({ requiresTrust: true, trusted: false }) : refresh.promise;
  });
  app.select("a", "/a");
  await app.settle();
  const chat = app.chat();
  chat.props.onOpenProjectTrust();
  app.flush();
  const dialog = () => app.find((node) => node.type === "ProjectTrustDialog");
  const confirmFolder = (cwd) => app.window.dispatchEvent(new CustomEvent(PROJECT_FOLDER_CONFIRMED_EVENT, { detail: cwd }));

  confirmFolder("/b");
  await app.settle();
  assert.equal(requests.length, 1);
  confirmFolder("/a");
  await app.settle();
  assert.equal(requests.length, 2);
  assert.ok(dialog());
  assert.equal(typeof app.chat().props.onOpenProjectTrust, "function", "the current status remains visible while refreshing");

  refresh.resolve(Response.json({ requiresTrust: true, trusted: true }));
  await app.settle();
  assert.equal(app.chat().props.onOpenProjectTrust, undefined);
  assert.ok(dialog());
  assert.equal(app.chat().key, chat.key);
  for (const prop of ["session", "newSessionCwd", "modelsRefreshKey", "sessionReload"]) {
    assert.equal(app.chat().props[prop], chat.props[prop], prop);
  }
});

test("a folder confirmation supersedes the current project's pending trust GET", async () => {
  const stale = deferred();
  const requests = [];
  const app = shell(async (_url, { signal }) => {
    requests.push(signal);
    return requests.length === 1 ? stale.promise : Response.json({ requiresTrust: true, trusted: true });
  });
  app.select("a", "/a");
  app.window.dispatchEvent(new CustomEvent(PROJECT_FOLDER_CONFIRMED_EVENT, { detail: "/a" }));
  await app.settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].aborted, true);
  stale.resolve(Response.json({ requiresTrust: true, trusted: false }));
  await app.settle();
  assert.equal(app.chat().props.onOpenProjectTrust, undefined);
});

test("AppShell ignores a trust POST that completes after switching projects", async () => {
  const trustA = deferred();
  const trustB = deferred();
  const app = shell(async (url, options) => {
    if (options?.method === "POST") {
      const { cwd } = JSON.parse(options.body);
      assert.match(cwd, /^\/[ab]$/);
      return cwd === "/a" ? trustA.promise : trustB.promise;
    }
    assert.match(url, /^\/project-trust\?cwd=%2F[ab]$/);
    return Response.json({ requiresTrust: true, trusted: false });
  });
  const openProjectTrust = () => app.chat().props.onOpenProjectTrust;
  const trustDialog = () => app.find((node) => node.type === "ProjectTrustDialog");
  const confirmTrust = () => {
    assert.equal(app.find((node) => node.props["aria-label"] === "trust.resourcesNotLoaded"), undefined);
    openProjectTrust()();
    app.flush();
    assert.equal(trustDialog().props.busy, false);
    trustDialog().props.onConfirm();
    app.flush();
  };
  app.select("a", "/a");
  await app.settle();
  confirmTrust();
  app.select("b", "/b");
  await app.settle();
  const chatKey = app.chat().key;
  confirmTrust();
  trustA.resolve(Response.json({ requiresTrust: true, trusted: true }));
  await app.settle();
  assert.equal(typeof openProjectTrust(), "function", "B is still untrusted");
  assert.equal(app.chat().key, chatKey, "B's chat did not remount");
  assert.equal(trustDialog().props.busy, true, "A cannot clear B's pending state");
  trustB.resolve(Response.json({ requiresTrust: true, trusted: true }));
  await app.settle();
  assert.equal(openProjectTrust(), undefined);
  assert.equal(trustDialog(), undefined);
  assert.notEqual(app.chat().key, chatKey, "B's own successful request remounts its chat");
});
