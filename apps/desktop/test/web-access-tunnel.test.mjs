import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { WebAccessRequestHandler, WebAccessServer } = await import(
  "../electron/main/web-access/server.ts"
);
const {
  WebAccessRelayTunnel,
  DEFAULT_RELAY_RECONNECT_BASE_MS,
  DEFAULT_RELAY_RECONNECT_MAX_MS,
  relayReconnectDelay,
} = await import("../electron/main/web-access/relay-tunnel.ts");
const { WebAccessManager } = await import(
  "../electron/main/web-access/manager.ts"
);
const { WebAccessTokenStore, WEB_ACCESS_TOKEN_FILE } = await import(
  "../electron/main/web-access/token-store.ts"
);
const {
  WebAccessRelayCredentialsStore,
  WEB_ACCESS_RELAY_CREDENTIALS_FILE,
} = await import("../electron/main/web-access/relay-credentials.ts");
const { startNodeRelay, openRelaySocket, waitFor } = await import(
  "./helpers/web-access-relay-node.mjs"
);

const SESSIONS = {
  sessions: [
    { id: "s1", title: "Session one", projectPath: "C:/project" },
  ],
};

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  on(type, handler) {
    this.addEventListener(type, handler);
    return this;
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

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed = true;
    this.emit("close", { code: 1000, reason: "" });
  }

  terminate() {
    this.close();
  }

  serverSend(frame) {
    this.emit("message", { data: JSON.stringify(frame) });
  }
}

async function makeDataDir() {
  return mkdtemp(join(tmpdir(), "pi-desktop-web-access-tunnel-"));
}

async function postPair(relayUrl, code) {
  const response = await fetch(`${relayUrl}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const body = await response.json();
  return { status: response.status, body };
}

test("reconnect delay grows exponentially and caps at 30 seconds", () => {
  assert.equal(DEFAULT_RELAY_RECONNECT_BASE_MS, 1_000);
  assert.equal(DEFAULT_RELAY_RECONNECT_MAX_MS, 30_000);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 100].map((attempt) =>
      relayReconnectDelay(attempt),
    ),
    [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
  );
});

test("relayed requests reuse LAN auth and handler, and grants carry the access token", async (t) => {
  const dataDir = await makeDataDir();
  const calls = [];
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.list") return SESSIONS;
      return {};
    },
  });
  const accessToken = await handler.ensureToken();
  const relay = await startNodeRelay();
  const credentials = await new WebAccessRelayCredentialsStore(
    dataDir,
  ).loadOrCreate();
  const logs = [];
  const tunnel = new WebAccessRelayTunnel({
    relayUrl: relay.url,
    roomId: credentials.roomId,
    deviceToken: credentials.deviceToken,
    handler,
    log: (level, message, data) =>
      logs.push({ level, message, data }),
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
  });
  const server = new WebAccessServer({
    dataDir,
    call: async () => ({}),
    host: "127.0.0.1",
    port: 0,
    handler,
  });
  t.after(async () => {
    await tunnel.stop();
    await server.stop();
    await relay.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  tunnel.start();
  await waitFor(() => tunnel.getStatus().state === "connected", {
    message: "tunnel did not connect",
  });
  const pairingCode = tunnel.getStatus().pairingCode;
  assert.match(pairingCode, /^[0-9A-HJKMNP-TV-Z]{8}$/);
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === pairingCode,
    { message: "tunnel did not register its pairing code" },
  );
  const paired = await postPair(relay.url, pairingCode);
  assert.equal(paired.status, 200);
  assert.equal(paired.body.room, credentials.roomId);
  const client = await openRelaySocket(
    `${relay.wsUrl}/ws?role=client&room=${encodeURIComponent(credentials.roomId)}&token=${encodeURIComponent(paired.body.clientToken)}`,
  );

  // The host tunnel grants the LAN access token after a paired client joins.
  const grant = await client.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "grant",
  );
  assert.equal(grant.token, accessToken);

  // No Authorization header: the shared handler rejects exactly like LAN.
  client.send({
    v: 1,
    id: 1,
    type: "req",
    method: "GET",
    path: "/api/sessions",
  });
  const unauthorized = await client.waitForMessage(
    (frame) => frame.type === "err" && frame.id === 1,
  );
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(
    { error: unauthorized.error, code: unauthorized.code },
    { error: "unauthorized", code: "UNAUTHORIZED" },
  );
  assert.equal(calls.length, 0);

  // With the bearer token: same shared handler calls the mock RPC.
  client.send({
    v: 1,
    id: 2,
    type: "req",
    method: "GET",
    path: "/api/sessions",
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const success = await client.waitForMessage(
    (frame) => frame.type === "res" && frame.id === 2,
  );
  assert.equal(success.status, 200);
  assert.deepEqual(success.body, SESSIONS);
  assert.deepEqual(calls, [{ method: "session.list", params: {} }]);

  // LAN path has the same auth response and body.
  await server.start();
  const base = `http://127.0.0.1:${server.getInfo().port}`;
  const lanNoAuth = await fetch(`${base}/api/sessions`);
  assert.equal(lanNoAuth.status, 401);
  assert.deepEqual(await lanNoAuth.json(), {
    error: unauthorized.error,
    code: unauthorized.code,
  });
  const lanAuth = await fetch(`${base}/api/sessions`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  assert.equal(lanAuth.status, 200);
  assert.deepEqual(await lanAuth.json(), success.body);

  // POST bodies and content-type checks use the same shared path too.
  client.send({
    v: 1,
    id: 3,
    type: "req",
    method: "POST",
    path: "/api/states/switch",
    headers: { authorization: `Bearer ${accessToken}` },
    body: { sessionId: "s1", stateId: "st2" },
  });
  const wrongType = await client.waitForMessage(
    (frame) => frame.type === "err" && frame.id === 3,
  );
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.code, "UNSUPPORTED_MEDIA_TYPE");

  for (const entry of logs) {
    const text = JSON.stringify(entry);
    assert.ok(!text.includes(accessToken));
    assert.ok(!text.includes(credentials.deviceToken));
    assert.ok(!text.includes(paired.body.clientToken));
  }
  client.close();
  await client.waitForClose();
});

