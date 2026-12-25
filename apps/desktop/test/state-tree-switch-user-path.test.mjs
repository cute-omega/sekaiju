import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { StateTreeWindow } from "../../apps/desktop/src/features/state-tree/StateTreeWindow";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const node = (id, parentId, edgeKind, resourceDepth, captureStatus = "complete") => ({
  id, parentId, edgeKind, resourceDepth, captureStatus,
  createdAt: "2026-12-25T00:00:00.000Z",
  summary: {
    transitionKind: edgeKind === "root" ? "user" : "tool",
    context: { messageCount: 1, compactionCount: 0, messageDelta: 1, compactionDelta: 0,
      lastUserPreview: id, providerId: "provider", modelId: "model" },
    resource: { changed: edgeKind === "resources",
      delta: { added: [], modified: [], deleted: [], addedCount: 0, modifiedCount: 0, deletedCount: 0, truncated: false },
      unmanaged: { ignored: [], ignoredCount: 0, ignoredTruncated: false, submodules: [], lfsPointers: [], gitMetadata: false } },
  },
});

const listData = {
  sessionId: "session-1",
  currentStateId: "s2",
  states: [
    node("root", null, "root", 0),
    node("s1", "root", "context", 0),
    node("s2", "s1", "resources", 1),
    node("bad", "s2", "context", 1, "incomplete"),
  ],
  truncated: false,
  switchGuard: { canSwitch: true, running: false, remote: false },
};
const previewCalls = [];
const switchCalls = [];
let conflictMode = false;
const changeListeners = new Set();
const previewFor = (stateId) => ({
  sessionId: "session-1", stateId, parentId: null, edgeKind: "context", resourceDepth: 0,
  captureStatus: "complete", createdAt: "2026-12-25T00:00:00.000Z", transitionKind: "user",
  context: { messageCount: 1, compactionCount: 0, messageDelta: 1, compactionDelta: 0, lastUserPreview: "preview " + stateId, providerId: "provider", modelId: "model" },
  resource: { changed: false, delta: { added: [], modified: [], deleted: [], addedCount: 0, modifiedCount: 0, deletedCount: 0, truncated: false },
    unmanaged: { ignored: [], ignoredCount: 0, ignoredTruncated: false, submodules: [], lfsPointers: [], gitMetadata: false } },
});
window.piStateTree = {
  platform: "win32",
  // Mirrors the real preload: raw Result envelopes, never thrown errors
  // (contextBridge would strip code/details off a thrown Error).
  async list() { return { ok: true, data: JSON.parse(JSON.stringify(listData)) }; },
  async preview(sessionId, stateId) { previewCalls.push({ sessionId, stateId }); return { ok: true, data: previewFor(stateId) }; },
  async switch(sessionId, stateId, expectedCurrentStateId, confirmResourceRestore) {
    switchCalls.push({ sessionId, stateId, expectedCurrentStateId, confirmResourceRestore });
    if (conflictMode && !confirmResourceRestore) {
      return {
        ok: false,
        error: {
          code: "STATE_CONFLICT",
          message: "managed directory drifted (1 changed paths: README.md)",
          details: {
            errorCode: "STATE_CONFLICT",
            conflict: {
              kind: "resource_drift", paths: ["README.md"], treeHash: "actual-tree", expectedTreeHash: "head-tree",
              changedPaths: { added: [], modified: ["README.md"], deleted: [], addedCount: 0, modifiedCount: 1, deletedCount: 0, truncated: false },
            },
          },
        },
      };
    }
    listData.currentStateId = stateId;
    return {
      ok: true,
      data: {
        sessionId, previousStateId: expectedCurrentStateId, currentStateId: stateId, stateId,
        restoredPaths: { added: [], modified: [], deleted: [], addedCount: 0, modifiedCount: 0, deletedCount: 0, truncated: false },
        ...(confirmResourceRestore ? { backupStateId: "backup-1" } : {}),
      },
    };
  },
  async getLanguage() { return "en"; },
  onSessionsChanged(listener) { changeListeners.add(listener); return () => changeListeners.delete(listener); },
};
const emitSessionsChanged = () => { for (const listener of [...changeListeners]) listener(); };

const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(React.createElement(StateTreeWindow, { sessionId: "session-1" })));
const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }
async function until(predicate, message) {
  for (let i = 0; i < 180; i += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message + " body=" + document.body.textContent);
}
const nodeButton = (id) => document.querySelector('[data-state-id="' + id + '"] button');
const text = () => document.body.textContent || "";

