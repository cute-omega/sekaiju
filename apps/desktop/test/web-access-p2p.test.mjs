import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { RTCPeerConnection } from "werift";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { WebAccessRequestHandler } = await import(
  "../electron/main/web-access/server.ts"
);
const { WebAccessRelayTunnel } = await import(
  "../electron/main/web-access/relay-tunnel.ts"
);
const { WebAccessRelayCredentialsStore } = await import(
  "../electron/main/web-access/relay-credentials.ts"
);
const { startNodeRelay, openRelaySocket, waitFor } = await import(
  "./helpers/web-access-relay-node.mjs"
);
const { WebAccessP2PManager } = await import(
  "../electron/main/web-access/p2p/manager.ts"
);

const SESSIONS = { sessions: [{ id: "s1", title: "Session one" }] };

function signalCandidate(candidate) {
  if (!candidate) return null;
  const value =
    typeof candidate.toJSON === "function" ? candidate.toJSON() : candidate;
  return {
    candidate: value.candidate,
    sdpMid: value.sdpMid ?? null,
    sdpMLineIndex: value.sdpMLineIndex ?? null,
    usernameFragment: value.usernameFragment ?? null,
  };
}

async function makeDataDir() {
  return mkdtemp(join(tmpdir(), "pi-desktop-web-access-p2p-"));
}

