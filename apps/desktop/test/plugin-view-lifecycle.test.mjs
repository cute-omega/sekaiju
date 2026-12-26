import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const electronStub = new URL("./helpers/electron-plugin-view-stub.mjs", import.meta.url).href;
const panelStub = new URL("./helpers/electron-plugin-panel-stub.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { url: electronStub, shortCircuit: true };
    }
    if (
      specifier === "./plugin-panel-host" &&
      context.parentURL?.endsWith("/electron/main/plugin-view-host.ts")
    ) {
      return { url: panelStub, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) throw error;
      const candidate = specifier.endsWith(".js")
        ? `${specifier.slice(0, -".js".length)}.ts`
        : /\.[a-z]+$/i.test(specifier)
          ? null
          : `${specifier}.ts`;
      if (!candidate) throw error;
      return nextResolve(candidate, context);
    }
  },
});

const {
  DEFAULT_MAX_LIVE_VIEWS,
  DEFAULT_PLUGIN_VIEW_IDLE_MS,
  PluginViewHost,
} = await import("../electron/main/plugin-view-host.ts");
const { createdViews, resetElectronViewStub } = await import(
  "./helpers/electron-plugin-view-stub.mjs"
);

function fakeWindow() {
  const listeners = new EventEmitter();
  const children = [];
  const contents = {
    id: 900,
    isDestroyed: () => false,
    on: (event, handler) => listeners.on(event, handler),
    removeListener: (event, handler) => listeners.removeListener(event, handler),
    getZoomFactor: () => 1,
  };
  return {
    contents,
    children,
    isDestroyed: () => false,
    webContents: contents,
    contentView: {
      children,
      addChildView(view) {
        if (!children.includes(view)) children.push(view);
      },
      removeChildView(view) {
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
      },
    },
  };
}

function fakeTimers() {
  let nextId = 0;
  const timers = new Map();
  return {
    timers,
    setTimer(handler, ms) {
      const id = ++nextId;
      timers.set(id, { handler, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    fireAll() {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        timer.handler();
      }
    },
  };
}

const request = (pluginId, viewId) => ({
  pluginId,
  viewId,
  locale: "en",
  theme: "dark",
  htmlPath: join(process.cwd(), "apps", "desktop", "resources", "plugins", "demo", `${viewId}.html`),
});

test("plugin view defaults are four live views and a five-minute hidden idle", () => {
  assert.equal(DEFAULT_MAX_LIVE_VIEWS, 4);
  assert.equal(DEFAULT_PLUGIN_VIEW_IDLE_MS, 5 * 60_000);
});

test("a plugin view is created lazily once, reused, and rebuilt after idle reclaim", async () => {
  resetElectronViewStub();
  const timers = fakeTimers();
  const host = new PluginViewHost(undefined, {
    idleTimeoutMs: 5_000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const window = fakeWindow();
  host.setWindow(window);

  // Nothing is created until the first open, even with a host window bound.
  assert.equal(createdViews.length, 0);
  assert.equal(host.has("acme.git", "changes"), false);

  host.open(request("acme.git", "changes"));
  assert.equal(createdViews.length, 1);
  assert.equal(host.has("acme.git", "changes"), true);
  assert.equal(createdViews[0].webContents.loadedUrls.length, 1);
  // A hidden view starts its idle timer.
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].ms, 5_000);

  // Re-opening an already live view reuses the same page and never re-creates.
  host.open(request("acme.git", "changes"));
  assert.equal(createdViews.length, 1);
  assert.equal(createdViews[0].webContents.loadedUrls.length, 1);
  assert.equal(timers.timers.size, 1);

  // Showing it cancels the hidden idle timer; the visible surface is retained.
  host.setVisible("acme.git", "changes", true);
  assert.deepEqual(window.children, [createdViews[0]]);
  assert.equal(timers.timers.size, 0);

  // Hiding it restarts the idle timer, and expiry destroys the page.
  host.setVisible("acme.git", "changes", false);
  assert.deepEqual(window.children, []);
  assert.equal(timers.timers.size, 1);
  timers.fireAll();
  assert.equal(host.has("acme.git", "changes"), false);
  assert.equal(createdViews[0].webContents.isDestroyed(), true);
  assert.equal(timers.timers.size, 0);

  // Opening again after reclaim builds a fresh WebContentsView.
  host.open(request("acme.git", "changes"));
  assert.equal(createdViews.length, 2);
  assert.equal(host.has("acme.git", "changes"), true);
  assert.notEqual(createdViews[0].webContents.id, createdViews[1].webContents.id);
  host.closePlugin("acme.git");
  assert.equal(timers.timers.size, 0);
});

test("the live-view cap is configurable and never evicts the visible view", async () => {
  resetElectronViewStub();
  const timers = fakeTimers();
  const host = new PluginViewHost(undefined, {
    maxLiveViews: 2,
    idleTimeoutMs: 60_000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  host.setWindow(fakeWindow());

  host.open(request("acme", "a"));
  host.setVisible("acme", "a", true);
  host.open(request("acme", "b"));
  host.open(request("acme", "c"));

  assert.equal(createdViews.length, 3);
  assert.equal(host.has("acme", "a"), true, "the visible view stays attached");
  assert.equal(host.has("acme", "b"), false, "the least-recently-used hidden view is evicted");
  assert.equal(host.has("acme", "c"), true);
  assert.equal(createdViews[1].webContents.isDestroyed(), true);
  // Even though the visible view is idle in wall-clock terms, it has no timer.
  assert.equal(timers.timers.size, 1);
  await host.dispose();
  assert.equal(timers.timers.size, 0);
});
