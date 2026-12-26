import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(
  new URL("../resources/web-access/app.js", import.meta.url),
  "utf8",
);

function loadTransportApi(overrides = {}) {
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
  return { api: context.PiWebAccessTransports, context };
}

function makeStorage() {
  const entries = new Map();
  return {
    getItem(key) {
      return entries.has(key) ? entries.get(key) : null;
    },
    setItem(key, value) {
      entries.set(key, String(value));
    },
    removeItem(key) {
      entries.delete(key);
    },
    entries,
  };
}

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  emit(type, event = {}) {
    for (const handler of [...(this.listeners.get(type) || [])]) {
      handler(event);
    }
  }

  open() {
    this.readyState = 1;
    this.emit("open", {});
  }

  message(frame) {
    this.emit("message", { data: JSON.stringify(frame) });
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed = true;
    this.emit("close", { code: 1000, reason: "" });
  }
}
FakeWebSocket.instances = [];

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body === undefined ? "" : JSON.stringify(body);
    },
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("direct and relay transports expose the same request/subscribe interface and status labels", () => {
  const { api } = loadTransportApi();
  const direct = api.createDirectTransport({
    urlToken: "direct-token",
    fetchImpl: async () => response(200, { sessions: [] }),
  });
  FakeWebSocket.instances = [];
  const relay = api.createRelayTransport({
    room: "room-1",
    clientToken: "client-token",
    WebSocketImpl: FakeWebSocket,
    location: { protocol: "https:", host: "relay.example.test" },
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
  });
  for (const transport of [direct, relay]) {
    assert.equal(typeof transport.request, "function");
    assert.equal(typeof transport.subscribe, "function");
    const statuses = [];
    const unsubscribe = transport.subscribe((status) => statuses.push(status));
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].kind, transport.kind);
    unsubscribe();
  }
  assert.equal(direct.kind, "direct");
  assert.equal(relay.kind, "relay");
  assert.equal(api.TRANSPORT_KINDS.P2P, "p2p");
  assert.equal(api.transportKindLabel("direct", "en"), "Direct");
  assert.equal(api.transportKindLabel("relay", "en"), "Relay");
  assert.equal(api.transportKindLabel("p2p", "en"), "P2P");
  assert.equal(api.transportKindLabel("relay", "zh"), "中继");

  assert.deepEqual(
    plain(
      api.formatTransportStatus(
        { kind: "p2p", state: "connecting", reason: null },
        "en",
      ),
    ),
    {
      kind: "p2p",
      state: "connecting",
      label: "P2P",
      stateLabel: "Connecting…",
      reason: null,
    },
  );
  const relayStatus = api.formatTransportStatus(
    { kind: "relay", state: "connected", reason: null },
    "zh",
  );
  assert.equal(relayStatus.label, "中继");
  assert.equal(relayStatus.stateLabel, "已连接");

  direct.close();
  relay.close();
});

test("direct transport sends bearer-auth same-origin fetches and preserves API errors", async () => {
  const calls = [];
  const replies = [
    response(200, { sessions: [{ id: "s1" }] }),
    response(409, {
      error: "managed directory drifted",
      code: "STATE_CONFLICT",
      conflict: { paths: ["a.txt"] },
    }),
  ];
  const { api } = loadTransportApi();
  const transport = api.createDirectTransport({
    urlToken: "direct-token",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return replies.shift();
    },
  });
  const result = await transport.request("GET", "/api/sessions");
  assert.deepEqual(plain(result), { sessions: [{ id: "s1" }] });
  assert.equal(calls[0].url, "/api/sessions");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.headers.Authorization, "Bearer direct-token");
  assert.equal(calls[0].init.headers["Content-Type"], undefined);
  assert.equal(calls[0].init.body, undefined);

  await assert.rejects(
    () =>
      transport.request("POST", "/api/states/switch", {
        sessionId: "s1",
        stateId: "st2",
        confirm: true,
      }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "STATE_CONFLICT");
      assert.equal(error.message, "managed directory drifted");
      assert.deepEqual(plain(error.conflict), { paths: ["a.txt"] });
      return true;
    },
  );
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.headers["Content-Type"], "application/json");
  assert.equal(
    calls[1].init.body,
    JSON.stringify({ sessionId: "s1", stateId: "st2", confirm: true }),
  );
});

