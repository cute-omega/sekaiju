import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [source, html, css] = await Promise.all([
  readFile(new URL("../resources/web-access/app.js", import.meta.url), "utf8"),
  readFile(new URL("../resources/web-access/index.html", import.meta.url), "utf8"),
  readFile(new URL("../resources/web-access/app.css", import.meta.url), "utf8"),
]);

function loadApp(overrides = {}) {
  const context = {
    navigator: { language: "en", languages: ["en"] },
    window: {
      location: { search: "", protocol: "https:", host: "relay.example.test" },
      localStorage: makeStorage(),
    },
    URL,
    URLSearchParams,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    console,
    ...overrides,
  };
  context.globalThis = context;
  context.window = { ...context.window, ...(overrides.window ?? {}) };
  vm.runInNewContext(source, context, { filename: "web-access-app.js" });
  return {
    transports: context.PiWebAccessTransports,
    live: context.PiWebAccessLive,
  };
}

function makeStorage() {
  const entries = new Map();
  return {
    getItem: (key) => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: (key) => entries.delete(key),
  };
}

function makeCanvas() {
  const calls = [];
  const ctx = {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "",
    clearRect(...args) {
      calls.push(["clearRect", ...args]);
    },
    drawImage(...args) {
      calls.push(["drawImage", ...args]);
    },
    save() {},
    restore() {},
    beginPath() {},
    arc(x, y, radius) {
      calls.push(["arc", x, y, radius]);
    },
    stroke() {},
    moveTo() {},
    lineTo() {},
    fillRect(...args) {
      calls.push(["fillRect", ...args]);
    },
    fillText(text, x, y) {
      calls.push(["fillText", text, x, y]);
    },
    measureText(text) {
      return { width: text.length * 7 };
    },
  };
  return {
    width: 0,
    height: 0,
    calls,
    getContext(kind) {
      return kind === "2d" ? ctx : null;
    },
  };
}

class FakeImage {
  constructor() {
    this._src = "";
    this.onload = null;
    this.onerror = null;
  }
  set src(value) {
    this._src = value;
    if (this.onload) this.onload();
  }
  get src() {
    return this._src;
  }
}

test("live annotation coordinates convert virtual desktop points to canvas pixels", () => {
  const { live } = loadApp();
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        live.liveAnnotationCanvasPoint(
          { x: -960, y: 270 },
          {
            width: 960,
            height: 540,
            sourceWidth: 3840,
            sourceHeight: 1080,
            originX: -1920,
            originY: 0,
          },
          960,
          540,
        ),
      ),
    ),
    { x: 240, y: 135 },
  );
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        live.liveAnnotationCanvasPoint(
          { x: 480, y: 270 },
          { width: 960, height: 540 },
          1920,
          1080,
        ),
      ),
    ),
    { x: 960, y: 540 },
  );
  assert.equal(live.liveAnnotationCanvasPoint({ x: 1, y: 2 }, null, 10, 10), null);
});

test("web canvas draws the JPEG frame and overlays mapped annotations", () => {
  const { live } = loadApp();
  const canvas = makeCanvas();
  const image = { tag: "frame-image" };
  const frame = {
    type: "live.frame",
    streamId: "live-1",
    seq: 3,
    mime: "image/jpeg",
    width: 400,
    height: 200,
    sourceWidth: 800,
    sourceHeight: 400,
    originX: -100,
    originY: 0,
    data: "AAAA",
    ts: 10,
    dropped: 1,
  };
  live.drawLiveFrame(canvas, image, frame, [
    { type: "live.annotate", x: 100, y: 100, kind: "click", label: "left" },
  ]);
  assert.equal(canvas.width, 400);
  assert.equal(canvas.height, 200);
  const drawImage = canvas.calls.find(([name]) => name === "drawImage");
  assert.deepEqual(drawImage, ["drawImage", image, 0, 0, 400, 200]);
  // (100 - -100) / 800 * 400 = 100; 100 / 400 * 200 = 50
  const arcs = canvas.calls.filter(([name]) => name === "arc");
  assert.ok(arcs.length >= 1);
  assert.equal(arcs[0][1], 100);
  assert.equal(arcs[0][2], 50);
  const text = canvas.calls.find(([name]) => name === "fillText");
  assert.equal(text[1], "left");
  assert.ok(text[2] > 100);
});

