import {
  DEFAULT_WEB_ACCESS_STUN_URLS,
  WEB_ACCESS_P2P_CHANNEL_LABEL,
  WEB_ACCESS_P2P_MAX_CONNECTIONS,
  WEB_ACCESS_RELAY_FRAME_VERSION,
  WEB_ACCESS_RELAY_MAX_FRAME_BYTES,
  isP2PDescriptionSignal,
  liveEventToRelayEventFrame,
  type WebAccessLiveEvent,
  type WebAccessP2PConnectionCounts,
  type WebAccessP2PSignal,
} from "@pi-desktop/shared";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { handleRelayRequestFrame } from "../relay-request";
import type { WebAccessRequestHandler } from "../server";

const DISCONNECT_GRACE_MS = 5_000;

export type WebAccessP2PLog = (
  level: "info" | "warn" | "error",
  message: string,
  data?: unknown,
) => void;

export type WebAccessP2PManagerOptions = {
  handler: WebAccessRequestHandler;
  stunUrls?: readonly string[];
  sendSignal: (
    clientId: string,
    signal: WebAccessP2PSignal | Record<string, unknown>,
  ) => void;
  log?: WebAccessP2PLog;
  onStatusChange?: () => void;
  createPeerConnection?: () => RTCPeerConnection;
  maxConnections?: number;
};

