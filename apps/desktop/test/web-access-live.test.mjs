import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { WebAccessLiveService } = await import(
  "../electron/main/web-access/live/service.ts"
);
const { WebAccessRequestHandler } = await import(
  "../electron/main/web-access/server.ts"
);
const { DirectLiveEventChannel } = await import(
  "../electron/main/web-access/live/direct-events.ts"
);
const { handleRelayRequestFrame } = await import(
  "../electron/main/web-access/relay-request.ts"
);
const { WebAccessManager } = await import(
  "../electron/main/web-access/manager.ts"
);
const { WEB_ACCESS_TOKEN_FILE } = await import(
  "../electron/main/web-access/token-store.ts"
);
const { WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES } = await import(
  "../../../packages/shared/src/web-access-live.ts"
);

async function flush() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function createScheduler() {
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
    async fireNext() {
      const first = [...timers.entries()][0];
      if (!first) return false;
      timers.delete(first[0]);
      first[1].handler();
      await flush();
      return true;
    },
  };
}

function makeService(overrides = {}) {
  const scheduler = overrides.scheduler ?? createScheduler();
  const captures = [];
  const encoded = [];
  const sent = [];
  const capture =
    overrides.capture ??
    (async (display) => {
      captures.push(display);
      return {
        pngBase64: "png-data",
        width: 1920,
        height: 1080,
        originX: -100,
        originY: 20,
      };
    });
  const encodeJpeg =
    overrides.encodeJpeg ??
    ((_png, options) => {
      encoded.push(options);
      return {
        data: "jpeg-data",
        width: options.maxWidth,
        height: Math.round(options.maxWidth * 0.5),
      };
    });
  const sendEvent =
    overrides.sendEvent ??
    ((connectionId, event) => {
      sent.push({ connectionId, event });
    });
  let sequence = 0;
  const service = new WebAccessLiveService({
    capture,
    encodeJpeg,
    sendEvent,
    cancelSend: overrides.cancelSend,
    isAllowed: overrides.isAllowed,
    now: () => 123_456,
    randomId: () => `stream-${++sequence}`,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    maxFrameBase64Bytes: overrides.maxFrameBase64Bytes,
  });
  return { service, scheduler, captures, encoded, sent };
}