test("relay transport sends versioned frames with auto-increment ids after receiving the grant", async () => {
  FakeWebSocket.instances = [];
  const { api } = loadTransportApi();
  const transport = api.createRelayTransport({
    room: "room-7",
    clientToken: "relay-client-token",
    WebSocketImpl: FakeWebSocket,
    location: { protocol: "https:", host: "relay.example.test" },
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
  });
  const socket = FakeWebSocket.instances[0];
  assert.equal(
    socket.url,
    "wss://relay.example.test/ws?role=client&room=room-7&token=relay-client-token",
  );
  const statuses = [];
  const unsubscribe = transport.subscribe((status) => statuses.push(status));
  assert.equal(statuses[0].state, "connecting");
  socket.open();
  assert.equal(statuses.at(-1).state, "connected");

  const pending = transport.request("GET", "/api/sessions");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(socket.sent.length, 0);

  socket.message({
    v: 1,
    id: 0,
    type: "event",
    event: "grant",
    token: "access-token",
    stunUrls: ["stun:stun.example.test:3478"],
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(plain(transport.getStunUrls()), [
    "stun:stun.example.test:3478",
  ]);
  assert.equal(socket.sent.length, 1);
  assert.deepEqual(plain(socket.sent[0]), {
    v: 1,
    id: 1,
    type: "req",
    method: "GET",
    path: "/api/sessions",
    headers: { Authorization: "Bearer access-token" },
  });
  socket.message({
    v: 1,
    id: 1,
    type: "res",
    status: 200,
    body: { sessions: [{ id: "s1" }] },
  });
  assert.deepEqual(plain(await pending), { sessions: [{ id: "s1" }] });

  const postPending = transport.request("POST", "/api/states/switch", {
    sessionId: "s1",
    stateId: "st2",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(plain(socket.sent[1]), {
    v: 1,
    id: 2,
    type: "req",
    method: "POST",
    path: "/api/states/switch",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer access-token",
    },
    body: { sessionId: "s1", stateId: "st2" },
  });
  socket.message({
    v: 1,
    id: 2,
    type: "err",
    status: 409,
    error: "managed directory drifted",
    code: "STATE_CONFLICT",
    conflict: { paths: ["a.txt"] },
  });
  await assert.rejects(
    () => postPending,
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "STATE_CONFLICT");
      assert.equal(error.message, "managed directory drifted");
      assert.deepEqual(plain(error.conflict), { paths: ["a.txt"] });
      return true;
    },
  );

  const waiting = transport.request("GET", "/api/states?sessionId=s1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(socket.sent.length, 3);
  assert.equal(socket.sent[2].id, 3);
  assert.equal(socket.sent[2].path, "/api/states?sessionId=s1");
  socket.message({
    v: 1,
    id: 0,
    type: "event",
    event: "host_disconnected",
  });
  await assert.rejects(
    () => waiting,
    (error) => {
      assert.equal(error.code, "RELAY_HOST_DISCONNECTED");
      return true;
    },
  );
  assert.equal(statuses.at(-1).state, "disconnected");
  assert.equal(statuses.at(-1).reason, "host_disconnected");
  await assert.rejects(
    () => transport.request("GET", "/api/sessions"),
    (error) => {
      assert.equal(error.code, "RELAY_TERMINAL");
      return true;
    },
  );
  unsubscribe();
  transport.close();
});

test("pairing stores only relay credentials in localStorage and maps pair errors", async () => {
  const storage = makeStorage();
  const requests = [];
  let pairReply = response(200, {
    room: "room-paired",
    clientToken: "client-token-from-pair",
  });
  const { api } = loadTransportApi();
  const pairs = await api.pairWithRelayCode("abcd-2345", {
    storage,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return pairReply;
    },
  });
  assert.deepEqual(plain(pairs), {
    room: "room-paired",
    clientToken: "client-token-from-pair",
  });
  assert.equal(requests[0].url, "/pair");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.cache, "no-store");
  assert.equal(
    requests[0].init.body,
    JSON.stringify({ code: "abcd-2345" }),
  );
  assert.equal(storage.entries.size, 1);
  assert.deepEqual(
    plain(api.readStoredRelayCredentials(storage)),
    plain(pairs),
  );
  assert.ok(!storage.entries.get("pi-web-access-relay").includes("direct-token"));
  api.clearStoredRelayCredentials(storage);
  assert.equal(storage.entries.size, 0);

  pairReply = response(429, {
    error: "too many pairing attempts",
    code: "RATE_LIMITED",
  });
  await assert.rejects(
    () => api.pairWithRelayCode("ABCD2345", { storage, fetchImpl: async () => pairReply }),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, "RATE_LIMITED");
      return true;
    },
  );
  assert.equal(storage.entries.size, 0);

  const { api: relayApi } = loadTransportApi({
    window: {
      location: { search: "", protocol: "https:", host: "relay.example.test" },
      localStorage: storage,
    },
  });
  const detected = await relayApi.detectRelayHost({
    fetchImpl: async (url) => {
      assert.equal(url, "/health");
      return response(200, { ok: true, service: "web-access-relay" });
    },
  });
  assert.equal(detected, true);
  const notRelay = await relayApi.detectRelayHost({
    fetchImpl: async () => response(404, { error: "not found", code: "NOT_FOUND" }),
  });
  assert.equal(notRelay, false);
});
