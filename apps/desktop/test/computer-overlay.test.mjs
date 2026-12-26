import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  ComputerOverlayController,
  computerActionAnnotation,
  computeVirtualDesktopBounds,
  toOverlayPoint,
  DEFAULT_COMPUTER_OVERLAY_TTL_MS,
} = await import("../electron/main/computer-use/overlay.ts");
const { ComputerUseManager } = await import(
  "../electron/main/computer-use/manager.ts"
);

function fakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(handler, ms) {
      const id = nextId++;
      timers.set(id, { handler, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pending() {
      return [...timers.values()].map((entry) => entry.ms);
    },
    fireAll() {
      const entries = [...timers.values()];
      timers.clear();
      for (const entry of entries) entry.handler();
    },
  };
}

function fakeOverlayWindow() {
  const sent = [];
  const calls = [];
  let destroyed = false;
  return {
    sent,
    calls,
    destroyed: () => destroyed,
    window: {
      isDestroyed: () => destroyed,
      setBounds: (bounds) => calls.push(["bounds", bounds]),
      showInactive: () => calls.push(["show"]),
      hide: () => calls.push(["hide"]),
      destroy: () => {
        destroyed = true;
        calls.push(["destroy"]);
      },
      webContents: {
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    },
  };
}

test("overlay state machine converts virtual desktop coordinates and auto-hides", async () => {
  const crash = [];
  const scheduler = fakeScheduler();
  const created = [];
  const controller = new ComputerOverlayController({
    channel: "pi-desktop/computer-overlay/event",
    getDisplays: () => [
      { x: -1920, y: 0, width: 1920, height: 1080 },
      { x: 0, y: 0, width: 1920, height: 1080 },
    ],
    createWindow: (bounds) => {
      const fake = fakeOverlayWindow();
      created.push({ bounds, ...fake });
      return fake.window;
    },
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    onAnnotation: (annotation) => crash.push(annotation),
  });

  assert.equal(DEFAULT_COMPUTER_OVERLAY_TTL_MS, 800);
  assert.equal(
    controller.annotate({ x: -100, y: 200, kind: "click", label: "left" }),
    true,
  );
  assert.equal(controller.isVisible(), true);
  assert.deepEqual(created[0].bounds, {
    x: -1920,
    y: 0,
    width: 3840,
    height: 1080,
  });
  assert.deepEqual(created[0].sent[0], {
    channel: "pi-desktop/computer-overlay/event",
    payload: { x: 1820, y: 200, kind: "click", label: "left", ttlMs: 800 },
  });
  assert.ok(created[0].calls.some(([name]) => name === "show"));
  assert.deepEqual(crash, [{ x: -100, y: 200, kind: "click", label: "left" }]);
  assert.deepEqual(scheduler.pending(), [800]);

  // A newer action replaces the previous one and restarts its TTL.
  assert.equal(
    controller.annotate({ x: 40, y: 50, kind: "scroll", label: "-3", ttlMs: 1200 }),
    true,
  );
  assert.deepEqual(created[0].sent.at(-1).payload, {
    x: 1960,
    y: 50,
    kind: "scroll",
    label: "-3",
    ttlMs: 1200,
  });
  assert.deepEqual(scheduler.pending(), [1200]);

  scheduler.fireAll();
  assert.equal(controller.isVisible(), false);
  assert.equal(created[0].sent.at(-1).payload, null);
  assert.ok(created[0].calls.some(([name]) => name === "hide"));

  assert.equal(controller.annotate({ x: 1, y: 2, kind: "move" }), true);
  controller.clear();
  assert.equal(controller.isVisible(), false);
  assert.equal(created[0].sent.at(-1).payload, null);

  controller.annotate({ x: 3, y: 4, kind: "click" });
  controller.dispose();
  assert.equal(created[0].destroyed(), true);
  assert.equal(controller.annotate({ x: 5, y: 6, kind: "click" }), false);
  assert.equal(created.length, 1);
});

test("overlay bounds and action annotation helpers", () => {
  assert.deepEqual(
    computeVirtualDesktopBounds([
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 200, width: 1280, height: 1024 },
    ]),
    { x: 0, y: 0, width: 3200, height: 1224 },
  );
  assert.equal(computeVirtualDesktopBounds([]), null);
  assert.deepEqual(
    toOverlayPoint(-10, 20, { x: -1920, y: -100, width: 3840, height: 1200 }),
    { x: 1910, y: 120 },
  );
  assert.deepEqual(computerActionAnnotation({ action: "move", x: 5, y: 6 }), {
    x: 5,
    y: 6,
    kind: "move",
  });
  assert.deepEqual(
    computerActionAnnotation({
      action: "click",
      x: 7,
      y: 8,
      button: "right",
      count: 2,
    }),
    { x: 7, y: 8, kind: "click", label: "right ×2" },
  );
  assert.deepEqual(
    computerActionAnnotation({
      action: "drag",
      fromX: 1,
      fromY: 2,
      toX: 30,
      toY: 40,
    }),
    { x: 1, y: 2, kind: "drag" },
  );
  assert.deepEqual(
    computerActionAnnotation({ action: "scroll", x: 9, y: 10, deltaY: -3 }),
    { x: 9, y: 10, kind: "scroll", label: "-3" },
  );
  assert.equal(computerActionAnnotation({ action: "type", text: "x" }), null);
  assert.equal(computerActionAnnotation({ action: "click" }), null);
});

test("ComputerUseManager annotates before input actions and clears on emergency stop", async () => {
  const events = [];
  const overlayCalls = [];
  const settingsCalls = [];
  const overlay = {
    annotate(annotation) {
      overlayCalls.push(["annotate", annotation]);
      events.push(`overlay:${annotation.kind}`);
      return true;
    },
    clear() {
      overlayCalls.push(["clear"]);
      events.push("overlay:clear");
    },
    dispose() {
      overlayCalls.push(["dispose"]);
    },
  };
  const helper = {
    isRunning: () => true,
    stop() {},
    request(request) {
      events.push(`helper:${request.action}`);
      return Promise.resolve({ ok: true });
    },
  };
  const manager = new ComputerUseManager({
    platform: "win32",
    createHelper: () => helper,
    overlay,
    onSettingsApplied: (settings) => settingsCalls.push(settings),
  });
  manager.applySettings({ enabled: true, overlay: true, liveView: true });
  assert.equal(settingsCalls.at(-1).liveView, true);
  await manager.execute({ action: "move", x: 10, y: 20 });
  assert.deepEqual(events.slice(0, 2), ["overlay:move", "helper:move"]);
  await manager.execute({ action: "type", text: "abc" });
  assert.equal(events.at(-1), "helper:type");
  assert.equal(
    overlayCalls.filter(([name]) => name === "annotate").length,
    1,
  );

  manager.applySettings({ enabled: true, overlay: false, liveView: true });
  assert.ok(overlayCalls.some(([name]) => name === "clear"));
  await manager.execute({ action: "click", x: 1, y: 2 });
  assert.equal(
    overlayCalls.filter(([name]) => name === "annotate").length,
    1,
    "overlay setting disables IPC annotations",
  );

  manager.applySettings({ enabled: true, overlay: true, liveView: true });
  await manager.execute({ action: "click", x: 3, y: 4 });
  assert.equal(overlayCalls.at(-1)[0], "annotate");
  const clearBefore = overlayCalls.filter(([name]) => name === "clear").length;
  await manager.emergencyStop();
  assert.ok(
    overlayCalls.filter(([name]) => name === "clear").length > clearBefore,
  );
  assert.equal(manager.getSettings().enabled, false);
  assert.equal(settingsCalls.at(-1).enabled, false);
  manager.dispose();
  assert.ok(overlayCalls.some(([name]) => name === "dispose"));
});

test("overlay resources and preload channel are declared", async () => {
  const [html, js, preload, protocol, windowSource] = await Promise.all([
    readFile(new URL("../resources/cua/overlay.html", import.meta.url), "utf8"),
    readFile(new URL("../resources/cua/overlay.js", import.meta.url), "utf8"),
    readFile(new URL("../electron/preload/overlay.ts", import.meta.url), "utf8"),
    readFile(
      new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../electron/main/computer-use/overlay-window.ts", import.meta.url),
      "utf8",
    ),
  ]);
  assert.match(html, /id="overlay"/);
  assert.match(js, /piComputerOverlay/);
  assert.match(js, /requestAnimationFrame/);
  assert.match(preload, /"pi-desktop\/computer-overlay\/event"/);
  assert.match(protocol, /computerOverlay: "pi-desktop\/computer-overlay\/event"/);
  assert.match(windowSource, /transparent: true/);
  assert.match(windowSource, /alwaysOnTop: true/);
  assert.match(windowSource, /focusable: false/);
  assert.match(windowSource, /setIgnoreMouseEvents\(true\)/);
  assert.match(windowSource, /skipTaskbar: true/);
  assert.match(windowSource, /showInactive/);
});

test("captureScreenshot reuses the helper screenshot path for live frames", async () => {
  const { mkdtemp, unlink, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "pi-live-capture-"));
  const tempPath = join(directory, "shot.png");
  await writeFile(tempPath, Buffer.from([1, 2, 3]));
  const manager = new ComputerUseManager({
    platform: "win32",
    createHelper: () => ({
      isRunning: () => true,
      stop() {},
      request() {
        return Promise.resolve({
          tempPath,
          width: 1920,
          height: 1080,
          originX: -100,
          originY: 5,
          display: "all",
        });
      },
    }),
  });
  try {
    await assert.rejects(
      () => manager.captureScreenshot("all"),
      (error) => error.code === "CAPABILITY_UNAVAILABLE",
    );
    manager.applySettings({ enabled: true });
    const screenshot = await manager.captureScreenshot("all");
    assert.equal(screenshot.pngBase64, Buffer.from([1, 2, 3]).toString("base64"));
    assert.equal(screenshot.width, 1920);
    assert.equal(screenshot.height, 1080);
    assert.equal(screenshot.originX, -100);
    assert.equal(screenshot.originY, 5);
  } finally {
    manager.dispose();
    await unlink(tempPath).catch(() => undefined);
  }
});