test("live routes reuse auth and pass the authenticated connection id", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-live-route-"));
  const calls = [];
  const live = {
    subscribe(connectionId, params) {
      calls.push({ kind: "subscribe", connectionId, params });
      return { streamId: "stream-1" };
    },
    unsubscribe(connectionId, streamId) {
      calls.push({ kind: "unsubscribe", connectionId, streamId });
    },
    poll(connectionId, waitMs) {
      calls.push({ kind: "poll", connectionId, waitMs });
      return Promise.resolve({
        type: "live.annotate",
        x: 1,
        y: 2,
        kind: "click",
      });
    },
  };
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async () => ({}),
    live,
  });
  try {
    const token = await handler.ensureToken();
    const body = JSON.stringify({ display: "all", fps: 2 });
    const unauthorized = await handler.handle({
      method: "POST",
      url: "/api/live/subscribe",
      headers: {
        "content-type": "application/json",
        "x-pi-web-client": "direct:client-12345678",
      },
      body,
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(calls.length, 0);

    const authorized = await handler.handle({
      method: "POST",
      url: "/api/live/subscribe",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-pi-web-client": "direct:client-12345678",
      },
      body,
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(JSON.parse(authorized.body), { streamId: "stream-1" });
    assert.deepEqual(calls[0], {
      kind: "subscribe",
      connectionId: "direct:client-12345678",
      params: { display: "all", fps: 2 },
    });

    const missingConnection = await handler.handle({
      method: "POST",
      url: "/api/live/subscribe",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(missingConnection.status, 400);
    assert.equal(JSON.parse(missingConnection.body).code, "INVALID_PARAMS");

    const unsubscribed = await handler.handle({
      method: "POST",
      url: "/api/live/unsubscribe",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-pi-web-client": "direct:client-12345678",
      },
      body: JSON.stringify({ streamId: "stream-1" }),
    });
    assert.equal(unsubscribed.status, 200);
    assert.deepEqual(calls[1], {
      kind: "unsubscribe",
      connectionId: "direct:client-12345678",
      streamId: "stream-1",
    });

    const events = await handler.handle({
      method: "GET",
      url: "/api/live/events?waitMs=120",
      headers: {
        authorization: `Bearer ${token}`,
        "x-pi-web-client": "direct:client-12345678",
      },
    });
    assert.equal(events.status, 200);
    assert.deepEqual(JSON.parse(events.body), {
      event: { type: "live.annotate", x: 1, y: 2, kind: "click" },
    });
    assert.deepEqual(calls[2], {
      kind: "poll",
      connectionId: "direct:client-12345678",
      waitMs: 120,
    });

    const relayed = await handler.handle({
      method: "GET",
      url: "/api/live/events",
      headers: { authorization: `Bearer ${token}` },
      connectionId: "relay-client-1",
    });
    assert.equal(relayed.status, 400);

    // Relay/P2P frames supply the worker-authenticated client id directly.
    const sent = [];
    await handleRelayRequestFrame(
      handler,
      {
        id: 9,
        type: "req",
        method: "POST",
        path: "/api/live/subscribe",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: { fps: 5 },
      },
      (frame) => sent.push(frame),
      "relay-client-9",
    );
    assert.equal(calls.at(-1).kind, "subscribe");
    assert.equal(calls.at(-1).connectionId, "relay-client-9");
    assert.equal(sent.at(-1).type, "res");
    assert.equal(sent.at(-1).status, 200);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("direct live events poll through the route only for the subscribing connection", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-live-direct-"));
  const scheduler = createScheduler();
  const channel = new DirectLiveEventChannel();
  const frames = [];
  const service = new WebAccessLiveService({
    capture: async () => ({
      pngBase64: "png",
      width: 100,
      height: 50,
      originX: -10,
      originY: 0,
    }),
    encodeJpeg: (_png, options) => ({
      data: "jpeg",
      width: options.maxWidth,
      height: 25,
    }),
    sendEvent: (connectionId, event) => {
      frames.push({ connectionId, event });
      return channel.send(connectionId, event);
    },
    cancelSend: (connectionId, streamId) =>
      channel.cancel(connectionId, streamId),
    now: () => 777,
    randomId: () => "stream-direct",
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
  });
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async () => ({}),
    live: {
      subscribe: (connectionId, params) =>
        service.subscribe(connectionId, params),
      unsubscribe: (connectionId, streamId) =>
        service.unsubscribe(connectionId, streamId),
      poll: (connectionId, waitMs) => channel.poll(connectionId, waitMs),
    },
  });
  try {
    const token = await handler.ensureToken();
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-pi-web-client": "direct:client-a",
    };
    const subscribe = await handler.handle({
      method: "POST",
      url: "/api/live/subscribe",
      headers: authHeaders,
      body: JSON.stringify({ display: "all", fps: 2 }),
    });
    assert.equal(subscribe.status, 200);
    assert.deepEqual(JSON.parse(subscribe.body), {
      streamId: "stream-direct",
    });
    await flush();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].connectionId, "direct:client-a");

    const poll = await handler.handle({
      method: "GET",
      url: "/api/live/events?waitMs=20",
      headers: {
        authorization: `Bearer ${token}`,
        "x-pi-web-client": "direct:client-a",
      },
    });
    assert.equal(poll.status, 200);
    const polled = JSON.parse(poll.body).event;
    assert.equal(polled.type, "live.frame");
    assert.equal(polled.streamId, "stream-direct");
    assert.equal(polled.sourceWidth, 100);
    assert.equal(polled.sourceHeight, 50);
    assert.equal(polled.originX, -10);

    // A different authenticated connection cannot read the queued stream.
    const other = await handler.handle({
      method: "GET",
      url: "/api/live/events?waitMs=20",
      headers: {
        authorization: `Bearer ${token}`,
        "x-pi-web-client": "direct:client-b",
      },
    });
    assert.equal(other.status, 200);
    assert.equal(JSON.parse(other.body).event, null);

    const unsubscribe = await handler.handle({
      method: "POST",
      url: "/api/live/unsubscribe",
      headers: authHeaders,
      body: JSON.stringify({ streamId: "stream-direct" }),
    });
    assert.equal(unsubscribe.status, 200);
    assert.equal(service.subscriberCount(), 0);
    assert.deepEqual(scheduler.pending(), []);
  } finally {
    service.stopAll();
    await rm(dataDir, { recursive: true, force: true });
  }
});

