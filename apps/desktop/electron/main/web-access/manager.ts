import type { RTCPeerConnection } from "werift";
import { networkInterfaces } from "node:os";
import {
  DEFAULT_WEB_ACCESS_SETTINGS,
  DEFAULT_WEB_ACCESS_STUN_URLS,
  normalizeWebAccessSettings,
  type WebAccessRelayStatus,
  type WebAccessSettings,
  type WebAccessStatus,
} from "@pi-desktop/shared";
import {
  WebAccessRequestHandler,
  WebAccessServer,
  WEB_ACCESS_DEFAULT_HOST,
  WEB_ACCESS_LAN_HOST,
  type WebAccessCall,
} from "./server";
import {
  WebAccessRelayCredentialsStore,
} from "./relay-credentials";
import {
  WebAccessRelayTunnel,
  type RelaySocketLike,
  type WebAccessRelayLog,
} from "./relay-tunnel";
import { WebAccessTokenStore } from "./token-store";

export type WebAccessLog = WebAccessRelayLog;

export type WebAccessManagerOptions = {
  dataDir: string;
  call: WebAccessCall;
  staticDir?: string;
  log?: WebAccessLog;
  /** Test seams for the outbound relay tunnel. */
  relaySocketFactory?: (url: string) => RelaySocketLike;
  relayReconnectBaseMs?: number;
  relayReconnectMaxMs?: number;
  relayNow?: () => number;
  relayRandomCode?: () => string;
  createPeerConnection?: () => RTCPeerConnection;
  p2pMaxConnections?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function lanUrls(port: number): string[] {
  const urls = new Set<string>();
  let interfaces: ReturnType<typeof networkInterfaces>;
  try {
    interfaces = networkInterfaces();
  } catch {
    return [];
  }
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (!entry.address || entry.address === "0.0.0.0") continue;
      urls.add(`http://${entry.address}:${port}/`);
    }
  }
  return [...urls];
}

function startErrorMessage(error: unknown, port: number): string {
  const code =
    error && typeof error === "object"
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === "EADDRINUSE") {
    return `Port ${port} is already in use.`;
  }
  if (code === "EACCES") {
    return `Permission denied to listen on port ${port}.`;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return `Could not listen on port ${port}.`;
}

function disabledRelayStatus(relayUrl: string, error: string | null = null): WebAccessRelayStatus {
  return {
    configured: Boolean(relayUrl),
    relayUrl,
    state: "disabled",
    connected: false,
    error,
    pairingCode: null,
    pairingExpiresAt: null,
    p2p: { connecting: 0, connected: 0 },
  };
}

/**
 * Lifecycle owner for the opt-in state-tree web access listener and its
 * outbound relay tunnel.
 *
 * Settings changes are serialized so rapid toggles cannot leave an orphaned
 * listener or relay socket. A listen failure (for example an occupied port) is
 * stored as a readable status error while the persisted enabled setting stays
 * untouched. Relay failures stay in `status.relay.error` without affecting
 * LAN access.
 */
