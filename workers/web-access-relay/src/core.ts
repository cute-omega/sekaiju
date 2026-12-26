/**
 * Pure room state machine for the Cloudflare Worker relay.
 *
 * This module has no Cloudflare runtime dependency: the Durable Object and the
 * Node test adapter both drive the same {@link RelayHub} instance. It owns
 * room bindings, pairing codes, client revocation, frame size/rate limits, and
 * client-to-host request routing; it never logs frame contents or tokens.
 */
import {
  WEB_ACCESS_RELAY_CLIENT_TOKEN_BYTES,
  WEB_ACCESS_RELAY_FRAME_VERSION,
  WEB_ACCESS_RELAY_MAX_CLIENTS,
  WEB_ACCESS_RELAY_MAX_FRAME_BYTES,
  WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND,
  WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES,
  WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  WEB_ACCESS_RELAY_PAIR_RATE_LIMIT,
  WEB_ACCESS_RELAY_PAIR_RATE_WINDOW_MS,
  normalizePairingCode,
  randomBase64Url,
  type WebAccessRelayFrameId,
} from "../../../packages/shared/src/web-access-relay.ts";
import {
  WEB_ACCESS_LIVE_EVENT_ANNOTATE as LIVE_EVENT_ANNOTATE,
  WEB_ACCESS_LIVE_EVENT_FRAME as LIVE_EVENT_FRAME,
} from "../../../packages/shared/src/web-access-live.ts";

export type RelayPeer = {
  id: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
};

export type RelayFailure = {
  ok: false;
  status: number;
  code: string;
  error: string;
};

export type RelayAttachResult =
  | { ok: true; clientId?: string }
  | RelayFailure;

export type RelayPairResult =
  | { ok: true; clientToken: string; room: string }
  | RelayFailure;

export type RelayCodeResult =
  | { ok: true; expiresAt: number }
  | RelayFailure;

export type RelayRoomSnapshot = {
  deviceToken: string;
  clientTokens: Record<string, string>;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
};

export type RelayHubSnapshot = {
  rooms: Record<string, RelayRoomSnapshot>;
};

export type RelayHubOptions = {
  now?: () => number;
  randomToken?: () => string;
  randomClientId?: () => string;
  initialSnapshot?: RelayHubSnapshot;
  onChange?: (snapshot: RelayHubSnapshot) => void;
  pairRateLimit?: number;
  pairRateWindowMs?: number;
  maxClientsPerRoom?: number;
  maxFrameBytes?: number;
  maxFramesPerSecond?: number;
  pairingTtlMs?: number;
};

type ActiveClient = {
  clientId: string;
  token: string;
  peer: RelayPeer;
  windowStart: number;
  windowCount: number;
};

type PendingRequest = {
  clientId: string;
  id: WebAccessRelayFrameId;
};

type RoomState = {
  id: string;
  deviceToken: string;
  clientTokens: Map<string, string>;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  host: { connectionId: string; peer: RelayPeer } | null;
  clients: Map<string, ActiveClient>;
  pending: Map<string, PendingRequest>;
};

type RateEntry = {
  windowStart: number;
  count: number;
};

const textEncoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFrameId(value: unknown): value is WebAccessRelayFrameId {
  return (
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "string"
  );
}

function isValidRoomId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function safeStringEqual(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return diff === 0;
}

function byteLength(raw: string): number {
  return textEncoder.encode(raw).byteLength;
}

function failure(
  status: number,
  code: string,
  error: string,
): RelayFailure {
  return { ok: false, status, code, error };
}

export class RelayHub {
  private readonly rooms = new Map<string, RoomState>();
  private readonly pairFailures = new Map<string, RateEntry>();
  private readonly now: () => number;
  private readonly randomToken: () => string;
  private readonly randomClientId: () => string;
  private readonly onChange?: (snapshot: RelayHubSnapshot) => void;
  private readonly pairRateLimit: number;
  private readonly pairRateWindowMs: number;
  private readonly maxClientsPerRoom: number;
  private readonly maxFrameBytes: number;
  private readonly maxFramesPerSecond: number;
  private readonly pairingTtlMs: number;