test("tunnel reconnects after the host socket drops and re-registers pairing", async (t) => {
  const dataDir = await makeDataDir();
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async () => SESSIONS,
  });
  await handler.ensureToken();
  const relay = await startNodeRelay();
  const credentials = await new WebAccessRelayCredentialsStore(
    dataDir,
  ).loadOrCreate();
  const tunnel = new WebAccessRelayTunnel({
    relayUrl: relay.url,
    roomId: credentials.roomId,
    deviceToken: credentials.deviceToken,
    handler,
    reconnectBaseMs: 25,
    reconnectMaxMs: 100,
  });
  const states = [];
  tunnel.subscribe((status) => states.push(status.state));
  t.after(async () => {
    await tunnel.stop();
    await relay.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  tunnel.start();
  await waitFor(() => tunnel.getStatus().state === "connected");
  const firstCode = tunnel.getStatus().pairingCode;
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === firstCode,
  );
  relay.closeHosts();
  await waitFor(
    () =>
      tunnel.getStatus().state === "connected" &&
      states.includes("disconnected"),
    { message: "tunnel did not reconnect after host socket drop" },
  );
  const secondCode = tunnel.getStatus().pairingCode;
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === secondCode,
    { message: "reconnected tunnel did not re-register its pairing code" },
  );
  assert.ok(states.includes("connecting"));
  assert.ok(states.includes("disconnected"));
  assert.ok(states.includes("connected"));
});

test("tunnel regeneration replaces pairing codes and revocation disconnects clients", async (t) => {
  const dataDir = await makeDataDir();
  const handler = new WebAccessRequestHandler({
    dataDir,
    call: async () => SESSIONS,
  });
  await handler.ensureToken();
  const relay = await startNodeRelay();
  const credentials = await new WebAccessRelayCredentialsStore(
    dataDir,
  ).loadOrCreate();
  const tunnel = new WebAccessRelayTunnel({
    relayUrl: relay.url,
    roomId: credentials.roomId,
    deviceToken: credentials.deviceToken,
    handler,
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
  });
  t.after(async () => {
    await tunnel.stop();
    await relay.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  tunnel.start();
  await waitFor(() => tunnel.getStatus().state === "connected");
  const firstCode = tunnel.getStatus().pairingCode;
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === firstCode,
  );

  tunnel.regeneratePairingCode();
  const secondCode = tunnel.getStatus().pairingCode;
  assert.notEqual(secondCode, firstCode);
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === secondCode,
  );
  const oldCode = await postPair(relay.url, firstCode);
  assert.equal(oldCode.status, 400);
  const paired = await postPair(relay.url, secondCode);
  assert.equal(paired.status, 200);
  const client = await openRelaySocket(
    `${relay.wsUrl}/ws?role=client&room=${encodeURIComponent(credentials.roomId)}&token=${encodeURIComponent(paired.body.clientToken)}`,
  );
  await client.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "grant",
  );

  tunnel.revokeAllClients();
  const thirdCode = tunnel.getStatus().pairingCode;
  assert.notEqual(thirdCode, secondCode);
  await client.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "revoked",
  );
  await client.waitForClose();
  await assert.rejects(
    () =>
      openRelaySocket(
        `${relay.wsUrl}/ws?role=client&room=${encodeURIComponent(credentials.roomId)}&token=${encodeURIComponent(paired.body.clientToken)}`,
      ),
    /401/,
  );
  await waitFor(
    () => relay.hub.snapshot().rooms[credentials.roomId]?.pairingCode === thirdCode,
  );
  const afterRevoke = await postPair(relay.url, thirdCode);
  assert.equal(afterRevoke.status, 200);
  assert.notEqual(afterRevoke.body.clientToken, paired.body.clientToken);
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

