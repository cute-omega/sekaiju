import { WebSocket } from "ws";
import type { RTCPeerConnection } from "werift";
import {
  DEFAULT_WEB_ACCESS_STUN_URLS,
  WEB_ACCESS_RELAY_FRAME_VERSION,
  WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  generatePairingCode,
  liveEventToRelayEventFrame,
  webAccessRelaySocketUrl,
  type WebAccessLiveEvent,
  type WebAccessRelayStatus,
} from "@pi-desktop/shared";
import type {
  WebAccessRequestHandler,
} from "./server";
import { handleRelayRequestFrame } from "./relay-request";
import { WebAccessP2PManager } from "./p2p/manager";

export const DEFAULT_RELAY_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RELAY_RECONNECT_MAX_MS = 30_000;
const SOCKET_CLOSE_TIMEOUT_MS = 500;

/** Exponential reconnect delay (attempt 0 = base) capped at maxMs. */
export function relayReconnectDelay(
  attempt: number,
  baseMs: number = DEFAULT_RELAY_RECONNECT_BASE_MS,
  maxMs: number = DEFAULT_RELAY_RECONNECT_MAX_MS,
): number {
  const exponent =
    Number.isFinite(attempt) && attempt > 0
      ? Math.min(Math.floor(attempt), 20)
      : 0;
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export type RelaySocketLike = {
  readyState: number;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: (code?: number, reason?: unknown) => void): unknown;
  on(event: "error", listener: (error?: unknown) => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
};

export type WebAccessRelayLog = (
  level: "info" | "warn" | "error",
  message: string,
  data?: unknown,
) => void;

export type WebAccessRelayTunnelOptions = {
  relayUrl: string;
  roomId: string;
  deviceToken: string;
  handler: WebAccessRequestHandler;
  log?: WebAccessRelayLog;
  socketFactory?: (url: string) => RelaySocketLike;
  now?: () => number;
  randomCode?: () => string;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  pairingTtlMs?: number;
  stunUrls?: readonly string[];
  createPeerConnection?: () => RTCPeerConnection;
  p2pMaxConnections?: number;
  onClientClosed?: (clientId: string) => void;
  onClientsLost?: () => void;
};

type RelayConnectionState = "connecting" | "connected" | "disconnected";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function frameText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Outbound host tunnel for the state-tree relay.
 *
 * Every relayed `req` frame is converted into a {@link WebAccessRequest} and
 * executed by the same handler as the LAN HTTP listener, so authentication,
 * limits, error mapping, and state-tree routes cannot diverge. The device
 * token and the granted access token are never logged or put in status text.
 */
export class WebAccessRelayTunnel {
  private readonly relayUrl: string;
  private readonly roomId: string;
  private readonly deviceToken: string;
  private readonly handler: WebAccessRequestHandler;
  private readonly stunUrls: string[];
  private readonly log?: WebAccessRelayLog;
  private readonly socketFactory: (url: string) => RelaySocketLike;
  private readonly now: () => number;
  private readonly randomCode: () => string;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pairingTtlMs: number;
  private readonly onClientClosed?: (clientId: string) => void;
  private readonly onClientsLost?: () => void;
  private readonly listeners = new Set<(status: WebAccessRelayStatus) => void>();
  private state: RelayConnectionState = "disconnected";
  private error: string | null = null;
  private socket: RelaySocketLike | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;
  private started = false;
  private pairing: { code: string; expiresAt: number } | null = null;
  private readonly p2p: WebAccessP2PManager;

  constructor(options: WebAccessRelayTunnelOptions) {
    this.relayUrl = options.relayUrl;
    this.roomId = options.roomId;
    this.deviceToken = options.deviceToken;
    this.handler = options.handler;
    this.stunUrls = [
      ...(options.stunUrls ?? DEFAULT_WEB_ACCESS_STUN_URLS),
    ];
    this.log = options.log;
    this.socketFactory =
      options.socketFactory ?? ((url) => new WebSocket(url));
    this.now = options.now ?? (() => Date.now());
    this.randomCode = options.randomCode ?? (() => generatePairingCode());
    this.reconnectBaseMs =
      options.reconnectBaseMs ?? DEFAULT_RELAY_RECONNECT_BASE_MS;
    this.reconnectMaxMs =
      options.reconnectMaxMs ?? DEFAULT_RELAY_RECONNECT_MAX_MS;
    this.pairingTtlMs =
      options.pairingTtlMs ?? WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS;
    this.onClientClosed = options.onClientClosed;
    this.onClientsLost = options.onClientsLost;
    this.p2p = new WebAccessP2PManager({
      handler: this.handler,
      stunUrls: this.stunUrls,
      sendSignal: (clientId, signal) => {
        this.sendFrame({
          v: WEB_ACCESS_RELAY_FRAME_VERSION,
          id: 0,
          type: "signal",
          clientId,
          signal,
        });
      },
      log: this.log
        ? (level, message, data) => this.log?.(level, message, data)
        : undefined,
      onStatusChange: () => this.emitStatus(),
      createPeerConnection: options.createPeerConnection,
      maxConnections: options.p2pMaxConnections,
    });
  }

  subscribe(listener: (status: WebAccessRelayStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getStatus(): WebAccessRelayStatus {
    return {
      configured: true,
      relayUrl: this.relayUrl,
      state: this.state,
      connected: this.state === "connected",
      error: this.error,
      pairingCode: this.pairing?.code ?? null,
      pairingExpiresAt: this.pairing?.expiresAt ?? null,
      p2p: this.p2p.getStatus(),
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.ensurePairingCode();
    this.connect();
  }

  /** Send a live event to one paired client over the relay room. */
  sendClientEvent(clientId: string, event: WebAccessLiveEvent): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return false;
    this.sendFrame({
      ...liveEventToRelayEventFrame(event),
      clientId,
    });
    return true;
  }

  /** Prefer the open P2P DataChannel, otherwise use the relay room. */
  sendEventToClient(clientId: string, event: WebAccessLiveEvent): boolean {
    if (this.p2p.hasOpenChannel(clientId)) {
      void this.p2p.sendEvent(clientId, event).catch(() => undefined);
      return true;
    }
    return this.sendClientEvent(clientId, event);
  }

  regeneratePairingCode(): void {
    this.ensurePairingCode(true);
    if (this.socket?.readyState === 1) this.sendPairingCode();
    this.emitStatus();
  }

  revokeAllClients(): void {
    this.ensurePairingCode(true);
    this.p2p.closeAll();
    this.onClientsLost?.();
    if (this.socket?.readyState === 1 && this.pairing) {
      this.sendFrame({
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: 0,
        type: "event",
        event: "revoke_clients",
        code: this.pairing.code,
        expiresAt: this.pairing.expiresAt,
      });
    }
    this.emitStatus();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.p2p.closeAll();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) await this.closeSocket(socket);
    this.pairing = null;
    this.error = null;
    this.state = "disconnected";
    this.emitStatus();
  }

  private ensurePairingCode(force = false): void {
    const now = this.now();
    if (
      !force &&
      this.pairing &&
      now < this.pairing.expiresAt
    ) {
      return;
    }
    this.pairing = {
      code: this.randomCode(),
      expiresAt: now + this.pairingTtlMs,
    };
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    this.setState("connecting", null);
    let socket: RelaySocketLike;
    try {
      const url = webAccessRelaySocketUrl(this.relayUrl, {
        role: "host",
        room: this.roomId,
        token: this.deviceToken,
      });
      socket = this.socketFactory(url);
    } catch {
      this.handleDisconnect("Could not open relay connection");
      return;
    }
    this.socket = socket;
    socket.on("open", () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.ensurePairingCode();
      this.setState("connected", null);
      this.log?.("info", "Web access relay connected");
      this.sendPairingCode();
    });
    socket.on("message", (data) => {
      if (this.socket !== socket) return;
      const text = frameText(data);
      if (text === null) return;
      const frame = parseJsonObject(text);
      if (!frame || frame.v !== WEB_ACCESS_RELAY_FRAME_VERSION) return;
      if (frame.type === "req") {
        void this.handleRequest(frame);
      } else if (
        frame.type === "signal" &&
        typeof frame.clientId === "string" &&
        frame.clientId
      ) {
        void this.p2p.handleSignal(frame.clientId, frame.signal);
      } else if (
        frame.type === "event" &&
        frame.event === "client_joined" &&
        typeof frame.clientId === "string"
      ) {
        void this.sendGrant(frame.clientId);
      } else if (
        frame.type === "event" &&
        frame.event === "client_left" &&
        typeof frame.clientId === "string"
      ) {
        this.p2p.closeClient(frame.clientId);
        this.onClientClosed?.(frame.clientId);
      }
    });
    socket.on("error", () => {
      this.loseSocket(socket, "Relay connection error");
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.handleDisconnect("Relay connection closed");
    });
  }

  private loseSocket(socket: RelaySocketLike, message: string): void {
    if (this.socket !== socket) return;
    this.socket = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
    this.handleDisconnect(message);
  }

  private handleDisconnect(message: string): void {
    this.p2p.closeAll();
    this.onClientsLost?.();
    if (this.stopped) {
      this.setState("disconnected", null);
      return;
    }
    this.setState("disconnected", message);
    this.log?.("warn", "Web access relay disconnected");
    const delay = relayReconnectDelay(
      this.attempt,
      this.reconnectBaseMs,
      this.reconnectMaxMs,
    );
    this.attempt += 1;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  private async closeSocket(socket: RelaySocketLike): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, SOCKET_CLOSE_TIMEOUT_MS);
      timer.unref?.();
      socket.on("close", finish);
      try {
        socket.close();
      } catch {
        finish();
        return;
      }
      if (socket.readyState === 3) finish();
    });
  }

  private setState(next: RelayConnectionState, error: string | null): void {
    this.state = next;
    this.error = error;
    this.emitStatus();
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const listener of [...this.listeners]) {
      try {
        listener(status);
      } catch {
        // Status listeners are UI hooks; ignore individual failures.
      }
    }
  }

  private sendPairingCode(): void {
    if (!this.pairing) return;
    this.sendFrame({
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: 0,
      type: "event",
      event: "pairing_code",
      code: this.pairing.code,
      expiresAt: this.pairing.expiresAt,
    });
  }

  private sendFrame(frame: unknown): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // Close handling takes over on the next socket event.
    }
  }

  private async sendGrant(clientId: string): Promise<void> {
    const token = this.handler.getToken() ?? (await this.handler.ensureToken());
    if (!token || !this.socket) return;
    this.sendFrame({
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: 0,
      type: "event",
      event: "grant",
      clientId,
      token,
      stunUrls: this.stunUrls,
    });
  }

  private async handleRequest(
    frame: Record<string, unknown>,
  ): Promise<void> {
    const clientId =
      typeof frame.clientId === "string" && frame.clientId
        ? frame.clientId
        : undefined;
    await handleRelayRequestFrame(
      this.handler,
      frame,
      (reply) => this.sendFrame(reply),
      clientId,
    );
  }
}