export class WebAccessManager {
  private readonly dataDir: string;
  private readonly call: WebAccessCall;
  private readonly staticDir?: string;
  private readonly log?: WebAccessLog;
  private readonly relaySocketFactory?: (url: string) => RelaySocketLike;
  private readonly relayReconnectBaseMs?: number;
  private readonly relayReconnectMaxMs?: number;
  private readonly relayNow?: () => number;
  private readonly relayRandomCode?: () => string;
  private readonly createPeerConnection?: () => RTCPeerConnection;
  private readonly p2pMaxConnections?: number;
  private readonly tokenStore: WebAccessTokenStore;
  private readonly handler: WebAccessRequestHandler;
  private readonly relayCredentials: WebAccessRelayCredentialsStore;
  private settings: WebAccessSettings = { ...DEFAULT_WEB_ACCESS_SETTINGS };
  private server: WebAccessServer | null = null;
  private startedWith: { host: string; port: number } | null = null;
  private relayTunnel: WebAccessRelayTunnel | null = null;
  private relayStartedWith: { relayUrl: string; stunUrlsKey: string } | null = null;
  private relayError: string | null = null;
  private error: string | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: WebAccessManagerOptions) {
    this.dataDir = options.dataDir;
    this.call = options.call;
    this.staticDir = options.staticDir;
    this.log = options.log;
    this.relaySocketFactory = options.relaySocketFactory;
    this.relayReconnectBaseMs = options.relayReconnectBaseMs;
    this.relayReconnectMaxMs = options.relayReconnectMaxMs;
    this.relayNow = options.relayNow;
    this.relayRandomCode = options.relayRandomCode;
    this.createPeerConnection = options.createPeerConnection;
    this.p2pMaxConnections = options.p2pMaxConnections;
    this.tokenStore = new WebAccessTokenStore(options.dataDir);
    this.handler = new WebAccessRequestHandler({
      dataDir: options.dataDir,
      call: options.call,
      staticDir: options.staticDir,
      log: options.log,
      tokenStore: this.tokenStore,
    });
    this.relayCredentials = new WebAccessRelayCredentialsStore(options.dataDir);
  }

  applySettings(settings: unknown): Promise<WebAccessStatus> {
    const record = isRecord(settings) ? settings : {};
    const next = normalizeWebAccessSettings(record.webAccess);
    return this.enqueue(async () => {
      this.settings = next;
      if (!next.enabled) {
        await this.stopServer();
        await this.stopRelayTunnel();
        this.error = null;
        this.relayError = null;
        return this.getStatus();
      }
      const host = next.lan ? WEB_ACCESS_LAN_HOST : WEB_ACCESS_DEFAULT_HOST;
      if (
        this.server?.isRunning() &&
        this.startedWith?.host === host &&
        this.startedWith.port === next.port
      ) {
        this.error = null;
      } else {
        await this.stopServer();
        try {
          const server = new WebAccessServer({
            dataDir: this.dataDir,
            call: this.call,
            staticDir: this.staticDir,
            host,
            port: next.port,
            log: this.log
              ? (level, message, data) => this.log?.(level, message, data)
              : undefined,
            handler: this.handler,
          });
          await server.start();
          this.server = server;
          this.startedWith = { host, port: next.port };
          this.error = null;
        } catch (error) {
          this.server = null;
          this.startedWith = null;
          this.error = startErrorMessage(error, next.port);
          this.log?.("warn", "Web access failed to start", this.error);
        }
      }
      // Relay requests authenticate through the same handler, so make sure
      // the access token exists even if the LAN listener failed to bind.
      await this.handler.ensureToken().catch(() => undefined);
      await this.applyRelay(
        next.relayUrl ?? "",
        next.stunUrls ?? [...DEFAULT_WEB_ACCESS_STUN_URLS],
      );
      return this.getStatus();
    });
  }

  getStatus(): WebAccessStatus {
    const { enabled, port, lan } = this.settings;
    const relayUrl = this.settings.relayUrl ?? "";
    const running = this.server?.isRunning() === true;
    let host = lan ? WEB_ACCESS_LAN_HOST : WEB_ACCESS_DEFAULT_HOST;
    let statusPort = port;
    let url: string | null = null;
    const urls: string[] = [];
    if (running && this.server) {
      const info = this.server.getInfo();
      host = info.host;
      statusPort = info.port;
      const loopback = `http://127.0.0.1:${info.port}/`;
      urls.push(loopback);
      if (lan) {
        const addresses = lanUrls(info.port);
        urls.push(...addresses);
        url = addresses[0] ?? loopback;
      } else {
        url = loopback;
      }
    }
    let relay: WebAccessRelayStatus;
    if (!enabled || !relayUrl) {
      relay = disabledRelayStatus(relayUrl, null);
    } else if (this.relayTunnel) {
      relay = this.relayTunnel.getStatus();
    } else {
      relay = {
        configured: true,
        relayUrl,
        state: "disconnected",
        connected: false,
        error: this.relayError,
        pairingCode: null,
        pairingExpiresAt: null,
        p2p: { connecting: 0, connected: 0 },
      };
    }
    return {
      enabled,
      running,
      host,
      port: statusPort,
      lan,
      url,
      urls,
      error: enabled && !running ? this.error : null,
      relay,
    };
  }

  /** Bearer-authenticated link for the clipboard; never logged or returned over IPC. */
  getAccessLink(): string | null {
    if (!this.server?.isRunning()) return null;
    const status = this.getStatus();
    const token = this.handler.getToken();
    if (!status.url || !token) return null;
    return `${status.url}?t=${encodeURIComponent(token)}`;
  }

  rotateToken(): Promise<WebAccessStatus> {
    return this.enqueue(async () => {
      await this.handler.rotateToken();
      return this.getStatus();
    });
  }

  regeneratePairingCode(): Promise<WebAccessStatus> {
    return this.enqueue(async () => {
      this.relayTunnel?.regeneratePairingCode();
      return this.getStatus();
    });
  }

  revokeRelayClients(): Promise<WebAccessStatus> {
    return this.enqueue(async () => {
      this.relayTunnel?.revokeAllClients();
      return this.getStatus();
    });
  }

  stop(): Promise<void> {
    return this.enqueue(async () => {
      await this.stopServer();
      await this.stopRelayTunnel();
      this.error = null;
      this.relayError = null;
    });
  }

  private async applyRelay(
    relayUrl: string,
    stunUrls: string[],
  ): Promise<void> {
    if (!relayUrl) {
      await this.stopRelayTunnel();
      this.relayError = null;
      return;
    }
    let credentials;
    try {
      credentials = await this.relayCredentials.loadOrCreate();
    } catch {
      await this.stopRelayTunnel();
      this.relayError = "Could not prepare relay credentials";
      return;
    }
    const stunUrlsKey = JSON.stringify(stunUrls);
    if (
      this.relayTunnel &&
      this.relayStartedWith?.relayUrl === relayUrl &&
      this.relayStartedWith.stunUrlsKey === stunUrlsKey
    ) {
      return;
    }
    await this.stopRelayTunnel();
    const tunnel = new WebAccessRelayTunnel({
      relayUrl,
      roomId: credentials.roomId,
      deviceToken: credentials.deviceToken,
      handler: this.handler,
      log: this.log
        ? (level, message, data) => this.log?.(level, message, data)
        : undefined,
      socketFactory: this.relaySocketFactory,
      reconnectBaseMs: this.relayReconnectBaseMs,
      reconnectMaxMs: this.relayReconnectMaxMs,
      now: this.relayNow,
      randomCode: this.relayRandomCode,
      stunUrls,
      createPeerConnection: this.createPeerConnection,
      p2pMaxConnections: this.p2pMaxConnections,
    });
    this.relayTunnel = tunnel;
    this.relayStartedWith = { relayUrl, stunUrlsKey };
    this.relayError = null;
    tunnel.start();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.startedWith = null;
    if (!server) return;
    try {
      await server.stop();
    } catch (error) {
      this.log?.(
        "warn",
        "Web access failed to stop",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async stopRelayTunnel(): Promise<void> {
    const tunnel = this.relayTunnel;
    this.relayTunnel = null;
    this.relayStartedWith = null;
    if (!tunnel) return;
    try {
      await tunnel.stop();
    } catch (error) {
      this.log?.(
        "warn",
        "Web access relay failed to stop",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