window.stateTreeProbe = async () => {
  await until(() => nodeButton("s1") && nodeButton("s2"), "state tree nodes did not render");
  check(!text().includes("Read-only"), "old read-only banner should be removed");
  check(!text().includes("read-only"), "old read-only copy is still rendered");

  // Focus opens the lazy preview and links it with aria-describedby.
  flushSync(() => nodeButton("s1").focus());
  await until(() => document.querySelector('[role="tooltip"]'), "focus preview did not render");
  check(previewCalls.some((call) => call.stateId === "s1"), "focus did not request preview");
  const tooltip = document.querySelector('[role="tooltip"]');
  check(nodeButton("s1").getAttribute("aria-describedby") === tooltip.id, "aria-describedby does not reference preview");

  // Double-click switches with optimistic concurrency and refreshes the tree.
  flushSync(() => nodeButton("s1").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  await until(() => switchCalls.length === 1 && listData.currentStateId === "s1", "double click did not switch");
  await new Promise((resolve) => setTimeout(resolve, 60));
  await until(() => document.querySelector('[data-state-id="s1"] button').getAttribute("aria-current") === "true", "tree did not refresh to s1");
  check(switchCalls[0].stateId === "s1" && switchCalls[0].expectedCurrentStateId === "s2", "double click payload wrong");
  check(switchCalls[0].confirmResourceRestore === false, "double click implicitly confirmed");
  check(text().includes("Switched to the selected state."), "switch status not shown");

  // Keyboard Enter is the keyboard equivalent of double-click.
  flushSync(() => nodeButton("s2").focus());
  await settle();
  flushSync(() => nodeButton("s2").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await until(() => switchCalls.length === 2 && listData.currentStateId === "s2", "Enter did not switch");
  await new Promise((resolve) => setTimeout(resolve, 60));
  check(switchCalls[1].stateId === "s2" && switchCalls[1].expectedCurrentStateId === "s1", "keyboard switch payload wrong");
  await settle();
  await settle();

  // Explicit toolbar action switches the selected state as well.
  flushSync(() => nodeButton("s1").click());
  await settle();
  const action = document.querySelector('[data-switch-action="true"]');
  check(action && !action.disabled, "explicit switch action should be enabled for selected complete state");
  flushSync(() => action.click());
  await until(() => switchCalls.length === 3 && listData.currentStateId === "s1", "explicit action did not switch");
  await new Promise((resolve) => setTimeout(resolve, 60));
  check(switchCalls[2].stateId === "s1" && switchCalls[2].expectedCurrentStateId === "s2", "explicit action payload wrong");

  // Incomplete states are refused without calling the host.
  flushSync(() => nodeButton("bad").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  await until(() => text().includes("Incomplete states cannot be restored."), "incomplete target warning missing");
  check(switchCalls.length === 3, "incomplete target called the switch API");

  // Resource drift asks for explicit confirmation and then sends it.
  conflictMode = true;
  flushSync(() => nodeButton("s2").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  await until(() => document.querySelector('[data-state-conflict="s2"]'), "conflict prompt did not render");
  const conflict = document.querySelector('[data-state-conflict="s2"]');
  check(conflict.textContent.includes("README.md"), "conflict paths not shown");
  check(text().includes("Overwrite local directory changes?"), "conflict title missing");
  check(switchCalls.length === 4 && switchCalls[3].confirmResourceRestore === false, "conflict call wrong");
  check(listData.currentStateId === "s1", "conflict changed current state");
  const confirm = [...conflict.querySelectorAll("button")].find((button) => button.textContent.includes("Back up and restore"));
  check(confirm, "confirm restore button missing");
  flushSync(() => confirm.click());
  await until(() => switchCalls.length === 5 && listData.currentStateId === "s2", "confirmed restore did not switch");
  await new Promise((resolve) => setTimeout(resolve, 60));
  check(switchCalls[4].confirmResourceRestore === true, "confirmation did not send confirmResourceRestore");
  await until(() => !document.querySelector('[data-state-conflict]'), "conflict prompt stayed open");
  check(text().includes("backup state"), "backup confirmation message missing");
  conflictMode = false;

  // Running guard blocks switching and shows the reason; remote guard too.
  listData.switchGuard = { canSwitch: false, running: true, remote: false, readOnlyReason: "running" };
  flushSync(() => emitSessionsChanged());
  await until(() => document.querySelector('[data-switch-guard="running"]'), "running guard banner missing");
  check(text().includes("A turn is running"), "running guard copy missing");
  flushSync(() => nodeButton("s1").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  await settle();
  check(switchCalls.length === 5, "running guard allowed a switch");
  const blockedAction = document.querySelector('[data-switch-action="true"]');
  check(blockedAction.disabled, "explicit switch action should be disabled under guard");

  listData.switchGuard = { canSwitch: false, running: false, remote: true, readOnlyReason: "remote" };
  flushSync(() => emitSessionsChanged());
  await until(() => document.querySelector('[data-switch-guard="remote"]'), "remote guard banner missing");
  check(text().includes("Remote sessions are read-only"), "remote guard copy missing");
  flushSync(() => nodeButton("s1").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await settle();
  check(switchCalls.length === 5, "remote guard allowed a switch");

  // Event refresh clears the guard and the tree returns to interactive state.
  listData.switchGuard = { canSwitch: true, running: false, remote: false };
  flushSync(() => emitSessionsChanged());
  await until(() => !document.querySelector('[data-switch-guard]'), "guard banner did not clear after refresh");
  await until(() => !document.querySelector('[data-switch-action="true"]').disabled || listData.currentStateId === "s2", "explicit action stayed disabled");
  const before = switchCalls.length;
  flushSync(() => nodeButton("s1").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  await until(() => switchCalls.length === before + 1, "switch did not resume after guard cleared");
  await new Promise((resolve) => setTimeout(resolve, 60));

  flushSync(() => rootNode.unmount());
  return { passed: true, switchCalls: switchCalls.length, previewCalls: previewCalls.length };
};
`;

test("state tree window switches by double-click/Enter with guards, conflict confirmation and refresh", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-state-tree-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>',
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 960, height: 720,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("STATE_TREE_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.stateTreeProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        output += chunk;
      });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output
      .split(/\r?\n/)
      .find((item) => item.startsWith("STATE_TREE_PROBE "));
    assert.ok(line, output.slice(-6000));
    const result = JSON.parse(line.slice("STATE_TREE_PROBE ".length));
    assert.equal(result.passed, true);
    assert.equal(result.switchCalls, 6);
    assert.ok(result.previewCalls >= 1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
