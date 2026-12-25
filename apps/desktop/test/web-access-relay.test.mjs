import assert from "node:assert/strict";
import test from "node:test";
import {
  startNodeRelay,
  openRelaySocket,
  waitFor,
} from "./helpers/web-access-relay-node.mjs";
import {
  WEB_ACCESS_RELAY_FRAME_VERSION,
  WEB_ACCESS_RELAY_MAX_CLIENTS,
  WEB_ACCESS_RELAY_MAX_FRAME_BYTES,
  WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND,
  WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  WEB_ACCESS_RELAY_PAIR_RATE_LIMIT,
  formatPairingCode,
  generatePairingCode,
  isValidPairingCode,
  normalizePairingCode,
} from "../../../packages/shared/src/web-access-relay.ts";

async function postPair(relay, code) {
  return fetch(`${relay.url}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
}

async function hostAndClientRoom(relay, room, deviceToken) {
  const host = await openRelaySocket(
    `${relay.wsUrl}/ws?role=host&room=${encodeURIComponent(room)}&token=${encodeURIComponent(deviceToken)}`,
  );
  const code = generatePairingCode();
  host.send({
    v: WEB_ACCESS_RELAY_FRAME_VERSION,
    id: 0,
    type: "event",
    event: "pairing_code",
    code,
    expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay.hub.snapshot().rooms[room]?.pairingCode === code,
    { message: "pairing code was not registered" },
  );
  const response = await postPair(relay, formatPairingCode(code));
  assert.equal(response.status, 200);
  const paired = await response.json();
  assert.equal(paired.room, room);
  assert.match(paired.clientToken, /^[A-Za-z0-9_-]{43,}$/);
  const client = await openRelaySocket(
    `${relay.wsUrl}/ws?role=client&room=${encodeURIComponent(room)}&token=${encodeURIComponent(paired.clientToken)}`,
  );
  const joined = await host.waitForMessage(
    (message) => message.type === "event" && message.event === "client_joined",
  );
  return { host, client, code, paired, joined };
}

test("pairing codes are 8-character Crockford base32 with 40 random bits", () => {
  assert.equal(WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS, 10 * 60 * 1000);
  assert.equal(WEB_ACCESS_RELAY_MAX_CLIENTS, 8);
  assert.equal(WEB_ACCESS_RELAY_MAX_FRAME_BYTES, 256 * 1024);
  assert.equal(WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND, 50);
  assert.equal(WEB_ACCESS_RELAY_PAIR_RATE_LIMIT, 5);

  const code = generatePairingCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(code.length, 8);
  assert.doesNotMatch(code, /[ILOU]/);
  assert.equal(isValidPairingCode(code), true);
  assert.equal(normalizePairingCode(formatPairingCode(code)), code);
  assert.equal(normalizePairingCode(code.toLowerCase()), code);
  assert.equal(normalizePairingCode(` ${code.slice(0, 4)}-${code.slice(4)} `), code);
  assert.equal(isValidPairingCode("ABCD2345"), true);
  assert.equal(isValidPairingCode("ABCDO345"), false);
  assert.equal(isValidPairingCode("ABCD234"), false);
  assert.equal(generatePairingCode(() => new Uint8Array([0, 0, 0, 0, 0])), "00000000");
  assert.equal(
    generatePairingCode(() => new Uint8Array([255, 255, 255, 255, 255])),
    "ZZZZZZZZ",
  );
});

test("host and client exchange versioned request/response frames through the relay", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client, code, paired, joined } = await hostAndClientRoom(
    relay,
    "room-roundtrip",
    "device-token-roundtrip",
  );

  const second = await postPair(relay, code);
  assert.equal(second.status, 400);
  const secondBody = await second.json();
  assert.equal(secondBody.code, "PAIR_CODE_INVALID");
  assert.equal(typeof secondBody.error, "string");

  client.send({
    v: 1,
    id: 1,
    type: "req",
    method: "GET",
    path: "/api/sessions",
    headers: { authorization: "Bearer access-secret", "content-type": "application/json" },
  });
  const request = await host.waitForMessage(
    (message) => message.type === "req" && message.id === 1,
  );
  assert.equal(request.v, 1);
  assert.equal(request.method, "GET");
  assert.equal(request.path, "/api/sessions");
  assert.equal(request.headers.authorization, "Bearer access-secret");
  assert.equal(request.clientId, joined.clientId);

  host.send({
    v: 1,
    id: 1,
    type: "res",
    status: 200,
    body: { sessions: [{ id: "s1" }] },
    clientId: request.clientId,
  });
  const response = await client.waitForMessage(
    (message) => message.type === "res" && message.id === 1,
  );
  assert.deepEqual(response, {
    v: 1,
    id: 1,
    type: "res",
    status: 200,
    body: { sessions: [{ id: "s1" }] },
  });

  client.send({
    v: 1,
    id: 2,
    type: "req",
    method: "POST",
    path: "/api/states/switch",
    headers: { "content-type": "application/json" },
    body: { sessionId: "s1", stateId: "st-target" },
  });
  const switchRequest = await host.waitForMessage(
    (message) => message.type === "req" && message.id === 2,
  );
  assert.deepEqual(switchRequest.body, { sessionId: "s1", stateId: "st-target" });
  host.send({
    v: 1,
    id: 2,
    type: "err",
    status: 409,
    error: "managed directory drifted",
    code: "STATE_CONFLICT",
    conflict: { paths: ["a.txt"], kind: "resource_drift" },
    clientId: switchRequest.clientId,
  });
  const error = await client.waitForMessage(
    (message) => message.type === "err" && message.id === 2,
  );
  assert.equal(error.error, "managed directory drifted");
  assert.equal(error.code, "STATE_CONFLICT");
  assert.deepEqual(error.conflict, {
    paths: ["a.txt"],
    kind: "resource_drift",
  });

  // Host's own future pairing code replaces the used code's predecessor.
  const nextCode = generatePairingCode();
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "pairing_code",
    code: nextCode,
    expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay.hub.snapshot().rooms["room-roundtrip"]?.pairingCode === nextCode,
  );
  assert.ok(paired.clientToken);
  client.close();
  host.close();
  await Promise.all([client.waitForClose(), host.waitForClose()]);
});

test("expired pairing codes fail and brute force attempts return 429", async (t) => {
  let clock = 5_000_000;
  const relay = await startNodeRelay({ now: () => clock });
  t.after(() => relay.close());
  const host = await openRelaySocket(
    `${relay.wsUrl}/ws?role=host&room=room-exp&token=device-exp`,
  );
  const code = generatePairingCode();
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "pairing_code",
    code,
    expiresAt: clock + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay.hub.snapshot().rooms["room-exp"]?.pairingCode === code,
  );
  clock += WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS + 1;
  const expired = await postPair(relay, code);
  assert.equal(expired.status, 410);
  const expiredBody = await expired.json();
  assert.equal(expiredBody.code, "PAIR_CODE_EXPIRED");
  assert.equal(relay.hub.snapshot().rooms["room-exp"]?.pairingCode, null);
  host.close();
  await host.waitForClose();

  const relay2 = await startNodeRelay();
  t.after(() => relay2.close());
  const host2 = await openRelaySocket(
    `${relay2.wsUrl}/ws?role=host&room=room-rate&token=device-rate`,
  );
  const validCode = generatePairingCode();
  host2.send({
    v: 1,
    id: 0,
    type: "event",
    event: "pairing_code",
    code: validCode,
    expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay2.hub.snapshot().rooms["room-rate"]?.pairingCode === validCode,
  );
  for (let attempt = 0; attempt < WEB_ACCESS_RELAY_PAIR_RATE_LIMIT; attempt += 1) {
    const wrong = await postPair(relay2, "ZZZZZZZZ");
    assert.equal(wrong.status, 400);
    assert.equal((await wrong.json()).code, "PAIR_CODE_INVALID");
  }
  const limited = await postPair(relay2, validCode);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, "RATE_LIMITED");
  host2.close();
  await host2.waitForClose();
});

test("host disconnect tells clients, closes them, and invalidates the room", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client, paired } = await hostAndClientRoom(
    relay,
    "room-host-drop",
    "device-host-drop",
  );

  host.terminate();
  const event = await client.waitForMessage(
    (message) => message.type === "event" && message.event === "host_disconnected",
  );
  assert.equal(event.v, 1);
  await client.waitForClose();
  assert.equal(client.isClosed(), true);

  await assert.rejects(
    () =>
      openRelaySocket(
        `${relay.wsUrl}/ws?role=client&room=room-host-drop&token=${encodeURIComponent(paired.clientToken)}`,
      ),
    /401/,
  );
  const snapshot = relay.hub.snapshot().rooms["room-host-drop"];
  assert.equal(snapshot.pairingCode, null);
  assert.deepEqual(snapshot.clientTokens, {});
});

test("oversized client frames disconnect only that client", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client } = await hostAndClientRoom(
    relay,
    "room-size",
    "device-size",
  );

  const huge = {
    v: 1,
    id: 1,
    type: "req",
    method: "POST",
    path: "/api/states/switch",
    headers: { "content-type": "application/json" },
    body: {
      sessionId: "s1",
      stateId: "st",
      padding: "x".repeat(WEB_ACCESS_RELAY_MAX_FRAME_BYTES),
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) > WEB_ACCESS_RELAY_MAX_FRAME_BYTES);
  client.send(huge);
  const close = await client.waitForClose();
  assert.equal(close.code, 1009);

  // Host remains usable and can register another pairing code.
  const nextCode = generatePairingCode();
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "pairing_code",
    code: nextCode,
    expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay.hub.snapshot().rooms["room-size"]?.pairingCode === nextCode,
  );
  host.close();
  await host.waitForClose();
});

test("per-client frame rate limit disconnects the client", async (t) => {
  let clock = 9_000_000;
  const relay = await startNodeRelay({ now: () => clock });
  t.after(() => relay.close());
  const { host, client } = await hostAndClientRoom(
    relay,
    "room-burst",
    "device-burst",
  );
  for (let index = 0; index < WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND + 5; index += 1) {
    client.send({
      v: 1,
      id: index + 1,
      type: "req",
      method: "GET",
      path: "/api/sessions",
    });
  }
  const close = await client.waitForClose();
  assert.equal(close.code, 1008);
  host.close();
  await host.waitForClose();
});

test("host can revoke one client and revoke all clients with a fresh pair code", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client, joined, paired } = await hostAndClientRoom(
    relay,
    "room-revoke",
    "device-revoke",
  );

  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "revoke_client",
    clientId: joined.clientId,
  });
  const revoked = await client.waitForMessage(
    (message) => message.type === "event" && message.event === "revoked",
  );
  assert.equal(revoked.v, 1);
  await client.waitForClose();
  assert.equal(
    relay.hub.snapshot().rooms["room-revoke"].clientTokens[paired.clientToken],
    undefined,
  );
  await assert.rejects(
    () =>
      openRelaySocket(
        `${relay.wsUrl}/ws?role=client&room=room-revoke&token=${encodeURIComponent(paired.clientToken)}`,
      ),
    /401/,
  );

  const nextCode = generatePairingCode();
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "revoke_clients",
    code: nextCode,
    expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay.hub.snapshot().rooms["room-revoke"]?.pairingCode === nextCode,
  );
  assert.deepEqual(relay.hub.snapshot().rooms["room-revoke"].clientTokens, {});
  const pairedAgain = await postPair(relay, nextCode);
  assert.equal(pairedAgain.status, 200);
  const secondCredentials = await pairedAgain.json();
  assert.notEqual(secondCredentials.clientToken, paired.clientToken);
  const secondClient = await openRelaySocket(
    `${relay.wsUrl}/ws?role=client&room=room-revoke&token=${encodeURIComponent(secondCredentials.clientToken)}`,
  );
  await host.waitForMessage(
    (message) => message.type === "event" && message.event === "client_joined",
  );
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "revoke_clients",
  });
  await secondClient.waitForMessage(
    (message) => message.type === "event" && message.event === "revoked",
  );
  await secondClient.waitForClose();
  await assert.rejects(
    () =>
      openRelaySocket(
        `${relay.wsUrl}/ws?role=client&room=room-revoke&token=${encodeURIComponent(secondCredentials.clientToken)}`,
      ),
    /401/,
  );
  host.close();
  await host.waitForClose();
});

test("reserved room limits: ninth client is rejected without disturbing existing clients", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const host = await openRelaySocket(
    `${relay.wsUrl}/ws?role=host&room=room-full&token=device-full`,
  );
  const clients = [];
  for (let index = 0; index < WEB_ACCESS_RELAY_MAX_CLIENTS; index += 1) {
    const code = generatePairingCode();
    host.send({
      v: 1,
      id: 0,
      type: "event",
      event: "pairing_code",
      code,
      expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
    });
    await waitFor(
      () => relay.hub.snapshot().rooms["room-full"]?.pairingCode === code,
    );
    const response = await postPair(relay, code);
    assert.equal(response.status, 200);
    const paired = await response.json();
    const client = await openRelaySocket(
      `${relay.wsUrl}/ws?role=client&room=room-full&token=${encodeURIComponent(paired.clientToken)}`,
    );
    clients.push(client);
  }
  assert.equal(clients.length, 8);
  const ninthCode = generatePairingCode();
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "pairing_code",
    code: ninthCode,
    expiresAt: Date.now() + WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  });
  await waitFor(
    () => relay.hub.snapshot().rooms["room-full"]?.pairingCode === ninthCode,
  );
  const ninthPair = await postPair(relay, ninthCode);
  assert.equal(ninthPair.status, 200);
  const ninthCredentials = await ninthPair.json();
  await assert.rejects(
    () =>
      openRelaySocket(
        `${relay.wsUrl}/ws?role=client&room=room-full&token=${encodeURIComponent(ninthCredentials.clientToken)}`,
      ),
    /503/,
  );
  for (const client of clients) client.close();
  host.close();
  await Promise.all([
    ...clients.map((client) => client.waitForClose()),
    host.waitForClose(),
  ]);
});
