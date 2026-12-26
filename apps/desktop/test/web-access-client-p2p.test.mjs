import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(
  new URL("../resources/web-access/app.js", import.meta.url),
  "utf8",
);

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadTransportApi() {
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
  };
  context.globalThis = context;
  vm.runInNewContext(source, context, { filename: "web-access-app.js" });
  return context.PiWebAccessTransports;
}

function makeStorage() {
  const entries = new Map();
  return {
    getItem: (key) => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: (key) => entries.delete(key),
  };
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await tick(2);
  }
  throw new Error("condition not met");
}

function createFakeRelay(initial = { state: "connected", reason: null }) {
  let status = { ...initial };
  let statusListener = null;
  let signalListener = null;
  const relay = {
    kind: "relay",
    requests: [],
    signals: [],
    closed: false,
    subscribe(listener) {
      statusListener = listener;
      listener({ ...status, kind: "relay" });
      return () => {
        statusListener = null;
      };
    },
    request(method, path, body) {
      relay.requests.push({ method, path, body });
      return Promise.resolve({ via: "relay", method, path });
    },
    sendSignal(signal) {
      relay.signals.push(signal);
      return Promise.resolve();
    },
    onSignal(listener) {
      signalListener = listener;
      return () => {
        if (signalListener === listener) signalListener = null;
      };
    },
    getAccessToken: () => "access-token",
    waitForAccessToken: () => Promise.resolve("access-token"),
    close() {
      relay.closed = true;
    },
    setStatus(next) {
      status = { ...next };
      statusListener?.({ ...status, kind: "relay" });
    },
    emitSignal(signal) {
      signalListener?.(signal);
    },
  };
  return relay;
}

class FakeDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = "connecting";
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
    this.onerror = null;
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakePeerConnection {
  static instances = [];
  constructor(config) {
    this.config = config;
    this.localDescription = null;
    this.remoteDescription = null;
    this.connectionState = "new";
    this.closed = false;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label) {
    this.channel = new FakeDataChannel(label);
    return this.channel;
  }

  async createOffer() {
    return { type: "offer", sdp: "offer-sdp" };
  }

  async setLocalDescription(description) {
    this.localDescription = {
      type: description.type,
      sdp: description.sdp,
      toJSON: () => ({ type: description.type, sdp: description.sdp }),
    };
    this.onicecandidate?.({
      candidate: {
        candidate: "candidate:1 1 udp 1 127.0.0.1 40000 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: "ufrag",
      },
    });
  }

  async setRemoteDescription(description) {
    this.remoteDescription = description;
  }

  async addIceCandidate(candidate) {
    this.addedCandidates = (this.addedCandidates || 0) + 1;
  }

  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

test("transport selection keeps direct on a non-relay origin and only then uses P2P before relay", async () => {
  const api = loadTransportApi();
  const directHost = await api.detectRelayHost({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, service: "pi-desktop-web-access" }),
    }),
  });
  assert.equal(directHost, false, "desktop LAN origin uses direct");
  const relayHost = await api.detectRelayHost({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, service: "web-access-relay" }),
    }),
  });
  assert.equal(relayHost, true, "relay Worker origin attempts P2P transport");
  const direct = api.createDirectTransport({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ sessions: [] }),
    }),
  });
  assert.equal(direct.kind, "direct");
  assert.equal(
    api.formatTransportStatus({ kind: direct.kind, state: "connected" }).label,
    "Direct",
  );
  direct.close();
});

test("P2P transport waits for the direct route and falls back to relay on timeout with badge status", async () => {
  FakePeerConnection.instances = [];
  const api = loadTransportApi();
  const relay = createFakeRelay();
  const transport = api.createP2PTransport({
    relayTransport: relay,
    RTCPeerConnectionImpl: FakePeerConnection,
    p2pTimeoutMs: 30,
    stunUrls: [],
  });
  const statuses = [];
  const unsubscribe = transport.subscribe((status) =>
    statuses.push({ ...status }),
  );
  assert.deepEqual(statuses[0], {
    kind: "p2p",
    state: "connecting",
    reason: null,
  });
  const pending = transport.request("GET", "/api/sessions");
  await tick(8);
  assert.equal(relay.requests.length, 0, "request must wait for P2P first");
  assert.deepEqual(plain(await pending), {
    via: "relay",
    method: "GET",
    path: "/api/sessions",
  });
  assert.equal(relay.requests.length, 1);
  assert.equal(statuses.at(-1).kind, "relay");
  assert.equal(statuses.at(-1).state, "connected");
  assert.equal(api.formatTransportStatus(statuses.at(-1)).label, "Relay");
  assert.deepEqual(
    relay.signals.map((signal) => signal.kind),
    ["offer", "candidate"],
  );
  await waitFor(() => FakePeerConnection.instances.length === 1);
  unsubscribe();
  transport.close();
  assert.equal(FakePeerConnection.instances[0].closed, true);
  assert.equal(relay.closed, true);
  assert.deepEqual(plain(FakePeerConnection.instances[0].config), {
    iceServers: [],
  });
});