  constructor(options: RelayHubOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.randomToken =
      options.randomToken ??
      (() => randomBase64Url(WEB_ACCESS_RELAY_CLIENT_TOKEN_BYTES));
    this.randomClientId =
      options.randomClientId ?? (() => randomBase64Url(12));
    this.onChange = options.onChange;
    this.pairRateLimit =
      options.pairRateLimit ?? WEB_ACCESS_RELAY_PAIR_RATE_LIMIT;
    this.pairRateWindowMs =
      options.pairRateWindowMs ?? WEB_ACCESS_RELAY_PAIR_RATE_WINDOW_MS;
    this.maxClientsPerRoom =
      options.maxClientsPerRoom ?? WEB_ACCESS_RELAY_MAX_CLIENTS;
    this.maxFrameBytes =
      options.maxFrameBytes ?? WEB_ACCESS_RELAY_MAX_FRAME_BYTES;
    this.maxFramesPerSecond =
      options.maxFramesPerSecond ?? WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND;
    this.pairingTtlMs =
      options.pairingTtlMs ?? WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS;
    if (options.initialSnapshot) this.restore(options.initialSnapshot);
  }

  private restore(snapshot: RelayHubSnapshot): void {
    if (!isRecord(snapshot) || !isRecord(snapshot.rooms)) return;
    for (const [roomId, raw] of Object.entries(snapshot.rooms)) {
      if (!isValidRoomId(roomId) || !isRecord(raw)) continue;
      if (typeof raw.deviceToken !== "string" || !raw.deviceToken) continue;
      const clientTokens = new Map<string, string>();
      if (isRecord(raw.clientTokens)) {
        for (const [token, clientId] of Object.entries(raw.clientTokens)) {
          if (typeof clientId === "string" && clientId) {
            clientTokens.set(token, clientId);
          }
        }
      }
      const pairingCode =
        typeof raw.pairingCode === "string"
          ? normalizePairingCode(raw.pairingCode)
          : null;
      const pairingExpiresAt =
        typeof raw.pairingExpiresAt === "number" &&
        Number.isFinite(raw.pairingExpiresAt)
          ? raw.pairingExpiresAt
          : null;
      this.rooms.set(roomId, {
        id: roomId,
        deviceToken: raw.deviceToken,
        clientTokens,
        pairingCode: pairingCode && pairingExpiresAt ? pairingCode : null,
        pairingExpiresAt: pairingCode && pairingExpiresAt ? pairingExpiresAt : null,
        host: null,
        clients: new Map(),
        pending: new Map(),
      });
    }
  }

  snapshot(): RelayHubSnapshot {
    const rooms: Record<string, RelayRoomSnapshot> = {};
    for (const [roomId, room] of this.rooms) {
      rooms[roomId] = {
        deviceToken: room.deviceToken,
        clientTokens: Object.fromEntries(room.clientTokens),
        pairingCode: room.pairingCode,
        pairingExpiresAt: room.pairingExpiresAt,
      };
    }
    return { rooms };
  }

  private persist(): void {
    try {
      this.onChange?.(this.snapshot());
    } catch {
      // Persistence is best effort; the active in-memory state stays authoritative.
    }
  }

  preflightHost(roomId: unknown, deviceToken: unknown): RelayAttachResult {
    if (!isValidRoomId(roomId) || !isToken(deviceToken)) {
      return failure(400, "INVALID_PARAMS", "invalid host connection");
    }
    const room = this.rooms.get(roomId);
    if (room && !safeStringEqual(deviceToken, room.deviceToken)) {
      return failure(401, "UNAUTHORIZED", "unauthorized");
    }
    return { ok: true };
  }