async function findFreePort() {
  const probe = createNetServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("WebAccessManager serves live subscribe and direct event polling over HTTP", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-live-manager-"));
  const port = await findFreePort();
  let allowed = true;
  const captures = [];
  const manager = new WebAccessManager({
    dataDir,
    call: async () => ({ sessions: [] }),
  });
  manager.configureLive({
    capture: async (display) => {
      captures.push(display);
      return {
        pngBase64: "png",
        width: 160,
        height: 90,
        originX: -10,
        originY: 5,
      };
    },
    encodeJpeg: (_png, options) => ({
      data: "anBn",
      width: options.maxWidth,
      height: 45,
    }),
    isAllowed: () => allowed,
  });
  t.after(async () => {
    await manager.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  await manager.applySettings({
    webAccess: { enabled: true, port, lan: false },
  });
  const token = JSON.parse(
    await readFile(join(dataDir, WEB_ACCESS_TOKEN_FILE), "utf8"),
  ).token;
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "x-pi-web-client": "direct:manager-live-client",
  };
  const subscribe = await fetch(`${base}/api/live/subscribe`, {
    method: "POST",
    headers,
    body: JSON.stringify({ display: "all", fps: 2, quality: 50, maxWidth: 960 }),
  });
  assert.equal(subscribe.status, 200);
  const { streamId } = await subscribe.json();
  assert.match(streamId, /^live-/);
  assert.deepEqual(captures, ["all"]);

  const events = await fetch(
    `${base}/api/live/events?waitMs=1000`,
    { headers: { authorization: `Bearer ${token}`, "x-pi-web-client": "direct:manager-live-client" } },
  );
  assert.equal(events.status, 200);
  const { event } = await events.json();
  assert.equal(event.type, "live.frame");
  assert.equal(event.streamId, streamId);
  assert.equal(event.data, "anBn");
  assert.equal(event.width, 960);
  assert.equal(event.height, 45);
  assert.equal(event.sourceWidth, 160);
  assert.equal(event.originX, -10);

  const unsubscribed = await fetch(`${base}/api/live/unsubscribe`, {
    method: "POST",
    headers,
    body: JSON.stringify({ streamId }),
  });
  assert.equal(unsubscribed.status, 200);
  assert.equal(captures.length, 1);

  allowed = false;
  manager.syncLiveAvailability();
  const disabled = await fetch(`${base}/api/live/subscribe`, {
    method: "POST",
    headers,
    body: JSON.stringify({ display: "all" }),
  });
  assert.equal(disabled.status, 403);
  assert.equal((await disabled.json()).code, "CAPABILITY_UNAVAILABLE");
});

test("live subscription disables without permission, clamps params, and stops after unsubscribe", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-live-disabled-"));
  let allowed = false;
  const liveService = new WebAccessLiveService({
    capture: async () => ({ pngBase64: "png" }),
    encodeJpeg: () => ({ data: "jpeg", width: 10, height: 10 }),
    sendEvent: () => undefined,
    isAllowed: () => allowed,
  });
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async () => ({}),
    live: {
      subscribe: (connectionId, params) =>
        liveService.subscribe(connectionId, params),
      unsubscribe: (connectionId, streamId) =>
        liveService.unsubscribe(connectionId, streamId),
      poll: () => Promise.resolve(null),
    },
  });
  try {
    const token = await handler.ensureToken();
    const disabled = await handler.handle({
      method: "POST",
      url: "/api/live/subscribe",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-pi-web-client": "direct:client-disabled",
      },
      body: "{}",
    });
    assert.equal(disabled.status, 403);
    assert.equal(JSON.parse(disabled.body).code, "CAPABILITY_UNAVAILABLE");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }

  const { service, scheduler, captures, encoded, sent } = makeService();
  const clamped = service.subscribe("direct:client-clamp", {
    display: 1,
    fps: 99,
    quality: 100,
    maxWidth: 4000,
  });
  assert.equal(clamped.streamId, "stream-1");
  await flush();
  assert.deepEqual(captures, [1]);
  assert.deepEqual(encoded.at(-1), { maxWidth: 1280, quality: 80 });
  assert.deepEqual(scheduler.pending(), [200]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].connectionId, "direct:client-clamp");
  assert.equal(sent[0].event.type, "live.frame");
  assert.equal(sent[0].event.streamId, "stream-1");
  assert.equal(sent[0].event.seq, 1);
  assert.equal(sent[0].event.mime, "image/jpeg");
  assert.equal(sent[0].event.width, 1280);
  assert.equal(sent[0].event.originX, -100);
  assert.equal(sent[0].event.originY, 20);

  // Unsubscribing clears the timer; foreign subscriptions cannot stop it.
  assert.equal(service.unsubscribe("direct:client-other", "stream-1"), false);
  assert.equal(service.unsubscribe("direct:client-clamp", "stream-1"), true);
  assert.deepEqual(scheduler.pending(), []);
  assert.equal(await scheduler.fireNext(), false);
  await flush();
  assert.equal(captures.length, 1);
});

