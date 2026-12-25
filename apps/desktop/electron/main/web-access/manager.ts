import { networkInterfaces } from "node:os";
import {
  DEFAULT_WEB_ACCESS_SETTINGS,
  normalizeWebAccessSettings,
  type WebAccessSettings,
  type WebAccessStatus,
} from "@pi-desktop/shared";
import {
  WebAccessServer,
  WEB_ACCESS_DEFAULT_HOST,
  WEB_ACCESS_LAN_HOST,
  type WebAccessCall,
} from "./server";
import { WebAccessTokenStore } from "./token-store";

export type WebAccessLog = (
  level: "info" | "warn" | "error",
  message: string,
  data?: unknown,
) => void;

export type WebAccessManagerOptions = {
  dataDir: string;
  call: WebAccessCall;
  staticDir?: string;
  log?: WebAccessLog;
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

/**
 * Lifecycle owner for the opt-in state-tree web access listener.
 *
 * Settings changes are serialized so rapid toggles cannot leave an orphaned
 * listener. A listen failure (for example an occupied port) is stored as a
 * readable status error while the persisted enabled setting stays untouched.
 */
export class WebAccessManager {
  private readonly dataDir: string;
  private readonly call: WebAccessCall;
  private readonly staticDir?: string;
  private readonly log?: WebAccessLog;
  private settings: WebAccessSettings = { ...DEFAULT_WEB_ACCESS_SETTINGS };
  private server: WebAccessServer | null = null;
  private startedWith: { host: string; port: number } | null = null;
  private error: string | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: WebAccessManagerOptions) {
    this.dataDir = options.dataDir;
    this.call = options.call;
    this.staticDir = options.staticDir;
    this.log = options.log;
  }

  applySettings(settings: unknown): Promise<WebAccessStatus> {
    const record = isRecord(settings) ? settings : {};
    const next = normalizeWebAccessSettings(record.webAccess);
    return this.enqueue(async () => {
      this.settings = next;
      if (!next.enabled) {
        await this.stopServer();
        this.error = null;
        return this.getStatus();
      }
      const host = next.lan ? WEB_ACCESS_LAN_HOST : WEB_ACCESS_DEFAULT_HOST;
      if (
        this.server?.isRunning() &&
        this.startedWith?.host === host &&
        this.startedWith.port === next.port
      ) {
        this.error = null;
        return this.getStatus();
      }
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
      return this.getStatus();
    });
  }

  getStatus(): WebAccessStatus {
    const { enabled, port, lan } = this.settings;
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
    return {
      enabled,
      running,
      host,
      port: statusPort,
      lan,
      url,
      urls,
      error: enabled && !running ? this.error : null,
    };
  }

  /** Bearer-authenticated link for the clipboard; never logged or returned over IPC. */
  getAccessLink(): string | null {
    if (!this.server?.isRunning()) return null;
    const status = this.getStatus();
    const token = this.server.getToken();
    if (!status.url || !token) return null;
    return `${status.url}?t=${encodeURIComponent(token)}`;
  }

  rotateToken(): Promise<WebAccessStatus> {
    return this.enqueue(async () => {
      if (this.server?.isRunning()) {
        await this.server.rotateToken();
      } else {
        const store = new WebAccessTokenStore(this.dataDir);
        await store.rotate();
        this.log?.("info", "Web access token regenerated");
      }
      return this.getStatus();
    });
  }

  stop(): Promise<void> {
    return this.enqueue(async () => {
      await this.stopServer();
      this.error = null;
    });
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
}
