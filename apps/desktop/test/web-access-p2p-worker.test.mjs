import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import {
  startNodeRelay,
  openRelaySocket,
  waitFor,
} from "./helpers/web-access-relay-node.mjs";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  WEB_ACCESS_RELAY_FRAME_VERSION,
  WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES,
  WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  generatePairingCode,
} = await import("../../../packages/shared/src/web-access-relay.ts");

async function hostAndClient(relay, room) {
  const host = await openRelaySocket(
    `${relay.wsUrl}/ws?role=host&room=${encodeURIComponent(room)}&token=device-${room}`,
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
  );
  const response = await fetch(`${relay.url}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  const paired = await response.json();
  const client = await openRelaySocket(
    `${relay.wsUrl}/ws?role=client&room=${encodeURIComponent(room)}&token=${encodeURIComponent(paired.clientToken)}`,
  );
  const joined = await host.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "client_joined",
  );
  return { host, client, joined, paired };
}

test("relay forwards signal frames only between host and the paired client", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client, joined } = await hostAndClient(relay, "room-p2p-signal");

  client.send({
    v: 1,
    id: 7,
    type: "signal",
    signal: { kind: "offer", description: { type: "offer", sdp: "v=0 from client" } },
  });
  const toHost = await host.waitForMessage(
    (frame) => frame.type === "signal" && frame.id === 7,
  );
  assert.deepEqual(toHost, {
    v: 1,
    id: 7,
    type: "signal",
    clientId: joined.clientId,
    signal: { kind: "offer", description: { type: "offer", sdp: "v=0 from client" } },
  });

  host.send({
    v: 1,
    id: 0,
    type: "signal",
    clientId: joined.clientId,
    signal: { kind: "answer", description: { type: "answer", sdp: "v=0 from host" } },
  });
  const toClient = await client.waitForMessage(
    (frame) => frame.type === "signal",
  );
  assert.deepEqual(toClient, {
    v: 1,
    id: 0,
    type: "signal",
    signal: { kind: "answer", description: { type: "answer", sdp: "v=0 from host" } },
  });

  // Host signals aimed at an unknown client are dropped.
  host.send({
    v: 1,
    id: 0,
    type: "signal",
    clientId: "not-a-paired-client",
    signal: { kind: "answer", description: { type: "answer", sdp: "ignored" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    client.messages.some((frame) => frame.type === "signal"),
    false,
  );

  // Normal request/response frames still route unchanged.
  client.send({
    v: 1,
    id: 8,
    type: "req",
    method: "GET",
    path: "/api/sessions",
  });
  const request = await host.waitForMessage(
    (frame) => frame.type === "req" && frame.id === 8,
  );
  assert.equal(request.clientId, joined.clientId);
  host.send({
    v: 1,
    id: 8,
    type: "res",
    status: 200,
    body: { sessions: [] },
    clientId: request.clientId,
  });
  const response = await client.waitForMessage(
    (frame) => frame.type === "res" && frame.id === 8,
  );
  assert.deepEqual(response.body, { sessions: [] });

  client.close();
  const left = await host.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "client_left",
  );
  assert.equal(left.clientId, joined.clientId);
  host.close();
  await Promise.all([client.waitForClose(), host.waitForClose()]);
});

test("revoked clients cannot send or receive signals", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client, joined, paired } = await hostAndClient(
    relay,
    "room-p2p-revoke",
  );
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "revoke_client",
    clientId: joined.clientId,
  });
  await client.waitForMessage(
    (frame) => frame.type === "event" && frame.event === "revoked",
  );
  await client.waitForClose();

  host.send({
    v: 1,
    id: 0,
    type: "signal",
    clientId: joined.clientId,
    signal: { kind: "answer", description: { type: "answer", sdp: "late" } },
  });
  await assert.rejects(
    () =>
      openRelaySocket(
        `${relay.wsUrl}/ws?role=client&room=room-p2p-revoke&token=${encodeURIComponent(paired.clientToken)}`,
      ),
    /401/,
  );
  assert.equal(
    relay.hub.snapshot().rooms["room-p2p-revoke"].clientTokens[
      paired.clientToken
    ],
    undefined,
  );
  host.close();
  await host.waitForClose();
});

test("signals over 16 KiB are rejected without reaching the peer", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client } = await hostAndClient(relay, "room-p2p-size");
  const oversized = "x".repeat(WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES + 128);
  const frame = JSON.stringify({
    v: 1,
    id: 9,
    type: "signal",
    signal: {
      kind: "offer",
      description: { type: "offer", sdp: oversized },
    },
  });
  assert.ok(Buffer.byteLength(frame) > WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES);
  client.send(JSON.parse(frame));
  const close = await client.waitForClose();
  assert.equal(close.code, 1009);
  assert.equal(
    host.messages.some((message) => message.type === "signal"),
    false,
  );

  // Oversized host signals are dropped too; the client remains usable.
  host.send({
    v: 1,
    id: 0,
    type: "signal",
    clientId: undefined,
    signal: {
      kind: "answer",
      description: { type: "answer", sdp: oversized },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  host.close();
  await host.waitForClose();
});

test("host live events reach only the targeted paired client without clientId", async (t) => {
  const relay = await startNodeRelay();
  t.after(() => relay.close());
  const { host, client, joined } = await hostAndClient(relay, "room-live-events");
  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "live.frame",
    clientId: joined.clientId,
    streamId: "live-1",
    seq: 1,
    mime: "image/jpeg",
    width: 10,
    height: 20,
    data: "anBn",
    ts: 123,
  });
  const frame = await client.waitForMessage(
    (candidate) => candidate.type === "event" && candidate.event === "live.frame",
  );
  assert.deepEqual(frame, {
    v: 1,
    id: 0,
    type: "event",
    event: "live.frame",
    streamId: "live-1",
    seq: 1,
    mime: "image/jpeg",
    width: 10,
    height: 20,
    data: "anBn",
    ts: 123,
  });
  assert.equal("clientId" in frame, false);

  host.send({
    v: 1,
    id: 0,
    type: "event",
    event: "live.annotate",
    clientId: "not-a-paired-client",
    x: 1,
    y: 2,
    kind: "click",
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    client.messages.filter(
      (candidate) => candidate.type === "event" && candidate.event === "live.annotate",
    ).length,
    0,
  );
  host.close();
  client.close();
  await Promise.all([host.waitForClose(), client.waitForClose()]);
});