test("live panel opens with subscribe, draws frames/annotations, and unsubscribes on close", async () => {
  const { live } = loadApp();
  const canvas = makeCanvas();
  const requests = [];
  let eventListener = null;
  const statuses = [];
  const transport = {
    kind: "direct",
    onEvent(listener) {
      eventListener = listener;
      return () => {
        if (eventListener === listener) eventListener = null;
      };
    },
    request(method, path, body) {
      requests.push({ method, path, body });
      if (path === "/api/live/subscribe") {
        return Promise.resolve({ streamId: "live-42" });
      }
      return Promise.resolve({ ok: true });
    },
  };
  let now = 1000;
  const controller = live.createLivePanelController({
    transport,
    canvas,
    ImageImpl: FakeImage,
    now: () => now,
    onStatus: (status) => statuses.push({ ...status }),
  });

  await controller.open();
  assert.equal(controller.isOpen(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0])), {
    method: "POST",
    path: "/api/live/subscribe",
    body: { display: "all", fps: 2, quality: 50, maxWidth: 960 },
  });
  assert.equal(typeof eventListener, "function");
  assert.equal(statuses.at(-1).status, "live");
  assert.equal(statuses.at(-1).streamId, "live-42");

  eventListener({
    type: "live.frame",
    streamId: "live-42",
    seq: 1,
    mime: "image/jpeg",
    width: 8,
    height: 4,
    sourceWidth: 16,
    sourceHeight: 8,
    originX: 0,
    originY: 0,
    data: "ZmFrZQ==",
    ts: now,
    dropped: 2,
  });
  assert.equal(canvas.width, 8);
  assert.equal(canvas.height, 4);
  assert.equal(statuses.at(-1).frameCount, 1);
  assert.equal(statuses.at(-1).dropped, 2);
  assert.equal(statuses.at(-1).fps, 1);
  assert.equal(statuses.at(-1).lastFrameAt, 1000);

  eventListener({
    type: "live.annotate",
    x: 4,
    y: 2,
    kind: "click",
    label: "left",
  });
  const text = canvas.calls.filter(([name]) => name === "fillText").at(-1);
  assert.equal(text[1], "left");

  // Frames for another stream id are ignored.
  const frameCount = statuses.at(-1).frameCount;
  eventListener({
    type: "live.frame",
    streamId: "other-stream",
    seq: 1,
    width: 1,
    height: 1,
    data: "AA==",
  });
  assert.equal(statuses.at(-1).frameCount, frameCount);

  await controller.close();
  assert.equal(controller.isOpen(), false);
  assert.equal(eventListener, null);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[1])), {
    method: "POST",
    path: "/api/live/unsubscribe",
    body: { streamId: "live-42" },
  });
  assert.equal(statuses.at(-1).status, "closed");
});

test("direct and relay transports deliver live event frames to listeners", async () => {
  const { transports } = loadApp();
  let pollHeaders = null;
  const direct = transports.createDirectTransport({
    urlToken: "direct-token",
    fetchImpl: async (url, init) => {
      if (url.startsWith("/api/live/events")) {
        pollHeaders = init.headers;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              event: { type: "live.annotate", x: 1, y: 2, kind: "click" },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      };
    },
  });
  const received = [];
  const unsubscribe = direct.onEvent((event) => {
    received.push(event);
    unsubscribe();
    direct.close();
  });
  const deadline = Date.now() + 1000;
  while (received.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(received.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(received[0])), {
    type: "live.annotate",
    x: 1,
    y: 2,
    kind: "click",
  });
  assert.match(pollHeaders["X-PI-Web-Client"], /^direct:/);
  assert.equal(pollHeaders.Authorization, "Bearer direct-token");
  direct.close();

  class FakeWebSocket {
    static instances = [];
    constructor() {
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }
    addEventListener(type, handler) {
      const list = this.listeners.get(type) || [];
      list.push(handler);
      this.listeners.set(type, list);
    }
    emit(type, event) {
      for (const handler of [...(this.listeners.get(type) || [])]) {
        handler(event);
      }
    }
    open() {
      this.readyState = 1;
      this.emit("open", {});
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
      this.emit("close", {});
    }
    message(frame) {
      this.emit("message", { data: JSON.stringify(frame) });
    }
  }
  const relay = transports.createRelayTransport({
    room: "room-1",
    clientToken: "client-token",
    WebSocketImpl: FakeWebSocket,
    location: { protocol: "https:", host: "relay.example.test" },
  });
  const socket = FakeWebSocket.instances.at(-1);
  socket.open();
  socket.message({
    v: 1,
    id: 0,
    type: "event",
    event: "grant",
    token: "access-token",
  });
  const relayEvents = [];
  const offRelay = relay.onEvent((event) => relayEvents.push(event));
  socket.message({
    v: 1,
    id: 0,
    type: "event",
    event: "live.annotate",
    x: 5,
    y: 6,
    kind: "move",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(relayEvents)), [
    { type: "live.annotate", x: 5, y: 6, kind: "move" },
  ]);
  offRelay();
  relay.close();
});

test("live panel markup and styles are present", () => {
  assert.match(html, /id="live-panel"/);
  assert.match(html, /id="live-canvas"/);
  assert.match(html, /id="live-panel-stats"/);
  assert.match(html, /class="workspace"/);
  assert.match(css, /\.live-panel\s*\{/);
  assert.match(css, /\.live-canvas\s*\{/);
  assert.doesNotMatch(source, /sessionStorage/);
});