type PeerSlot = {
  clientId: string;
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  channelOpen: boolean;
  answerSent: boolean;
  outgoingCandidates: Array<Record<string, unknown> | null>;
  closed: boolean;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function messageText(data: unknown): string | null {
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

/**
 * Host-side WebRTC P2P peer manager. One RTCPeerConnection per paired client
 * id; signaling arrives only from the authenticated relay room, and every
 * DataChannel request runs through the same WebAccessRequestHandler as LAN
 * and relay requests.
 */
export class WebAccessP2PManager {
  private readonly handler: WebAccessRequestHandler;
  private readonly sendSignal: WebAccessP2PManagerOptions["sendSignal"];
  private readonly log?: WebAccessP2PLog;
  private readonly onStatusChange?: () => void;
  private readonly createPeerConnection: () => RTCPeerConnection;
  private readonly maxConnections: number;
  private readonly slots = new Map<string, PeerSlot>();
  private readonly queues = new Map<string, Promise<void>>();
  private epoch = 0;

  constructor(options: WebAccessP2PManagerOptions) {
    this.handler = options.handler;
    this.sendSignal = options.sendSignal;
    this.log = options.log;
    this.onStatusChange = options.onStatusChange;
    this.maxConnections =
      options.maxConnections ?? WEB_ACCESS_P2P_MAX_CONNECTIONS;
    const stunUrls =
      options.stunUrls === undefined
        ? [...DEFAULT_WEB_ACCESS_STUN_URLS]
        : [...options.stunUrls];
    this.createPeerConnection =
      options.createPeerConnection ??
      (() =>
        new RTCPeerConnection({
          iceServers: stunUrls.map((urls) => ({ urls })),
          compatibility: "standard",
          iceUseDefaultStunServer: false,
          maxMessageSize: WEB_ACCESS_RELAY_MAX_FRAME_BYTES,
        }));
  }

  getStatus(): WebAccessP2PConnectionCounts {
    let connecting = 0;
    let connected = 0;
    for (const slot of this.slots.values()) {
      if (!slot.closed && slot.channelOpen) connected += 1;
      else connecting += 1;
    }
    return { connecting, connected };
  }

  hasOpenChannel(clientId: string): boolean {
    const slot = this.slots.get(clientId);
    return Boolean(
      slot &&
        !slot.closed &&
        slot.channelOpen &&
        slot.channel &&
        slot.channel.readyState === "open",
    );
  }

  /** Push one live event over the client's open DataChannel. */
  async sendEvent(clientId: string, event: WebAccessLiveEvent): Promise<void> {
    const slot = this.slots.get(clientId);
    if (
      !slot ||
      slot.closed ||
      !slot.channelOpen ||
      !slot.channel ||
      slot.channel.readyState !== "open"
    ) {
      throw new Error("P2P channel is not open");
    }
    try {
      slot.channel.send(JSON.stringify(liveEventToRelayEventFrame(event)));
    } catch (error) {
      this.closeSlot(slot);
      throw error;
    }
  }

  /** Process one signal in order for its relay-authenticated client id. */
  handleSignal(clientId: string, signal: unknown): Promise<void> {
    if (typeof clientId !== "string" || !clientId) return Promise.resolve();
    const epoch = this.epoch;
    const previous = this.queues.get(clientId) ?? Promise.resolve();
    let current!: Promise<void>;
    current = previous
      .catch(() => undefined)
      .then(() => this.processSignal(clientId, signal, epoch))
      .catch((error) => {
        this.log?.("warn", "Web access P2P signal handling failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (this.queues.get(clientId) === current) {
          this.queues.delete(clientId);
        }
      });
    this.queues.set(clientId, current);
    return current;
  }

  closeClient(clientId: string): void {
    const slot = this.slots.get(clientId);
    if (slot) this.closeSlot(slot);
  }

  closeAll(): void {
    this.epoch += 1;
    this.queues.clear();
    for (const slot of [...this.slots.values()]) {
      this.closeSlot(slot);
    }
  }

  private notify(): void {
    try {
      this.onStatusChange?.();
    } catch {
      // Status listeners are UI hooks; ignore individual failures.
    }
  }

  private sendSignalSafe(
    clientId: string,
    signal: WebAccessP2PSignal | Record<string, unknown>,
  ): void {
    try {
      this.sendSignal(clientId, signal);
    } catch (error) {
      this.log?.("warn", "Web access P2P signal send failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private reject(clientId: string, code: string, reason: string): void {
    this.sendSignalSafe(clientId, { kind: "reject", code, reason });
  }

  private createSlot(clientId: string): PeerSlot {
    const pc = this.createPeerConnection();
    const slot: PeerSlot = {
      clientId,
      pc,
      channel: null,
      channelOpen: false,
      answerSent: false,
      outgoingCandidates: [],
      closed: false,
      disconnectTimer: null,
    };
    pc.onDataChannel.subscribe((channel) => this.attachChannel(slot, channel));
    pc.onIceCandidate.subscribe((candidate) => {
      if (slot.closed) return;
      let payload: Record<string, unknown> | null = null;
      if (candidate) {
        try {
          const json = candidate.toJSON();
          if (!isRecord(json)) return;
          payload = json;
        } catch {
          return;
        }
      }
      if (!slot.answerSent) {
        slot.outgoingCandidates.push(payload);
        return;
      }
      this.sendSignalSafe(slot.clientId, {
        kind: "candidate",
        candidate: payload,
      });
    });
    pc.connectionStateChange.subscribe((state) => {
      if (slot.closed) return;
      if (state === "connected") {
        if (slot.disconnectTimer) {
          clearTimeout(slot.disconnectTimer);
          slot.disconnectTimer = null;
        }
        return;
      }
      if (state === "failed" || state === "closed") {
        this.closeSlot(slot);
        return;
      }
      if (state === "disconnected" && !slot.disconnectTimer) {
        slot.disconnectTimer = setTimeout(() => {
          slot.disconnectTimer = null;
          if (!slot.closed) this.closeSlot(slot);
        }, DISCONNECT_GRACE_MS);
        slot.disconnectTimer.unref?.();
      }
    });
    return slot;
  }

  private attachChannel(slot: PeerSlot, channel: RTCDataChannel): void {
    if (
      slot.closed ||
      (channel.label && channel.label !== WEB_ACCESS_P2P_CHANNEL_LABEL) ||
      (slot.channel && slot.channel !== channel)
    ) {
      try {
        channel.close();
      } catch {
        // Already closed.
      }
      return;
    }
    slot.channel = channel;
    const markOpen = () => {
      if (slot.closed || slot.channel !== channel || slot.channelOpen) return;
      slot.channelOpen = true;
      this.notify();
    };
    channel.onopen = markOpen;
    channel.onclose = () => {
      if (!slot.closed && slot.channel === channel) this.closeSlot(slot);
    };
    channel.onerror = () => {
      if (!slot.closed && slot.channel === channel) this.closeSlot(slot);
    };
    channel.onMessage.subscribe((message) => {
      void this.handleChannelMessage(slot, channel, message);
    });
    if (channel.readyState === "open") markOpen();
  }

  private closeSlot(slot: PeerSlot): void {
    if (slot.closed) return;
    slot.closed = true;
    if (slot.disconnectTimer) {
      clearTimeout(slot.disconnectTimer);
      slot.disconnectTimer = null;
    }
    if (this.slots.get(slot.clientId) === slot) {
      this.slots.delete(slot.clientId);
    }
    try {
      slot.channel?.close();
    } catch {
      // Already closed.
    }
    try {
      slot.pc.close();
    } catch {
      // Already closed.
    }
    this.notify();
  }

  private async handleChannelMessage(
    slot: PeerSlot,
    channel: RTCDataChannel,
    message: unknown,
  ): Promise<void> {
    if (slot.closed || slot.channel !== channel) return;
    const text = messageText(message);
    if (text === null) return;
    if (Buffer.byteLength(text, "utf8") > WEB_ACCESS_RELAY_MAX_FRAME_BYTES) {
      this.closeSlot(slot);
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (
      !isRecord(frame) ||
      frame.v !== WEB_ACCESS_RELAY_FRAME_VERSION ||
      frame.type !== "req"
    ) {
      return;
    }
    await handleRelayRequestFrame(this.handler, frame, (reply) => {
      if (
        slot.closed ||
        slot.channel !== channel ||
        !slot.channelOpen ||
        channel.readyState !== "open"
      ) {
        return;
      }
      try {
        channel.send(JSON.stringify(reply));
      } catch {
        this.closeSlot(slot);
      }
    });
  }

  private async processSignal(
    clientId: string,
    signal: unknown,
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.epoch || !isRecord(signal)) return;
    const kind = signal.kind;
    if (kind === "bye") {
      this.closeClient(clientId);
      return;
    }
    if (kind === "offer") {
      if (!isP2PDescriptionSignal(signal, "offer")) {
        this.reject(clientId, "INVALID_SIGNAL", "invalid offer");
        return;
      }
      const existing = this.slots.get(clientId);
      if (existing) this.closeSlot(existing);
      if (this.slots.size >= this.maxConnections) {
        this.reject(clientId, "P2P_FULL", "too many P2P connections");
        return;
      }
      let slot: PeerSlot;
      try {
        slot = this.createSlot(clientId);
        this.slots.set(clientId, slot);
        this.notify();
      } catch (error) {
        this.reject(
          clientId,
          "P2P_FAILED",
          error instanceof Error ? error.message : "peer connection failed",
        );
        return;
      }
      try {
        await slot.pc.setRemoteDescription(
          signal.description as Parameters<
            RTCPeerConnection["setRemoteDescription"]
          >[0],
        );
        if (slot.closed || epoch !== this.epoch) return;
        const answer = await slot.pc.createAnswer();
        if (slot.closed || epoch !== this.epoch) return;
        await slot.pc.setLocalDescription(
          answer as Parameters<RTCPeerConnection["setLocalDescription"]>[0],
        );
        if (slot.closed || epoch !== this.epoch) return;
        const local = slot.pc.localDescription
          ? slot.pc.localDescription.toJSON()
          : answer;
        slot.answerSent = true;
        this.sendSignalSafe(clientId, {
          kind: "answer",
          description: local,
        });
        const queued = slot.outgoingCandidates.splice(0);
        for (const candidate of queued) {
          this.sendSignalSafe(clientId, {
            kind: "candidate",
            candidate,
          });
        }
      } catch (error) {
        if (this.slots.get(clientId) === slot) this.closeSlot(slot);
        this.log?.("warn", "Web access P2P negotiation failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        this.reject(clientId, "P2P_FAILED", "negotiation failed");
      }
      return;
    }
    if (kind === "candidate") {
      const slot = this.slots.get(clientId);
      if (!slot || slot.closed) return;
      const raw = signal.candidate;
      if (raw !== null && (!isRecord(raw) || Array.isArray(raw))) return;
      try {
        await slot.pc.addIceCandidate(
          raw as Parameters<RTCPeerConnection["addIceCandidate"]>[0],
        );
      } catch (error) {
        this.log?.("info", "Web access P2P ignored a remote candidate", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
