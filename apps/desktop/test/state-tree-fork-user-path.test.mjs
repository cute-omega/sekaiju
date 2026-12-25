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
const forkCalls = [];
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
  async list() { return { ok: true, data: JSON.parse(JSON.stringify(listData)) }; },
  async preview(sessionId, stateId) { return { ok: true, data: previewFor(stateId) }; },
  async switch() { return { ok: false, error: { code: "INTERNAL", message: "switch not used in fork fixture" } }; },
  async fork(sessionId, stateId, confirmResourceRestore) {
    forkCalls.push({ sessionId, stateId, confirmResourceRestore });
    if (conflictMode && !confirmResourceRestore) {
      return {
        ok: false,
        error: {
          code: "STATE_CONFLICT",
          message: "managed directory drifted (1 changed paths: README.md)",
          details: {
            errorCode: "STATE_CONFLICT",
            conflict: {
              kind: "resource_drift", paths: ["README.md"], treeHash: "actual-tree", expectedTreeHash: "target-tree",
              changedPaths: { added: [], modified: ["README.md"], deleted: [], addedCount: 0, modifiedCount: 1, deletedCount: 0, truncated: false },
            },
          },
        },
      };
    }
    return {
      ok: true,
      data: {
        sessionId: "forked-session",
        stateId: "forked-root",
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
const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
function check(condition, message) { if (!condition) throw new Error(message); }
async function until(predicate, message) {
  for (let i = 0; i < 180; i += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message + " body=" + document.body.textContent);
}
const nodeButton = (id) => document.querySelector('[data-state-id="' + id + '"] button');
const forkButton = () => document.querySelector('[data-fork-action="true"]');
const text = () => document.body.textContent || "";

window.stateTreeProbe = async () => {
  await until(() => nodeButton("s1") && forkButton(), "state tree fork action did not render");
  check(forkButton().disabled, "fork must be disabled before a state is selected");
  check(forkButton().getAttribute("aria-label") === "Fork to new session", "fork aria-label missing");

  // Selecting a complete state (current or older) enables fork.
  flushSync(() => nodeButton("s1").click());
  await settle();
  check(!forkButton().disabled, "fork should be enabled for a selected complete state");
  flushSync(() => nodeButton("bad").click());
  await settle();
  check(forkButton().disabled, "fork must be disabled for an incomplete state");
  flushSync(() => nodeButton("s2").click());
  await settle();
  check(!forkButton().disabled, "fork should be enabled for the current complete state");

  // Running guard shows its reason and disables fork.
  listData.switchGuard = { canSwitch: false, running: true, remote: false, readOnlyReason: "running" };
  flushSync(() => emitSessionsChanged());
  await until(() => document.querySelector('[data-switch-guard="running"]'), "running guard banner missing");
  check(forkButton().disabled, "fork must be disabled while a turn runs");
  listData.switchGuard = { canSwitch: true, running: false, remote: false };
  flushSync(() => emitSessionsChanged());
  await until(() => !document.querySelector('[data-switch-guard]'), "guard did not clear");
  await settle();

  // Drift conflict uses the shared confirmation dialog, then sends confirm.
  conflictMode = true;
  flushSync(() => nodeButton("s1").click());
  await settle();
  flushSync(() => forkButton().click());
  await until(() => document.querySelector('[data-state-conflict="s1"]'), "fork conflict prompt missing");
  check(forkCalls.length === 1, "fork conflict did not call host once");
  check(forkCalls[0].stateId === "s1" && forkCalls[0].confirmResourceRestore === false, "fork payload wrong");
  check(conflictMode, "conflict mode unexpectedly cleared");
  check(document.querySelector('[data-state-conflict="s1"]').textContent.includes("README.md"), "conflict path missing");
  const confirm = [...document.querySelector('[data-state-conflict="s1"]').querySelectorAll("button")]
    .find((button) => button.textContent.includes("Back up and restore"));
  check(confirm, "fork conflict confirm button missing");
  flushSync(() => confirm.click());
  await until(() => forkCalls.length === 2, "confirmed fork did not call host");
  await pause();
  check(forkCalls[1].stateId === "s1" && forkCalls[1].confirmResourceRestore === true, "confirmed fork payload wrong");
  check(!("expectedCurrentStateId" in forkCalls[1]), "fork must not send switch cursor");
  await until(() => !document.querySelector("[data-state-conflict]"), "fork conflict prompt stayed open");
  check(text().includes("Created a new forked session."), "fork success message missing");
  check(text().includes("backup state"), "fork backup message missing");
  check(listData.currentStateId === "s2", "state tree window must not move the source cursor");
  check(document.querySelector('[data-state-id="s1"] button').getAttribute("aria-pressed") === "true", "selection changed after fork");
  await until(() => !forkButton().disabled, "fork action did not return to idle");

  // Forking the current state with no drift needs no confirmation/backup.
  conflictMode = false;
  flushSync(() => nodeButton("s2").click());
  await settle();
  flushSync(() => forkButton().click());
  await until(() => forkCalls.length === 3, "plain fork did not call host");
  await pause();
  check(forkCalls[2].stateId === "s2" && forkCalls[2].confirmResourceRestore === false, "plain fork payload wrong");
  check(listData.currentStateId === "s2", "plain fork moved source cursor");
  check(!text().includes("backup state"), "plain fork should not report a backup");

  flushSync(() => rootNode.unmount());
  return { passed: true, forkCalls: forkCalls.length };
};
`;

test("state tree window forks a selected state with guards and conflict confirmation", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-state-tree-fork-ui-"));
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
    console.log("STATE_TREE_FORK_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.stateTreeProbe()")));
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
      .find((item) => item.startsWith("STATE_TREE_FORK_PROBE "));
    assert.ok(line, output.slice(-6000));
    const result = JSON.parse(line.slice("STATE_TREE_FORK_PROBE ".length));
    assert.equal(result.passed, true);
    assert.equal(result.forkCalls, 3);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