test("P2P transport sends requests over the DataChannel and falls back when it drops", async () => {
  FakePeerConnection.instances = [];
  const api = loadTransportApi();
  const relay = createFakeRelay();
  const transport = api.createP2PTransport({
    relayTransport: relay,
    RTCPeerConnectionImpl: FakePeerConnection,
    p2pTimeoutMs: 1000,
  });
  const statuses = [];
  const unsubscribe = transport.subscribe((status) =>
    statuses.push({ ...status }),
  );
  await waitFor(() => FakePeerConnection.instances.length === 1);
  const peer = FakePeerConnection.instances[0];
  const channel = peer.channel;
  await waitFor(() => relay.signals.length >= 2);
  assert.equal(peer.config.iceServers[0].urls, "stun:stun.cloudflare.com:3478");
  assert.equal(relay.signals[0].kind, "offer");
  assert.deepEqual(plain(relay.signals[0].description), {
    type: "offer",
    sdp: "offer-sdp",
  });
  assert.equal(relay.signals[1].kind, "candidate");

  // Remote answer + candidate are applied to the browser peer.
  relay.emitSignal({
    kind: "answer",
    description: { type: "answer", sdp: "answer-sdp" },
  });
  relay.emitSignal({
    kind: "candidate",
    candidate: { candidate: "candidate:remote", sdpMid: "0", sdpMLineIndex: 0 },
  });
  await waitFor(() => peer.addedCandidates === 1);
  assert.deepEqual(plain(peer.remoteDescription), {
    type: "answer",
    sdp: "answer-sdp",
  });

  channel.readyState = "open";
  channel.onopen?.();
  assert.deepEqual(statuses.at(-1), {
    kind: "p2p",
    state: "connected",
    reason: null,
  });
  assert.equal(api.formatTransportStatus(statuses.at(-1)).label, "P2P");
  assert.equal(statuses.at(-1).state, "connected");

  const first = transport.request("POST", "/api/states/switch", {
    sessionId: "s1",
    stateId: "st2",
  });
  await waitFor(() => channel.sent.length === 1);
  const frame = channel.sent[0];
  assert.equal(frame.type, "req");
  assert.equal(frame.method, "POST");
  assert.equal(frame.path, "/api/states/switch");
  assert.equal(frame.headers.Authorization, "Bearer access-token");
  assert.equal(frame.headers["Content-Type"], "application/json");
  assert.deepEqual(plain(frame.body), { sessionId: "s1", stateId: "st2" });
  channel.onmessage?.({
    data: JSON.stringify({
      v: 1,
      id: frame.id,
      type: "res",
      status: 200,
      body: { switched: true },
    }),
  });
  assert.deepEqual(plain(await first), { switched: true });

  // A request in flight when the P2P channel closes is rejected; later
  // requests automatically use relay.
  const inFlight = transport.request("GET", "/api/states?sessionId=s1");
  await waitFor(() => channel.sent.length === 2);
  channel.readyState = "closed";
  channel.onclose?.();
  await assert.rejects(
    () => inFlight,
    (error) => error.code === "P2P_DISCONNECTED" && error.status === 503,
  );
  assert.equal(statuses.at(-1).kind, "relay");
  assert.equal(statuses.at(-1).state, "connected");
  assert.deepEqual(plain(await transport.request("GET", "/api/after")), {
    via: "relay",
    method: "GET",
    path: "/api/after",
  });
  assert.ok(
    relay.requests.some((request) => request.path === "/api/after"),
    "fallback request goes through relay",
  );
  unsubscribe();
  transport.close();
});

test("P2P rejection signal falls back immediately and terminal relay status closes the fallback", async () => {
  FakePeerConnection.instances = [];
  const api = loadTransportApi();
  const relay = createFakeRelay();
  const transport = api.createP2PTransport({
    relayTransport: relay,
    RTCPeerConnectionImpl: FakePeerConnection,
    p2pTimeoutMs: 5000,
  });
  const statuses = [];
  transport.subscribe((status) => statuses.push({ ...status }));
  await waitFor(() => relay.signals.some((signal) => signal.kind === "offer"));
  relay.emitSignal({ kind: "reject", code: "P2P_FULL", reason: "full" });
  await waitFor(() => statuses.at(-1)?.kind === "relay");
  assert.equal(statuses.at(-1).state, "connected");
  assert.deepEqual(plain(await transport.request("GET", "/api/sessions")), {
    via: "relay",
    method: "GET",
    path: "/api/sessions",
  });

  relay.setStatus({ state: "disconnected", reason: "revoked" });
  assert.deepEqual(statuses.at(-1), {
    kind: "relay",
    state: "disconnected",
    reason: "revoked",
  });
  await assert.rejects(
    () => transport.request("GET", "/api/sessions"),
    (error) => error.code === "RELAY_REVOKED",
  );
  transport.close();
});