test("werift DataChannel reaches the shared request handler with relay-equivalent auth and routing", async (t) => {
  const dataDir = await makeDataDir();
  const relay = await startNodeRelay();
  const calls = [];
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.list") return SESSIONS;
      if (method === "session.states.list") {
        return {
          currentStateId: "st1",
          states: [{ id: "st1", captureStatus: "complete" }],
        };
      }
      if (method === "session.states.switch") return { switched: true };
      return {};
    },
  });
  const accessToken = await handler.ensureToken();
  const credentials = await new WebAccessRelayCredentialsStore(
    dataDir,
  ).loadOrCreate();
  const tunnel = new WebAccessRelayTunnel({
    relayUrl: relay.url,
    roomId: credentials.roomId,
    deviceToken: credentials.deviceToken,
    handler,
    stunUrls: [],
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
  });
  const browser = new RTCPeerConnection({
    iceServers: [],
    compatibility: "standard",
    iceUseDefaultStunServer: false,
    maxMessageSize: 256 * 1024,
  });
  let client = null;
  t.after(async () => {
    try {
      browser.close();
    } catch {
      // Already closed.
    }
    client?.close();
    await tunnel.stop();
    await relay.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  tunnel.start();
  await waitFor(() => tunnel.getStatus().state === "connected", {
    message: "host relay tunnel did not connect",
  });
  const code = tunnel.getStatus().pairingCode;
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === code,
  );
  const paired = await fetch(`${relay.url}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(paired.status, 200);
  const pairBody = await paired.json();
  client = await openRelaySocket(
    `${relay.wsUrl}/ws?role=client&room=${encodeURIComponent(credentials.roomId)}&token=${encodeURIComponent(pairBody.clientToken)}`,
  );
  const grant = await client.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "grant",
  );
  assert.equal(grant.token, accessToken);
  assert.deepEqual(grant.stunUrls, []);

  // Simulated browser peer: real werift, local candidates only, same
  // signaling payloads the native browser client sends through the relay.
  const browserMessages = [];
  const dc = browser.createDataChannel("pi-web-access-p2p", { ordered: true });
  const dcWaiters = [];
  dc.onMessage.subscribe((message) => {
    const text =
      typeof message === "string"
        ? message
        : Buffer.from(message).toString("utf8");
    const frame = JSON.parse(text);
    const waiter = dcWaiters.find((entry) => entry.id === frame.id);
    if (waiter) {
      dcWaiters.splice(dcWaiters.indexOf(waiter), 1);
      waiter.resolve(frame);
    } else {
      browserMessages.push(frame);
    }
  });
  const waitBrowserFrame = (id) =>
    new Promise((resolve, reject) => {
      const existing = browserMessages.findIndex((frame) => frame.id === id);
      if (existing >= 0) {
        resolve(browserMessages.splice(existing, 1)[0]);
        return;
      }
      const timer = setTimeout(
        () => reject(new Error(`no DataChannel frame for request ${id}`)),
        5_000,
      );
      dcWaiters.push({
        id,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      });
    });

  let offerSent = false;
  const pendingCandidates = [];
  const sendCandidate = (candidate) => {
    client.send({
      v: 1,
      id: 0,
      type: "signal",
      signal: { kind: "candidate", candidate },
    });
  };
  browser.onicecandidate = (event) => {
    const candidate = signalCandidate(event.candidate);
    if (!candidate) return;
    if (!offerSent) pendingCandidates.push(candidate);
    else sendCandidate(candidate);
  };
  let signalChain = Promise.resolve();
  let remoteSet = false;
  const pendingRemote = [];
  client.socket.on("message", (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    if (frame.type !== "signal") return;
    signalChain = signalChain
      .then(async () => {
        const signal = frame.signal;
        if (signal?.kind === "answer" && !remoteSet) {
          await browser.setRemoteDescription(signal.description);
          remoteSet = true;
          for (const candidate of pendingRemote.splice(0)) {
            await browser.addIceCandidate(candidate);
          }
        } else if (signal?.kind === "candidate" && signal.candidate) {
          if (!remoteSet) pendingRemote.push(signal.candidate);
          else await browser.addIceCandidate(signal.candidate);
        }
      })
      .catch(() => undefined);
  });
  const channelOpen = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("DataChannel did not open")),
      8_000,
    );
    dc.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  const offer = await browser.createOffer();
  await browser.setLocalDescription(offer);
  client.send({
    v: 1,
    id: 0,
    type: "signal",
    signal: {
      kind: "offer",
      description: {
        type: "offer",
        sdp: browser.localDescription.sdp,
      },
    },
  });
  offerSent = true;
  for (const candidate of pendingCandidates.splice(0)) sendCandidate(candidate);
  await channelOpen;
  await waitFor(
    () => tunnel.getStatus().p2p.connected === 1,
    { message: "host did not report the P2P peer as connected" },
  );
  assert.deepEqual(tunnel.getStatus().p2p, {
    connecting: 0,
    connected: 1,
  });

  dc.send(
    JSON.stringify({
      v: 1,
      id: 1,
      type: "req",
      method: "GET",
      path: "/api/sessions",
    }),
  );
  const unauthorized = await waitBrowserFrame(1);
  assert.equal(unauthorized.type, "err");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.code, "UNAUTHORIZED");
  assert.equal(calls.length, 0);

  dc.send(
    JSON.stringify({
      v: 1,
      id: 2,
      type: "req",
      method: "GET",
      path: "/api/sessions",
      headers: { authorization: `Bearer ${accessToken}` },
    }),
  );
  const authorized = await waitBrowserFrame(2);
  assert.equal(authorized.type, "res");
  assert.equal(authorized.status, 200);
  assert.deepEqual(authorized.body, {
    sessions: [{ id: "s1", title: "Session one", projectPath: null }],
  });
  assert.deepEqual(calls, [{ method: "session.list", params: {} }]);

  dc.send(
    JSON.stringify({
      v: 1,
      id: 3,
      type: "req",
      method: "POST",
      path: "/api/states/switch",
      headers: { authorization: `Bearer ${accessToken}` },
      body: { sessionId: "s1", stateId: "st2" },
    }),
  );
  const wrongType = await waitBrowserFrame(3);
  assert.equal(wrongType.type, "err");
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.code, "UNSUPPORTED_MEDIA_TYPE");

  dc.send(
    JSON.stringify({
      v: 1,
      id: 4,
      type: "req",
      method: "POST",
      path: "/api/states/switch",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: { sessionId: "s1", stateId: "st2" },
    }),
  );
  const switched = await waitBrowserFrame(4);
  assert.equal(switched.type, "res");
  assert.equal(switched.status, 200);

  // Revoking clients closes the P2P peer as well as relay sockets.
  const closed = new Promise((resolve) => {
    dc.onclose = resolve;
  });
  tunnel.revokeAllClients();
  await closed;
  await waitFor(
    () => tunnel.getStatus().p2p.connected === 0,
    { message: "revocation did not close P2P connections" },
  );
  assert.deepEqual(tunnel.getStatus().p2p, {
    connecting: 0,
    connected: 0,
  });
});

test("P2P manager sends live events only over an open client channel", async () => {
  let dataChannelCallback = null;
  const sent = [];
  let closed = 0;
  const channel = {
    label: "pi-web-access-p2p",
    readyState: "open",
    onopen: null,
    onclose: null,
    onerror: null,
    onMessage: { subscribe: () => ({}) },
    send(data) {
      sent.push(JSON.parse(data));
    },
    close() {
      this.readyState = "closed";
      closed += 1;
    },
  };
  const manager = new WebAccessP2PManager({
    handler: {
      handle: async () => ({
        status: 200,
        body: "{}",
        contentType: "application/json",
      }),
      getToken: () => "token",
      ensureToken: async () => "token",
    },
    stunUrls: [],
    sendSignal: () => {},
    createPeerConnection: () => ({
      onDataChannel: {
        subscribe: (callback) => {
          dataChannelCallback = callback;
        },
      },
      onIceCandidate: { subscribe: () => ({}) },
      connectionStateChange: { subscribe: () => ({}) },
      localDescription: null,
      async setRemoteDescription() {},
      async createAnswer() {
        return { type: "answer", sdp: "v=0" };
      },
      async setLocalDescription() {
        this.localDescription = {
          type: "answer",
          sdp: "v=0",
          toJSON: () => ({ type: "answer", sdp: "v=0" }),
        };
      },
      async addIceCandidate() {},
      close() {
        closed += 1;
      },
    }),
  });
  const offer = {
    kind: "offer",
    description: { type: "offer", sdp: "v=0" },
  };
  await manager.handleSignal("client-event", offer);
  dataChannelCallback(channel);
  assert.equal(manager.hasOpenChannel("client-event"), true);
  assert.equal(manager.hasOpenChannel("client-other"), false);
  await manager.sendEvent("client-event", {
    type: "live.annotate",
    x: 12,
    y: 34,
    kind: "click",
    label: "left",
  });
  assert.deepEqual(sent, [
    {
      v: 1,
      id: 0,
      type: "event",
      event: "live.annotate",
      x: 12,
      y: 34,
      kind: "click",
      label: "left",
    },
  ]);
  await assert.rejects(
    () =>
      manager.sendEvent("client-other", {
        type: "live.annotate",
        x: 1,
        y: 2,
        kind: "click",
      }),
    /not open/,
  );
  manager.closeClient("client-event");
  assert.equal(manager.hasOpenChannel("client-event"), false);
  assert.ok(closed > 0);
  manager.closeAll();
});

test("P2P manager limits concurrent peer connections and rejects extra offers", async () => {
  let created = 0;
  let closed = 0;
  const signals = [];
  const manager = new WebAccessP2PManager({
    handler: {
      handle: async () => ({
        status: 200,
        body: "{}",
        contentType: "application/json",
      }),
      getToken: () => "token",
      ensureToken: async () => "token",
    },
    stunUrls: [],
    sendSignal: (clientId, signal) => signals.push({ clientId, signal }),
    createPeerConnection: () => {
      created += 1;
      return {
        onDataChannel: { subscribe: () => ({}) },
        onIceCandidate: { subscribe: () => ({}) },
        connectionStateChange: { subscribe: () => ({}) },
        localDescription: null,
        async setRemoteDescription() {},
        async createAnswer() {
          return { type: "answer", sdp: "v=0" };
        },
        async setLocalDescription() {
          this.localDescription = {
            type: "answer",
            sdp: "v=0",
            toJSON: () => ({ type: "answer", sdp: "v=0" }),
          };
        },
        async addIceCandidate() {},
        close() {
          closed += 1;
        },
      };
    },
  });
  const offer = {
    kind: "offer",
    description: { type: "offer", sdp: "v=0" },
  };
  for (let index = 0; index < 8; index += 1) {
    await manager.handleSignal(`client-${index}`, offer);
  }
  assert.equal(created, 8);
  assert.deepEqual(manager.getStatus(), { connecting: 8, connected: 0 });
  await manager.handleSignal("client-8", offer);
  assert.equal(created, 8, "ninth client must not create a peer connection");
  assert.deepEqual(signals.at(-1), {
    clientId: "client-8",
    signal: {
      kind: "reject",
      code: "P2P_FULL",
      reason: "too many P2P connections",
    },
  });
  manager.closeClient("client-0");
  assert.equal(closed, 1);
  assert.deepEqual(manager.getStatus(), { connecting: 7, connected: 0 });
  manager.closeAll();
  assert.equal(closed, 8);
  assert.deepEqual(manager.getStatus(), { connecting: 0, connected: 0 });
});