test("no subscribers means no capture, and unsubscribe stops capture", async () => {
  const { service, scheduler, captures } = makeService();
  assert.equal(captures.length, 0);
  assert.deepEqual(scheduler.pending(), []);
  assert.equal(service.subscriberCount(), 0);

  const first = service.subscribe("direct:client-a", { fps: 2 });
  await flush();
  assert.equal(captures.length, 1);
  assert.deepEqual(scheduler.pending(), [500]);

  service.unsubscribe("direct:client-a", first.streamId);
  assert.deepEqual(scheduler.pending(), []);
  await scheduler.fireNext();
  assert.equal(captures.length, 1);

  const second = service.subscribe("direct:client-a", { fps: 1 });
  await flush();
  assert.equal(captures.length, 2);
  await scheduler.fireNext();
  assert.equal(captures.length, 3);
  service.unsubscribe("direct:client-a", second.streamId);
  await scheduler.fireNext();
  assert.equal(captures.length, 3);
});

test("slow clients drop queued frames and receive only the latest frame", async () => {
  const sent = [];
  const releases = [];
  const { service, scheduler } = makeService({
    sendEvent: (_connectionId, event) => {
      sent.push(event);
      return new Promise((resolve) => releases.push(resolve));
    },
  });
  service.subscribe("direct:client-slow", { fps: 5 });
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].seq, 1);
  assert.equal(releases.length, 1);

  await scheduler.fireNext(); // frame 2 waits behind the slow send
  await scheduler.fireNext(); // frame 3 replaces frame 2
  assert.equal(sent.length, 1, "must not queue overlapping sends");

  releases[0]();
  await flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].seq, 3, "only the newest frame is delivered");
  assert.equal(sent[1].dropped, 2);
  releases[1]();
  await flush();
});

test("oversized base64 frames re-encode smaller and are dropped after retries", async () => {
  assert.equal(WEB_ACCESS_LIVE_MAX_FRAME_BASE64_BYTES, 200 * 1024);
  const oversize = "A".repeat(200 * 1024 + 1);
  const calls = [];
  const { service, scheduler, sent } = makeService({
    encodeJpeg: (_png, options) => {
      calls.push(options);
      if (calls.length === 1) {
        return { data: oversize, width: options.maxWidth, height: 100 };
      }
      return {
        data: "small",
        width: options.maxWidth,
        height: 50,
      };
    },
  });
  service.subscribe("direct:client-1", { fps: 2 });
  await flush();
  assert.deepEqual(
    calls.map((entry) => entry.quality),
    [50, 35],
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.data, "small");
  assert.equal(sent[0].event.dropped, 0);
  service.stopAll();

  let dropAgain = true;
  let secondCalls = 0;
  const dropped = makeService({
    encodeJpeg: (_png, options) => {
      secondCalls += 1;
      return {
        data: dropAgain ? oversize : "small",
        width: options.maxWidth,
        height: 50,
      };
    },
  });
  dropped.service.subscribe("direct:client-2", { fps: 2 });
  await flush();
  assert.equal(dropped.sent.length, 0);
  assert.ok(secondCalls > 1);
  const callsAfterDrop = secondCalls;
  dropAgain = false;
  await dropped.scheduler.fireNext();
  assert.ok(secondCalls > callsAfterDrop);
  assert.equal(dropped.sent.length, 1);
  assert.equal(dropped.sent[0].event.seq, 2);
  assert.equal(dropped.sent[0].event.dropped, 1);
  dropped.service.stopAll();

  // Width reduction takes over once quality reaches its minimum.
  const widths = [];
  const widthService = makeService({
    encodeJpeg: (_png, options) => {
      widths.push(options.maxWidth);
      return {
        data: widths.length < 3 ? oversize : "small",
        width: options.maxWidth,
        height: 50,
      };
    },
  });
  widthService.service.subscribe("direct:client-3", {
    fps: 2,
    quality: 30,
    maxWidth: 960,
  });
  await flush();
  assert.deepEqual(widths, [960, 720, 540]);
  assert.equal(widthService.sent.length, 1);
  widthService.service.stopAll();
});

test("live frames and annotations are scoped to the subscribing connection", async () => {
  const sent = [];
  const { service, scheduler } = makeService({
    sendEvent: (connectionId, event) => {
      sent.push({ connectionId, event });
    },
  });
  service.subscribe("direct:client-a", { fps: 5 });
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].connectionId, "direct:client-a");

  service.subscribe("direct:client-b", { fps: 5 });
  await flush();
  assert.deepEqual(
    sent.slice(-2).map((entry) => entry.connectionId).sort(),
    ["direct:client-a", "direct:client-b"],
  );

  sent.length = 0;
  service.broadcastAnnotation({ x: 10, y: 20, kind: "click", label: "left" });
  assert.deepEqual(
    sent.map((entry) => entry.connectionId).sort(),
    ["direct:client-a", "direct:client-b"],
  );
  assert.equal(sent[0].event.type, "live.annotate");

  service.dropConnection("direct:client-a");
  sent.length = 0;
  await scheduler.fireNext();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].connectionId, "direct:client-b");
  service.stopAll();
  assert.equal(service.subscriberCount(), 0);
});