  preflightClient(roomId: unknown, clientToken: unknown): RelayAttachResult {
    if (!isValidRoomId(roomId) || !isToken(clientToken)) {
      return failure(401, "UNAUTHORIZED", "unauthorized");
    }
    const room = this.rooms.get(roomId);
    if (!room) return failure(401, "UNAUTHORIZED", "unauthorized");
    const clientId = room.clientTokens.get(clientToken);
    if (!clientId) return failure(401, "UNAUTHORIZED", "unauthorized");
    if (!room.host) return failure(503, "HOST_OFFLINE", "host offline");
    const existing = [...room.clients.values()].find(
      (client) => client.token === clientToken,
    );
    if (!existing && room.clients.size >= this.maxClientsPerRoom) {
      return failure(503, "ROOM_FULL", "room is full");
    }
    return { ok: true, clientId };
  }

  attachHost(
    roomId: unknown,
    deviceToken: unknown,
    peer: RelayPeer,
  ): RelayAttachResult {
    const check = this.preflightHost(roomId, deviceToken);
    if (!check.ok) return check;
    if (!isValidRoomId(roomId) || !isToken(deviceToken)) {
      return failure(400, "INVALID_PARAMS", "invalid host connection");
    }
    let room = this.rooms.get(roomId);
    const created = !room;
    if (!room) {
      room = {
        id: roomId,
        deviceToken,
        clientTokens: new Map(),
        pairingCode: null,
        pairingExpiresAt: null,
        host: null,
        clients: new Map(),
        pending: new Map(),
      };
      this.rooms.set(roomId, room);
    }
    const previousHost = room.host;
    room.host = { connectionId: peer.id, peer };
    if (previousHost && previousHost.connectionId !== peer.id) {
      this.safeClose(previousHost.peer, 1012, "replaced");
    }
    if (created) this.persist();
    return { ok: true };
  }