test("manager connects only when enabled with a relay URL and stores relay credentials separately", async (t) => {
  const dataDir = await makeDataDir();
  const port = await findFreePort();
  const sockets = [];
  const manager = new WebAccessManager({
    dataDir,
    call: async () => SESSIONS,
    relaySocketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    relayReconnectBaseMs: 20,
    relayReconnectMaxMs: 80,
  });
  t.after(async () => {
    await manager.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const off = await manager.applySettings({
    webAccess: { enabled: true, port, lan: false },
  });
  assert.equal(off.relay.state, "disabled");
  assert.equal(off.relay.configured, false);
  assert.equal(sockets.length, 0);

  const moved = await manager.applySettings({
    webAccess: {
      enabled: false,
      port,
      lan: false,
      relayUrl: "https://relay.example.test",
    },
  });
  assert.equal(moved.relay.state, "disabled");
  assert.equal(moved.relay.configured, true);
  assert.equal(sockets.length, 0);
  assert.equal(existsSync(join(dataDir, WEB_ACCESS_RELAY_CREDENTIALS_FILE)), false);

  const connecting = await manager.applySettings({
    webAccess: {
      enabled: true,
      port,
      lan: false,
      relayUrl: "https://relay.example.test",
    },
  });
  assert.equal(connecting.relay.state, "connecting");
  assert.equal(sockets.length, 1);
  const socket = sockets[0];
  assert.match(
    socket.url,
    /^wss:\/\/relay\.example\.test\/ws\?role=host&room=[A-Za-z0-9_-]+&token=[A-Za-z0-9_-]+$/,
  );
  const credentials = JSON.parse(
    await readFile(join(dataDir, WEB_ACCESS_RELAY_CREDENTIALS_FILE), "utf8"),
  );
  const accessToken = JSON.parse(
    await readFile(join(dataDir, WEB_ACCESS_TOKEN_FILE), "utf8"),
  ).token;
  assert.notEqual(credentials.deviceToken, accessToken);
  assert.ok(Buffer.from(credentials.deviceToken, "base64url").length >= 32);
  assert.ok(
    socket.url.includes(`room=${encodeURIComponent(credentials.roomId)}`),
  );
  assert.ok(
    socket.url.includes(`token=${encodeURIComponent(credentials.deviceToken)}`),
  );
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(join(dataDir, WEB_ACCESS_RELAY_CREDENTIALS_FILE))).mode &
        0o777,
      0o600,
    );
  }

  socket.open();
  await waitFor(() => manager.getStatus().relay.state === "connected");
  const connectedStatus = manager.getStatus();
  assert.equal(connectedStatus.relay.connected, true);
  assert.match(
    connectedStatus.relay.pairingCode,
    /^[0-9A-HJKMNP-TV-Z]{8}$/,
  );
  assert.ok(
    connectedStatus.relay.pairingExpiresAt > Date.now(),
  );
  await waitFor(() =>
    socket.sent.some(
      (frame) => frame.type === "event" && frame.event === "pairing_code",
    ),
  );

  const regenerated = await manager.regeneratePairingCode();
  assert.notEqual(
    regenerated.relay.pairingCode,
    connectedStatus.relay.pairingCode,
  );
  const revoked = await manager.revokeRelayClients();
  assert.notEqual(revoked.relay.pairingCode, regenerated.relay.pairingCode);
  assert.ok(
    socket.sent.some(
      (frame) => frame.type === "event" && frame.event === "revoke_clients",
    ),
  );

  const cleared = await manager.applySettings({
    webAccess: { enabled: true, port, lan: false },
  });
  assert.equal(cleared.relay.state, "disabled");
  assert.equal(socket.closed, true);

  const stopped = await manager.applySettings({
    webAccess: { enabled: false, port, lan: false },
  });
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.running, false);
  assert.equal(manager.getStatus().relay.state, "disabled");
});
