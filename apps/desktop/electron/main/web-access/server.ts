import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_WEB_ACCESS_PORT } from "@pi-desktop/shared";
import { normalizeStateTreeSessionId } from "../../shared/state-tree-window-policy";
import { getModuleDirectory } from "../module-path";
import {
  WebAccessTokenStore,
  webAccessTokensEqual,
} from "./token-store";

export const WEB_ACCESS_COOKIE_NAME = "pi_web_access";
export const WEB_ACCESS_DEFAULT_HOST = "127.0.0.1";
export const WEB_ACCESS_LAN_HOST = "0.0.0.0";
export const MAX_WEB_ACCESS_BODY_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 80;
const SHUTDOWN_CLOSE_MS = 1_000;

const WEB_ACCESS_CSP =
  "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'";

type StaticFile = {
  fileName: string;
  contentType: string;
};

const STATIC_FILES: Record<string, StaticFile> = {
  "/": { fileName: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { fileName: "index.html", contentType: "text/html; charset=utf-8" },
  "/app.js": { fileName: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/app.css": { fileName: "app.css", contentType: "text/css; charset=utf-8" },
};

export type WebAccessCall = (method: string, params?: unknown) => Promise<unknown>;

export type WebAccessServerOptions = {
  dataDir: string;
  call: WebAccessCall;
  /** Directory containing index.html, app.js, and app.css. */
  staticDir?: string;
  /** Bind address; defaults to loopback. */
  host?: string;
  /** TCP port; defaults to 8378. Tests may pass 0 for an ephemeral port. */
  port?: number;
  /** Receives lifecycle messages; never receives the access token. */
  log?: (level: "info" | "warn", message: string, data?: unknown) => void;
};

/**
 * Resolve the bundled state-tree web client. electron-builder copies
 * `resources/web-access` to `<resources>/web-access`; source checkouts and
 * built `out/main` bundles resolve it through the module directory.
 */
export function resolveWebAccessStaticDir(
  moduleUrl: string = import.meta.url,
): string | null {
  const moduleDir = getModuleDirectory(moduleUrl);
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, "web-access") : "",
    join(moduleDir, "../../resources/web-access"),
    join(moduleDir, "../../../resources/web-access"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, "index.html"))) return candidate;
  }
  return null;
}

class WebAccessHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function headerValue(
  request: IncomingMessage,
  name: string,
): string | null {
  const value = request.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

function readCookie(request: IncomingMessage, name: string): string | null {
  const header = headerValue(request, "cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const raw = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function webAccessErrorInfo(error: unknown): {
  code: string;
  message: string;
  conflict?: unknown;
} {
  if (isRecord(error)) {
    const data = isRecord(error.data) ? error.data : undefined;
    const details = isRecord(error.details) ? error.details : undefined;
    const codeCandidate =
      (typeof error.errorCode === "string" && error.errorCode) ||
      (typeof data?.errorCode === "string" && data.errorCode) ||
      (typeof details?.errorCode === "string" && details.errorCode) ||
      (typeof error.code === "string" && error.code) ||
      "INTERNAL";
    const message =
      typeof error.message === "string" && error.message.trim()
        ? error.message
        : "request failed";
    const conflict = data?.conflict ?? details?.conflict;
    return {
      code: codeCandidate,
      message,
      ...(conflict !== undefined ? { conflict } : {}),
    };
  }
  return {
    code: "INTERNAL",
    message: typeof error === "string" && error ? error : "request failed",
  };
}

function statusForCode(code: string): number {
  switch (code) {
    case "INVALID_PARAMS":
    case "INVALID_ARGUMENT":
    case "INVALID_JSON":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "PERMISSION_DENIED":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "METHOD_NOT_ALLOWED":
      return 405;
    case "CONFLICT":
    case "STATE_CONFLICT":
    case "STATE_CURRENT_CHANGED":
    case "AGENT_BUSY":
    case "STATE_INCOMPLETE":
    case "IDEMPOTENCY_CONFLICT":
      return 409;
    case "LIMIT_EXCEEDED":
    case "PAYLOAD_TOO_LARGE":
      return 413;
    case "UNSUPPORTED_MEDIA_TYPE":
      return 415;
    case "RATE_LIMITED":
      return 429;
    case "HOST_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

function requireId(value: unknown, field: string): string {
  const id = normalizeStateTreeSessionId(value);
  if (!id) {
    throw new WebAccessHttpError(
      400,
      "INVALID_PARAMS",
      `${field} is required`,
    );
  }
  return id;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new WebAccessHttpError(
      400,
      "INVALID_PARAMS",
      `${field} must be a boolean`,
    );
  }
  return value;
}

/**
 * Small authenticated HTTP server for the state tree (Stage 8a).
 *
 * It exposes the existing host-core RPC surface without changing its contract:
 * sessions, state list/preview, guarded switch, and fork. Every page/API
 * request requires the persisted bearer token; unauthorized responses are a
 * uniform 401 with no detail.
 */
export class WebAccessServer {
  private readonly call: WebAccessCall;
  private readonly staticDir: string | null;
  private readonly host: string;
  private readonly port: number;
  private readonly log?: WebAccessServerOptions["log"];
  private readonly tokenStore: WebAccessTokenStore;
  private server: Server | null = null;
  private boundPort = 0;

  constructor(options: WebAccessServerOptions) {
    this.call = options.call;
    this.staticDir = options.staticDir ?? resolveWebAccessStaticDir();
    this.host = options.host ?? WEB_ACCESS_DEFAULT_HOST;
    this.port = options.port ?? DEFAULT_WEB_ACCESS_PORT;
    this.log = options.log;
    this.tokenStore = new WebAccessTokenStore(options.dataDir);
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  getInfo(): { host: string; port: number } {
    return { host: this.host, port: this.boundPort || this.port };
  }

  getToken(): string | null {
    return this.tokenStore.getToken();
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (
      !this.staticDir ||
      !existsSync(join(this.staticDir, "index.html"))
    ) {
      throw new Error("Web access client files are not available");
    }
    await this.tokenStore.loadOrCreate();
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    server.on("clientError", (_error, socket) => {
      if (socket.writable) {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      }
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      try {
        server.listen(this.port, this.host);
      } catch (error) {
        server.off("error", onError);
        reject(error);
      }
    }).catch((error: unknown) => {
      try {
        server.close();
      } catch {
        // Listening never started.
      }
      throw error;
    });
    server.on("error", (error) => {
      this.log?.(
        "warn",
        "Web access server error",
        error instanceof Error ? error.message : String(error),
      );
    });
    this.server = server;
    const address = server.address();
    this.boundPort =
      address && typeof address === "object" ? address.port : this.port;
    this.log?.(
      "info",
      `Web access listening on ${this.host}:${this.boundPort}`,
    );
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(finish, SHUTDOWN_CLOSE_MS);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        finish();
      });
    });
  }

  async rotateToken(): Promise<void> {
    await this.tokenStore.rotate();
    this.log?.("info", "Web access token regenerated");
  }

  private tokenMatches(provided: string): boolean {
    const expected = this.tokenStore.getToken();
    if (!expected || !provided) return false;
    return webAccessTokensEqual(provided, expected);
  }

  /** Page and static assets authenticate by `?t=` first, then cookie. */
  private authorizePage(
    request: IncomingMessage,
    url: URL,
  ): { ok: boolean; fromQuery: boolean } {
    const query = url.searchParams.get("t");
    if (url.searchParams.has("t")) {
      return { ok: this.tokenMatches(query ?? ""), fromQuery: true };
    }
    const cookie = readCookie(request, WEB_ACCESS_COOKIE_NAME);
    return {
      ok: cookie !== null && this.tokenMatches(cookie),
      fromQuery: false,
    };
  }

  /** API calls authenticate by bearer header, then `?t=`, then cookie. */
  private authorizeApi(request: IncomingMessage, url: URL): boolean {
    const authorization = headerValue(request, "authorization");
    if (authorization !== null) {
      const match = /^Bearer\s+(.+)$/i.exec(authorization);
      return match ? this.tokenMatches(match[1].trim()) : false;
    }
    if (url.searchParams.has("t")) {
      return this.tokenMatches(url.searchParams.get("t") ?? "");
    }
    const cookie = readCookie(request, WEB_ACCESS_COOKIE_NAME);
    return cookie !== null && this.tokenMatches(cookie);
  }

  private baseHeaders(): Record<string, string> {
    return {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    if (response.headersSent) {
      response.end();
      return;
    }
    const body = JSON.stringify(payload);
    response.writeHead(status, {
      ...this.baseHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body)),
      ...extraHeaders,
    });
    response.end(body);
  }

  private sendError(
    response: ServerResponse,
    status: number,
    code: string,
    error: string,
    extraHeaders: Record<string, string> = {},
  ): void {
    this.sendJson(response, status, { error, code }, extraHeaders);
  }

  private sendUnauthorized(response: ServerResponse): void {
    this.sendError(response, 401, "UNAUTHORIZED", "unauthorized");
  }

  private sendMethodNotAllowed(
    response: ServerResponse,
    allowed: string,
  ): void {
    this.sendError(
      response,
      405,
      "METHOD_NOT_ALLOWED",
      "method not allowed",
      { Allow: allowed },
    );
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      await this.route(request, response);
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof WebAccessHttpError) {
        this.sendError(response, error.status, error.code, error.message);
        return;
      }
      const info = webAccessErrorInfo(error);
      if (info.code === "INTERNAL") {
        this.log?.("warn", "Web access request failed", info.message);
      }
      this.sendJson(response, statusForCode(info.code), {
        error: info.message,
        code: info.code,
        ...(info.conflict !== undefined ? { conflict: info.conflict } : {}),
      });
    }
  }

  private async route(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      this.sendError(response, 400, "INVALID_PARAMS", "invalid request URL");
      return;
    }
    const method = request.method ?? "GET";
    const pathname = url.pathname;

    const staticFile = STATIC_FILES[pathname];
    if (staticFile) {
      if (method !== "GET") {
        this.sendMethodNotAllowed(response, "GET");
        return;
      }
      const authorization = this.authorizePage(request, url);
      if (!authorization.ok) {
        this.sendUnauthorized(response);
        return;
      }
      await this.serveStatic(
        response,
        staticFile,
        authorization.fromQuery
          ? {
              "Set-Cookie": `${WEB_ACCESS_COOKIE_NAME}=${encodeURIComponent(
                this.tokenStore.getToken() ?? "",
              )}; Path=/; HttpOnly; SameSite=Strict`,
            }
          : {},
      );
      return;
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (!this.authorizeApi(request, url)) {
        this.sendUnauthorized(response);
        return;
      }
      await this.handleApi(request, response, url, method);
      return;
    }

    this.sendError(response, 404, "NOT_FOUND", "not found");
  }

  private async serveStatic(
    response: ServerResponse,
    file: StaticFile,
    extraHeaders: Record<string, string>,
  ): Promise<void> {
    if (!this.staticDir) {
      this.sendError(response, 404, "NOT_FOUND", "not found");
      return;
    }
    let body: Buffer;
    try {
      body = await readFile(join(this.staticDir, file.fileName));
    } catch {
      this.sendError(response, 404, "NOT_FOUND", "not found");
      return;
    }
    const headers: Record<string, string | number> = {
      ...this.baseHeaders(),
      "Content-Type": file.contentType,
      "Content-Length": body.byteLength,
      ...extraHeaders,
    };
    if (file.contentType.startsWith("text/html")) {
      headers["Content-Security-Policy"] = WEB_ACCESS_CSP;
      headers["X-Frame-Options"] = "DENY";
    }
    response.writeHead(200, headers);
    response.end(body);
  }

  private async handleApi(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    method: string,
  ): Promise<void> {
    const pathname = url.pathname;
    if (pathname === "/api/sessions") {
      if (method !== "GET") {
        this.sendMethodNotAllowed(response, "GET");
        return;
      }
      const result = await this.call("session.list", {});
      const sessions = isRecord(result) && Array.isArray(result.sessions)
        ? result.sessions
        : [];
      const safeSessions = sessions.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id) {
          return [];
        }
        return [
          {
            id: entry.id,
            title: typeof entry.title === "string" ? entry.title : "",
            projectPath:
              typeof entry.projectPath === "string" ? entry.projectPath : null,
          },
        ];
      });
      this.sendJson(response, 200, { sessions: safeSessions });
      return;
    }

    if (pathname === "/api/states") {
      if (method !== "GET") {
        this.sendMethodNotAllowed(response, "GET");
        return;
      }
      const sessionId = requireId(
        url.searchParams.get("sessionId"),
        "sessionId",
      );
      const result = await this.call("session.states.list", { sessionId });
      this.sendJson(response, 200, result);
      return;
    }

    if (pathname === "/api/states/preview") {
      if (method !== "GET") {
        this.sendMethodNotAllowed(response, "GET");
        return;
      }
      const sessionId = requireId(
        url.searchParams.get("sessionId"),
        "sessionId",
      );
      const stateId = requireId(
        url.searchParams.get("stateId"),
        "stateId",
      );
      const result = await this.call("session.states.preview", {
        sessionId,
        stateId,
      });
      this.sendJson(response, 200, result);
      return;
    }

    if (pathname === "/api/states/switch") {
      if (method !== "POST") {
        this.sendMethodNotAllowed(response, "POST");
        return;
      }
      const body = await this.readJsonBody(request);
      const sessionId = requireId(body.sessionId, "sessionId");
      const stateId = requireId(body.stateId, "stateId");
      const confirm = optionalBoolean(body.confirm, "confirm");
      let expectedCurrentStateId: string | null = null;
      if (body.expectedCurrentStateId !== undefined) {
        expectedCurrentStateId = normalizeStateTreeSessionId(
          body.expectedCurrentStateId,
        );
        if (!expectedCurrentStateId) {
          throw new WebAccessHttpError(
            400,
            "INVALID_PARAMS",
            "expectedCurrentStateId is invalid",
          );
        }
      } else {
        const list = await this.call("session.states.list", { sessionId });
        expectedCurrentStateId =
          isRecord(list)
            ? normalizeStateTreeSessionId(list.currentStateId)
            : null;
        if (!expectedCurrentStateId) {
          throw new WebAccessHttpError(
            400,
            "INVALID_PARAMS",
            "session has no current state",
          );
        }
      }
      const result = await this.call("session.states.switch", {
        sessionId,
        stateId,
        expectedCurrentStateId,
        confirmResourceRestore: confirm,
      });
      this.sendJson(response, 200, result);
      return;
    }

    if (pathname === "/api/states/fork") {
      if (method !== "POST") {
        this.sendMethodNotAllowed(response, "POST");
        return;
      }
      const body = await this.readJsonBody(request);
      const sessionId = requireId(body.sessionId, "sessionId");
      const stateId = requireId(body.stateId, "stateId");
      const confirm = optionalBoolean(body.confirm, "confirm");
      let title: string | null = null;
      if (body.title !== undefined) {
        if (typeof body.title !== "string") {
          throw new WebAccessHttpError(
            400,
            "INVALID_PARAMS",
            "title must be a string",
          );
        }
        const trimmed = body.title.trim();
        if (!trimmed || [...trimmed].length > MAX_TITLE_CHARS) {
          throw new WebAccessHttpError(
            400,
            "INVALID_PARAMS",
            `title must be between 1 and ${MAX_TITLE_CHARS} characters`,
          );
        }
        title = trimmed;
      }
      const result = await this.call("session.states.fork", {
        sessionId,
        stateId,
        confirmResourceRestore: confirm,
      });
      if (title && isRecord(result)) {
        const forkedSessionId = normalizeStateTreeSessionId(result.sessionId);
        if (forkedSessionId) {
          await this.call("session.rename", {
            id: forkedSessionId,
            title,
          });
        }
      }
      this.sendJson(response, 200, result);
      return;
    }

    this.sendError(response, 404, "NOT_FOUND", "not found");
  }

  private async readJsonBody(
    request: IncomingMessage,
  ): Promise<Record<string, unknown>> {
    const contentType = headerValue(request, "content-type") ?? "";
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json") {
      throw new WebAccessHttpError(
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
      );
    }
    const lengthHeader = headerValue(request, "content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (Number.isFinite(length) && length > MAX_WEB_ACCESS_BODY_BYTES) {
        request.resume();
        throw new WebAccessHttpError(
          413,
          "PAYLOAD_TOO_LARGE",
          "request body exceeds 64 KiB",
        );
      }
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    await new Promise<void>((resolve, reject) => {
      request.on("data", (chunk: Buffer | string) => {
        if (tooLarge) return;
        const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        size += buffer.byteLength;
        if (size > MAX_WEB_ACCESS_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(buffer);
      });
      request.on("end", () => resolve());
      request.on("error", (error) => reject(error));
    });
    if (tooLarge) {
      throw new WebAccessHttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        "request body exceeds 64 KiB",
      );
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) {
      throw new WebAccessHttpError(
        400,
        "INVALID_PARAMS",
        "request body is required",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new WebAccessHttpError(
        400,
        "INVALID_PARAMS",
        "request body must be valid JSON",
      );
    }
    if (!isRecord(parsed)) {
      throw new WebAccessHttpError(
        400,
        "INVALID_PARAMS",
        "request body must be a JSON object",
      );
    }
    return parsed;
  }
}