  attachClient(
    roomId: unknown,
    clientToken: unknown,
    peer: RelayPeer,
  ): RelayAttachResult {
    const check = this.preflightClient(roomId, clientToken);
    if (!check.ok) return check;
    if (!isValidRoomId(roomId) || !isToken(clientToken) || !check.clientId) {
      return failure(401, "UNAUTHORIZED", "unauthorized");
    }
    const room = this.rooms.get(roomId);
    if (!room) return failure(401, "UNAUTHORIZED", "unauthorized");
    const clientId = check.clientId;
    const existing = room.clients.get(clientId);
    if (existing) {
      this.clearPendingForClient(room, clientId);
      if (existing.peer.id !== peer.id) {
        room.clients.delete(clientId);
        this.safeClose(existing.peer, 1012, "replaced");
      }
    }
    room.clients.set(clientId, {
      clientId,
      token: clientToken,
      peer,
      windowStart: -1,
      windowCount: 0,
    });
    if (room.host) {
      this.sendFrame(room.host.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: 0,
        type: "event",
        event: "client_joined",
        clientId,
      });
    }
    return { ok: true, clientId };
  }

  handlePeerClose(peerId: string): void {
    for (const room of this.rooms.values()) {
      if (room.host?.connectionId === peerId) {
        this.invalidateHostRoom(room);
        return;
      }
      for (const [clientId, client] of room.clients) {
        if (client.peer.id !== peerId) continue;
        room.clients.delete(clientId);
        this.clearPendingForClient(room, clientId);
        this.notifyClientLeft(room, clientId);
        return;
      }
    }
  }

  private notifyClientLeft(room: RoomState, clientId: string): void {
    if (!room.host) return;
    this.sendFrame(room.host.peer, {
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: 0,
      type: "event",
      event: "client_left",
      clientId,
    });
  }

  pair(rawCode: unknown, clientKey: unknown): RelayPairResult {
    const now = this.now();
    const key =
      typeof clientKey === "string" && clientKey.trim()
        ? clientKey.trim().slice(0, 128)
        : "unknown";
    const existing = this.pairFailures.get(key);
    let entry: RateEntry;
    if (
      !existing ||
      now - existing.windowStart >= this.pairRateWindowMs
    ) {
      entry = { windowStart: now, count: 0 };
      this.pairFailures.set(key, entry);
      if (this.pairFailures.size > 1024) this.prunePairFailures(now);
    } else {
      entry = existing;
    }
    if (entry.count >= this.pairRateLimit) {
      return failure(429, "RATE_LIMITED", "too many pairing attempts");
    }
    const recordFailure = () => {
      entry.count += 1;
    };
    const code = normalizePairingCode(rawCode);
    if (!code) {
      recordFailure();
      return failure(400, "PAIR_CODE_INVALID", "invalid pairing code");
    }
    let target: RoomState | null = null;
    for (const room of this.rooms.values()) {
      if (room.pairingCode === code) {
        target = room;
        break;
      }
    }
    if (!target) {
      recordFailure();
      return failure(400, "PAIR_CODE_INVALID", "invalid pairing code");
    }
    if (
      target.pairingExpiresAt === null ||
      now >= target.pairingExpiresAt
    ) {
      target.pairingCode = null;
      target.pairingExpiresAt = null;
      this.persist();
      recordFailure();
      return failure(410, "PAIR_CODE_EXPIRED", "pairing code expired");
    }
    if (!target.host) {
      recordFailure();
      return failure(400, "PAIR_CODE_INVALID", "invalid pairing code");
    }
    let token = "";
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = this.randomToken();
      if (isToken(candidate) && !target.clientTokens.has(candidate)) {
        token = candidate;
        break;
      }
    }
    if (!token) {
      return failure(503, "INTERNAL", "could not allocate client token");
    }
    const usedClientIds = new Set(target.clientTokens.values());
    let clientId = "";
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = this.randomClientId();
      if (
        isValidRoomId(candidate) &&
        !target.clients.has(candidate) &&
        !usedClientIds.has(candidate)
      ) {
        clientId = candidate;
        break;
      }
    }
    if (!clientId) {
      return failure(503, "INTERNAL", "could not allocate client id");
    }
    target.clientTokens.set(token, clientId);
    target.pairingCode = null;
    target.pairingExpiresAt = null;
    this.pairFailures.delete(key);
    this.persist();
    return { ok: true, clientToken: token, room: target.id };
  }

  registerPairingCodeForHost(
    peerId: string,
    rawCode: unknown,
    requestedExpiresAt?: unknown,
  ): RelayCodeResult {
    const room = this.roomForHostPeer(peerId);
    if (!room) return failure(403, "UNAUTHORIZED", "not host");
    return this.registerPairingCode(room, rawCode, requestedExpiresAt);
  }

  private registerPairingCode(
    room: RoomState,
    rawCode: unknown,
    requestedExpiresAt?: unknown,
  ): RelayCodeResult {
    const code = normalizePairingCode(rawCode);
    if (!code) return failure(400, "INVALID_PARAMS", "invalid pairing code");
    const now = this.now();
    let expiresAt =
      typeof requestedExpiresAt === "number" &&
      Number.isFinite(requestedExpiresAt)
        ? requestedExpiresAt
        : now + this.pairingTtlMs;
    expiresAt = Math.min(expiresAt, now + this.pairingTtlMs);
    if (expiresAt <= now) {
      return failure(400, "INVALID_PARAMS", "pairing code already expired");
    }
    room.pairingCode = code;
    room.pairingExpiresAt = expiresAt;
    this.persist();
    return { ok: true, expiresAt };
  }

  revokeClientForHost(peerId: string, clientId: unknown): RelayAttachResult {
    const room = this.roomForHostPeer(peerId);
    if (!room) return failure(403, "UNAUTHORIZED", "not host");
    if (typeof clientId !== "string" || !clientId) {
      return failure(400, "INVALID_PARAMS", "clientId is required");
    }
    this.revokeClient(room, clientId);
    return { ok: true, clientId };
  }

  revokeClientsForHost(
    peerId: string,
    options: { code?: unknown; expiresAt?: unknown } = {},
  ): RelayAttachResult {
    const room = this.roomForHostPeer(peerId);
    if (!room) return failure(403, "UNAUTHORIZED", "not host");
    this.revokeAllClients(room);
    if (options.code !== undefined) {
      const result = this.registerPairingCode(
        room,
        options.code,
        options.expiresAt,
      );
      if (!result.ok) return result;
    }
    return { ok: true };
  }

  sendGrantForHost(
    peerId: string,
    clientId: unknown,
    token: unknown,
    stunUrls?: unknown,
  ): RelayAttachResult {
    const room = this.roomForHostPeer(peerId);
    if (!room) return failure(403, "UNAUTHORIZED", "not host");
    if (typeof clientId !== "string" || !isToken(token)) {
      return failure(400, "INVALID_PARAMS", "invalid grant");
    }
    const client = room.clients.get(clientId);
    if (!client) return failure(404, "NOT_FOUND", "client not found");
    this.sendFrame(client.peer, {
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: 0,
      type: "event",
      event: "grant",
      token,
      ...(Array.isArray(stunUrls)
        ? {
            stunUrls: stunUrls
              .filter((url): url is string => typeof url === "string")
              .slice(0, 8),
          }
        : {}),
    });
    return { ok: true, clientId };
  }

  handleHostFrame(peerId: string, raw: string): void {
    const room = this.roomForHostPeer(peerId);
    if (!room) return;
    if (byteLength(raw) > this.maxFrameBytes) {
      const hostPeer = room.host.peer;
      this.safeClose(hostPeer, 1009, "frame too large");
      this.invalidateHostRoom(room);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed) || parsed.v !== WEB_ACCESS_RELAY_FRAME_VERSION) {
      return;
    }
    const type = parsed.type;
    if (type === "event") {
      const event = parsed.event;
      if (event === "pairing_code") {
        this.registerPairingCode(room, parsed.code, parsed.expiresAt);
        return;
      }
      if (event === "revoke_client") {
        if (typeof parsed.clientId === "string") {
          this.revokeClient(room, parsed.clientId);
        }
        return;
      }
      if (event === "revoke_clients") {
        const code = parsed.code;
        const expiresAt = parsed.expiresAt;
        this.revokeAllClients(room);
        if (code !== undefined) {
          this.registerPairingCode(room, code, expiresAt);
        }
        return;
      }
      if (event === "grant") {
        if (typeof parsed.clientId === "string" && isToken(parsed.token)) {
          const client = room.clients.get(parsed.clientId);
          if (client) {
            this.sendFrame(client.peer, {
              v: WEB_ACCESS_RELAY_FRAME_VERSION,
              id: 0,
              type: "event",
              event: "grant",
              token: parsed.token,
              ...(Array.isArray(parsed.stunUrls)
                ? {
                    stunUrls: parsed.stunUrls
                      .filter((url): url is string => typeof url === "string")
                      .slice(0, 8),
                  }
                : {}),
            });
          }
        }
        return;
      }
      if (
        (event === LIVE_EVENT_FRAME || event === LIVE_EVENT_ANNOTATE) &&
        typeof parsed.clientId === "string" &&
        parsed.clientId
      ) {
        const client = room.clients.get(parsed.clientId);
        if (!client) return;
        const forwarded: Record<string, unknown> = {
          v: WEB_ACCESS_RELAY_FRAME_VERSION,
          id: 0,
          type: "event",
          event,
        };
        for (const [key, value] of Object.entries(parsed)) {
          if (
            key === "v" ||
            key === "id" ||
            key === "type" ||
            key === "event" ||
            key === "clientId"
          ) {
            continue;
          }
          forwarded[key] = value;
        }
        this.sendFrame(client.peer, forwarded);
      }
      return;
    }
    if (type === "signal") {
      // Host→client signaling is rejected if oversized, malformed, or aimed
      // at a client that is no longer paired/active in this room.
      if (byteLength(raw) > WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES) return;
      if (!isRecord(parsed.signal)) return;
      if (typeof parsed.clientId !== "string" || !parsed.clientId) return;
      const client = room.clients.get(parsed.clientId);
      if (!client) return;
      this.sendFrame(client.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: isFrameId(parsed.id) ? parsed.id : 0,
        type: "signal",
        signal: parsed.signal,
      });
      return;
    }
    if (type === "res" || type === "err") {
      this.routeHostResponse(room, parsed);
    }
  }

  handleClientFrame(peerId: string, raw: string): void {
    const found = this.clientForPeer(peerId);
    if (!found) return;
    const { room, client } = found;
    if (byteLength(raw) > this.maxFrameBytes) {
      this.detachClient(room, client, 1009, "frame too large");
      return;
    }
    const now = this.now();
    const second = Math.floor(now / 1000);
    if (client.windowStart !== second) {
      client.windowStart = second;
      client.windowCount = 0;
    }
    client.windowCount += 1;
    if (client.windowCount > this.maxFramesPerSecond) {
      this.detachClient(room, client, 1008, "rate limit");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.detachClient(room, client, 1008, "invalid frame");
      return;
    }
    if (
      isRecord(parsed) &&
      parsed.v === WEB_ACCESS_RELAY_FRAME_VERSION &&
      parsed.type === "signal"
    ) {
      if (byteLength(raw) > WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES) {
        this.detachClient(room, client, 1009, "signal too large");
        return;
      }
      if (!isRecord(parsed.signal)) {
        this.detachClient(room, client, 1008, "invalid signal");
        return;
      }
      if (!room.host) return;
      this.sendFrame(room.host.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: isFrameId(parsed.id) ? parsed.id : 0,
        type: "signal",
        signal: parsed.signal,
        clientId: client.clientId,
      });
      return;
    }
    if (
      !isRecord(parsed) ||
      parsed.v !== WEB_ACCESS_RELAY_FRAME_VERSION ||
      parsed.type !== "req" ||
      !isFrameId(parsed.id) ||
      typeof parsed.method !== "string" ||
      !parsed.method.trim() ||
      typeof parsed.path !== "string" ||
      !parsed.path.startsWith("/")
    ) {
      this.sendFrame(client.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: isRecord(parsed) && isFrameId(parsed.id) ? parsed.id : 0,
        type: "err",
        status: 400,
        error: "invalid request frame",
        code: "INVALID_PARAMS",
      });
      return;
    }
    let headers: Record<string, string> | undefined;
    if (parsed.headers !== undefined) {
      if (!isRecord(parsed.headers)) {
        this.sendFrame(client.peer, {
          v: WEB_ACCESS_RELAY_FRAME_VERSION,
          id: parsed.id,
          type: "err",
          status: 400,
          error: "headers must be an object of strings",
          code: "INVALID_PARAMS",
        });
        return;
      }
      const normalized: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.headers)) {
        if (typeof value === "string") normalized[key] = value;
      }
      headers = normalized;
    }
    if (!room.host) {
      this.sendFrame(client.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: parsed.id,
        type: "err",
        status: 503,
        error: "host offline",
        code: "HOST_OFFLINE",
      });
      return;
    }
    room.pending.set(`${client.clientId}:${String(parsed.id)}`, {
      clientId: client.clientId,
      id: parsed.id,
    });
    const forwarded: Record<string, unknown> = {
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: parsed.id,
      type: "req",
      method: parsed.method,
      path: parsed.path,
      clientId: client.clientId,
    };
    if (headers) forwarded.headers = headers;
    if (parsed.body !== undefined) forwarded.body = parsed.body;
    this.sendFrame(room.host.peer, forwarded);
  }

  private routeHostResponse(
    room: RoomState,
    frame: Record<string, unknown>,
  ): void {
    if (!isFrameId(frame.id)) return;
    let clientId: string | null = null;
    if (typeof frame.clientId === "string" && frame.clientId) {
      const key = `${frame.clientId}:${String(frame.id)}`;
      if (!room.pending.has(key)) return;
      clientId = frame.clientId;
    } else {
      const matches: Array<{ key: string; pending: PendingRequest }> = [];
      for (const [key, pending] of room.pending) {
        if (String(pending.id) === String(frame.id)) {
          matches.push({ key, pending });
        }
      }
      if (matches.length !== 1) return;
      const match = matches[0];
      if (!match) return;
      clientId = match.pending.clientId;
      room.pending.delete(match.key);
      const client = room.clients.get(clientId);
      if (!client) return;
      this.forwardHostResponse(client, frame);
      return;
    }
    if (!clientId) return;
    const key = `${clientId}:${String(frame.id)}`;
    room.pending.delete(key);
    const client = room.clients.get(clientId);
    if (!client) return;
    this.forwardHostResponse(client, frame);
  }

  private forwardHostResponse(
    client: ActiveClient,
    frame: Record<string, unknown>,
  ): void {
    if (frame.type === "res") {
      const response: Record<string, unknown> = {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: frame.id,
        type: "res",
      };
      if (typeof frame.status === "number") response.status = frame.status;
      if (frame.body !== undefined) response.body = frame.body;
      this.sendFrame(client.peer, response);
      return;
    }
    if (frame.type === "err") {
      const response: Record<string, unknown> = {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: frame.id,
        type: "err",
        error: typeof frame.error === "string" ? frame.error : "request failed",
        code: typeof frame.code === "string" ? frame.code : "INTERNAL",
      };
      if (typeof frame.status === "number") response.status = frame.status;
      if (frame.conflict !== undefined) response.conflict = frame.conflict;
      this.sendFrame(client.peer, response);
    }
  }

  private roomForHostPeer(peerId: string): RoomState | null {
    for (const room of this.rooms.values()) {
      if (room.host?.connectionId === peerId) return room;
    }
    return null;
  }

  private clientForPeer(
    peerId: string,
  ): { room: RoomState; client: ActiveClient } | null {
    for (const room of this.rooms.values()) {
      for (const client of room.clients.values()) {
        if (client.peer.id === peerId) return { room, client };
      }
    }
    return null;
  }

  private revokeClient(room: RoomState, clientId: string): void {
    const client = room.clients.get(clientId);
    if (!client) return;
    room.clients.delete(clientId);
    room.clientTokens.delete(client.token);
    this.clearPendingForClient(room, clientId);
    this.sendFrame(client.peer, {
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: 0,
      type: "event",
      event: "revoked",
    });
    this.safeClose(client.peer, 1008, "revoked");
    this.notifyClientLeft(room, clientId);
    this.persist();
  }

  private revokeAllClients(room: RoomState): void {
    for (const client of room.clients.values()) {
      this.sendFrame(client.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: 0,
        type: "event",
        event: "revoked",
      });
      this.safeClose(client.peer, 1008, "revoked");
    }
    room.clients.clear();
    room.clientTokens.clear();
    room.pending.clear();
    room.pairingCode = null;
    room.pairingExpiresAt = null;
    this.persist();
  }

  private invalidateHostRoom(room: RoomState): void {
    room.host = null;
    for (const client of room.clients.values()) {
      this.sendFrame(client.peer, {
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: 0,
        type: "event",
        event: "host_disconnected",
      });
      this.safeClose(client.peer, 1012, "host disconnected");
    }
    room.clients.clear();
    room.pending.clear();
    room.clientTokens.clear();
    room.pairingCode = null;
    room.pairingExpiresAt = null;
    this.persist();
  }

  private detachClient(
    room: RoomState,
    client: ActiveClient,
    code: number,
    reason: string,
  ): void {
    const current = room.clients.get(client.clientId);
    if (!current || current.peer.id !== client.peer.id) return;
    room.clients.delete(client.clientId);
    this.clearPendingForClient(room, client.clientId);
    this.notifyClientLeft(room, client.clientId);
    this.safeClose(client.peer, code, reason);
  }

  private clearPendingForClient(room: RoomState, clientId: string): void {
    const prefix = `${clientId}:`;
    for (const key of room.pending.keys()) {
      if (key.startsWith(prefix)) room.pending.delete(key);
    }
  }

  private prunePairFailures(now: number): void {
    for (const [key, entry] of this.pairFailures) {
      if (now - entry.windowStart >= this.pairRateWindowMs) {
        this.pairFailures.delete(key);
      }
    }
  }

  private sendFrame(peer: RelayPeer, frame: unknown): void {
    try {
      peer.send(JSON.stringify(frame));
    } catch {
      // Socket already closed; close handling cleans up the peer.
    }
  }

  private safeClose(peer: RelayPeer, code?: number, reason?: string): void {
    try {
      peer.close(code, reason);
    } catch {
      // Already closed.
    }
  }
}
