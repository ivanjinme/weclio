import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

const builtinTools = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "future_builtin"];
const allTools = [
  ...builtinTools.map((name) => ({ name, description: "", sourceInfo: { source: "builtin" } })),
  { name: "extension_tool", description: "", sourceInfo: { source: "extension" } },
];

function createWrapper() {
  let activeTools = [];
  const promptOptions = {};
  const runtime = { refreshTools() {} };
  const inner = {
    agent: { state: { systemPrompt: "prompt" } },
    isBashRunning: false,
    extensionRunner: {
      async emit() {},
      createCommandContext: () => ({ getSystemPromptOptions: () => promptOptions }),
    },
    resourceLoader: { getExtensions: () => ({ runtime }) },
    getAllTools: () => allTools,
    setActiveToolsByName: (names) => { activeTools = names; },
    dispose() {},
  };
  return {
    wrapper: new AgentSessionWrapper(inner),
    getActiveTools: () => activeTools,
  };
}

test("extension theme initializes with SDK fallbacks and keeps styled text plain", async () => {
  let ui;
  const wrapper = new AgentSessionWrapper({
    agent: { state: {} },
    async bindExtensions({ uiContext }) { ui = uiContext; },
    extensionRunner: { async emit() {} },
    dispose() {},
  });

  try {
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();

    for (const token of ["muted", "scrollbarTrack", "scrollbarThumb", "searchMatchText", "thinkingMax"]) {
      assert.equal(ui.theme.fg(token, "plain"), "plain");
      assert.equal(ui.theme.getFgAnsi(token), "");
    }
    assert.equal(ui.theme.bg("searchMatchBg", "plain"), "plain");
    assert.equal(ui.theme.getBgAnsi("searchMatchBg"), "");
    assert.equal(ui.theme.style("plain", { fg: "accent", bg: "toolPendingBg", bold: true }), "plain");
    assert.equal(ui.theme.style("plain", { fg: { kind: "rgb", r: 255, g: 0, b: 0 }, underline: true }), "plain");
  } finally {
    wrapper.destroy();
  }
});

test("set_tools applies a list and retains extension tools", async () => {
  const { wrapper, getActiveTools } = createWrapper();

  await wrapper.send({ type: "set_tools", toolNames: ["read"] });
  assert.deepEqual(getActiveTools(), ["read", "extension_tool"]);

  await wrapper.send({ type: "set_tools", toolNames: ["grep", "find", "ls"] });
  assert.deepEqual(getActiveTools(), ["grep", "find", "ls", "extension_tool"]);
  wrapper.destroy();
});

test("an empty list disables previously enabled built-in and extension tools", async () => {
  const { wrapper, getActiveTools } = createWrapper();

  await wrapper.send({ type: "set_tools", toolNames: ["read"] });
  assert.deepEqual(getActiveTools(), ["read", "extension_tool"]);
  await wrapper.send({ type: "set_tools", toolNames: [] });

  assert.deepEqual(getActiveTools(), []);
  wrapper.destroy();
});
