import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_WEB_ACCESS_PORT,
  WEB_ACCESS_LIVE_DEFAULT_WAIT_MS,
  WEB_ACCESS_LIVE_MAX_WAIT_MS,
  type WebAccessLiveEvent,
} from "@pi-desktop/shared";
import { normalizeStateTreeSessionId } from "../../shared/state-tree-window-policy";
import { getModuleDirectory } from "../module-path";
import {
  WebAccessTokenStore,
  webAccessTokensEqual,
} from "./token-store";

export const WEB_ACCESS_COOKIE_NAME = "pi_web_access";
export const WEB_ACCESS_LIVE_CLIENT_HEADER = "x-pi-web-client";
export const WEB_ACCESS_DEFAULT_HOST = "127.0.0.1";
export const WEB_ACCESS_LAN_HOST = "0.0.0.0";
export const MAX_WEB_ACCESS_BODY_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 80;
const SHUTDOWN_CLOSE_MS = 1_000;

/** Share pages are self-contained HTML with inline styles and no scripts. */
const SHARE_PAGE_CSP =
  "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:";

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

export type WebAccessLog = (
  level: "info" | "warn" | "error",
  message: string,
  data?: unknown,
) => void;

export type WebAccessRequestHeaders = Record<
  string,
  string | string[] | undefined
>;

/**
 * Transport-agnostic request accepted by the shared state-tree handler.
 * The Node HTTP listener and the relay host tunnel both build this shape so
 * LAN and relay traffic run the exact same authentication and routes.
 */
export type WebAccessRequest = {
  method: string;
  /** Path plus query string, for example `/api/states?sessionId=s1`. */
  url: string;
  headers: WebAccessRequestHeaders;
  /** Raw UTF-8 JSON body for POST requests. */
  body?: string;
  /** Streaming body exceeded the 64 KiB limit before being buffered. */
  bodyTooLarge?: boolean;
  /** Authenticated transport connection/client id for scoped live events. */
  connectionId?: string;
  /**
   * Which transport carried the request. Omitted for the local listener and
   * direct LAN page traffic; `"relay"` marks frames forwarded by the relay
   * tunnel. Share pages are local-only and refuse relayed requests.
   */
  transport?: "local" | "relay";
};

export type WebAccessResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

export type WebAccessLiveRoute = {
  subscribe(
    connectionId: string,
    params: unknown,
  ): Promise<{ streamId: string }> | { streamId: string };
  unsubscribe(
    connectionId: string,
    streamId: unknown,
  ): Promise<void> | void;
  poll(connectionId: string, waitMs: number): Promise<WebAccessLiveEvent | null>;
};

export type WebAccessRequestHandlerOptions = {
  dataDir: string;
  call: WebAccessCall;
  staticDir?: string;
  log?: WebAccessLog;
  tokenStore?: WebAccessTokenStore;
  live?: WebAccessLiveRoute;
};

/** Direct LAN transports identify their page connection with this prefix. */
export function directLiveConnectionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^direct:[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
}

export function isDirectLiveConnectionId(connectionId: string): boolean {
  return connectionId.startsWith("direct:");
}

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
  log?: WebAccessLog;
  /** Shared handler, e.g. owned by the web access manager for relay reuse. */
  handler?: WebAccessRequestHandler;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function headerValue(
  headers: WebAccessRequestHeaders,
  name: string,
): string | null {
  const lowered = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowered) continue;
    const text = Array.isArray(value) ? value[0] : value;
    return typeof text === "string" && text.trim() ? text.trim() : null;
  }
  return null;
}

function readCookie(
  headers: WebAccessRequestHeaders,
  name: string,
): string | null {
  const header = headerValue(headers, "cookie");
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
    case "CAPABILITY_UNAVAILABLE":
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
 * Shared state-tree HTTP handler used by both the LAN listener and the relay
 * host tunnel. Keeping one handler guarantees the relay cannot bypass token
 * verification, body limits, content-type checks, or conflict handling.
 */
export class WebAccessRequestHandler {
  private readonly call: WebAccessCall;
  private readonly staticDir: string | null;
  private readonly log?: WebAccessLog;
  private readonly tokenStore: WebAccessTokenStore;
  private readonly live?: WebAccessLiveRoute;

  constructor(options: WebAccessRequestHandlerOptions) {
    this.call = options.call;
    this.staticDir = options.staticDir ?? resolveWebAccessStaticDir();
    this.log = options.log;
    this.tokenStore =
      options.tokenStore ?? new WebAccessTokenStore(options.dataDir);
    this.live = options.live;
  }

  getToken(): string | null {
    return this.tokenStore.getToken();
  }

  async ensureToken(): Promise<string> {
    return this.tokenStore.loadOrCreate();
  }

  async rotateToken(): Promise<void> {
    await this.tokenStore.rotate();
    this.log?.("info", "Web access token regenerated");
  }

  /** Validate the bundled client and load/create the token before listening. */
  async prepare(): Promise<void> {
    if (
      !this.staticDir ||
      !existsSync(join(this.staticDir, "index.html"))
    ) {
      throw new Error("Web access client files are not available");
    }
    await this.ensureToken();
  }

  private baseHeaders(): Record<string, string> {
    return {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
  }

  private json(
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): WebAccessResponse {
    return {
      status,
      headers: {
        ...this.baseHeaders(),
        "Content-Type": "application/json; charset=utf-8",
        ...extraHeaders,
      },
      body: JSON.stringify(payload),
    };
  }

  private errorResponse(
    status: number,
    code: string,
    error: string,
    extraHeaders: Record<string, string> = {},
  ): WebAccessResponse {
    return this.json(status, { error, code }, extraHeaders);
  }

  private unauthorized(): WebAccessResponse {
    return this.errorResponse(401, "UNAUTHORIZED", "unauthorized");
  }

  private methodNotAllowed(allowed: string): WebAccessResponse {
    return this.errorResponse(
      405,
      "METHOD_NOT_ALLOWED",
      "method not allowed",
      { Allow: allowed },
    );
  }

  /**
   * Public read-only share pages and data (`GET /share/<token>` and
   * `GET /share/<token>/api/...`). No web-access credential is involved: the
   * token in the path is the capability, the host stores only its hash, and
   * every page lookup counts a view. Share routes are served only by the local
   * listener (not relayed).
   */
  private async handleShare(rawPath: string): Promise<WebAccessResponse> {
    const slash = rawPath.indexOf("/");
    const rawToken = slash < 0 ? rawPath : rawPath.slice(0, slash);
    const suffix = slash < 0 ? "" : rawPath.slice(slash);
    let token: string;
    try {
      token = decodeURIComponent(rawToken);
    } catch {
      return this.errorResponse(404, "NOT_FOUND", "share not found");
    }
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
      return this.errorResponse(404, "NOT_FOUND", "share not found");
    }
    if (suffix === "") {
      let page: unknown;
      try {
        page = await this.call("share.page", { token });
      } catch {
        return this.errorResponse(404, "NOT_FOUND", "share not found or expired");
      }
      const html =
        page && typeof page === "object"
          ? (page as { html?: unknown }).html
          : undefined;
      if (typeof html !== "string" || html.length === 0) {
        return this.errorResponse(404, "NOT_FOUND", "share not found or expired");
      }
      return {
        status: 200,
        headers: {
          ...this.baseHeaders(),
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": SHARE_PAGE_CSP,
        },
        body: html,
      };
    }
    if (suffix !== "/api" && !suffix.startsWith("/api/")) {
      return this.errorResponse(404, "NOT_FOUND", "not found");
    }
    const resource = suffix === "/api" || suffix === "/api/share"
      ? "share"
      : suffix === "/api/transcript"
        ? "transcript"
        : suffix === "/api/stateTree" || suffix === "/api/states"
          ? "stateTree"
          : suffix === "/api/artifacts"
            ? "artifact"
            : null;
    if (!resource) {
      return this.errorResponse(404, "NOT_FOUND", "not found");
    }
    let view: unknown;
    try {
      view = await this.call("share.view", { token });
    } catch {
      return this.errorResponse(404, "NOT_FOUND", "share not found or expired");
    }
    if (!view || typeof view !== "object" || Array.isArray(view)) {
      return this.errorResponse(404, "NOT_FOUND", "share not found or expired");
    }
    const payload = view as {
      share?: unknown;
      title?: unknown;
      scope?: unknown;
      data?: unknown;
    };
    if (
      typeof payload.scope !== "string" ||
      payload.data === undefined ||
      payload.share === undefined
    ) {
      return this.errorResponse(404, "NOT_FOUND", "share not found or expired");
    }
    if (resource === "share") {
      return this.json(200, payload);
    }
    if (payload.scope !== resource) {
      return this.errorResponse(404, "NOT_FOUND", "not found");
    }
    return this.json(200, payload.data);
  }

  private tokenMatches(provided: string): boolean {
    const expected = this.tokenStore.getToken();
    if (!expected || !provided) return false;
    return webAccessTokensEqual(provided, expected);
  }

  /** Page and static assets authenticate by `?t=` first, then cookie. */
  private authorizePage(
    request: WebAccessRequest,
    url: URL,
  ): { ok: boolean; fromQuery: boolean } {
    const query = url.searchParams.get("t");
    if (url.searchParams.has("t")) {
      return { ok: this.tokenMatches(query ?? ""), fromQuery: true };
    }
    const cookie = readCookie(request.headers, WEB_ACCESS_COOKIE_NAME);
    return {
      ok: cookie !== null && this.tokenMatches(cookie),
      fromQuery: false,
    };
  }

  /** API calls authenticate by bearer header, then `?t=`, then cookie. */
  private authorizeApi(request: WebAccessRequest, url: URL): boolean {
    const authorization = headerValue(request.headers, "authorization");
    if (authorization !== null) {
      const match = /^Bearer\s+(.+)$/i.exec(authorization);
      return match ? this.tokenMatches(match[1].trim()) : false;
    }
    if (url.searchParams.has("t")) {
      return this.tokenMatches(url.searchParams.get("t") ?? "");
    }
    const cookie = readCookie(request.headers, WEB_ACCESS_COOKIE_NAME);
    return cookie !== null && this.tokenMatches(cookie);
  }

  async handle(request: WebAccessRequest): Promise<WebAccessResponse> {
    try {
      return await this.route(request);
    } catch (error) {
      if (error instanceof WebAccessHttpError) {
        return this.errorResponse(error.status, error.code, error.message);
      }
      const info = webAccessErrorInfo(error);
      if (info.code === "INTERNAL") {
        this.log?.("warn", "Web access request failed", info.message);
      }
      return this.json(statusForCode(info.code), {
        error: info.message,
        code: info.code,
        ...(info.conflict !== undefined ? { conflict: info.conflict } : {}),
      });
    }
  }

  private async route(request: WebAccessRequest): Promise<WebAccessResponse> {
    let url: URL;
    try {
      url = new URL(request.url, "http://127.0.0.1");
    } catch {
      return this.errorResponse(400, "INVALID_PARAMS", "invalid request URL");
    }
    const method = request.method.toUpperCase();
    const pathname = url.pathname;

    const staticFile = STATIC_FILES[pathname];
    if (staticFile) {
      if (method !== "GET") return this.methodNotAllowed("GET");
      const authorization = this.authorizePage(request, url);
      if (!authorization.ok) return this.unauthorized();
      return this.serveStatic(
        staticFile,
        authorization.fromQuery
          ? {
              "Set-Cookie": `${WEB_ACCESS_COOKIE_NAME}=${encodeURIComponent(
                this.tokenStore.getToken() ?? "",
              )}; Path=/; HttpOnly; SameSite=Strict`,
            }
          : {},
      );
    }

    if (pathname.startsWith("/share/")) {
      if (request.transport === "relay") {
        return this.errorResponse(404, "NOT_FOUND", "not found");
      }
      if (method !== "GET") return this.methodNotAllowed("GET");
      return this.handleShare(pathname.slice("/share/".length));
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (!this.authorizeApi(request, url)) return this.unauthorized();
      return this.handleApi(request, url, method);
    }

    return this.errorResponse(404, "NOT_FOUND", "not found");
  }

  private async serveStatic(
    file: StaticFile,
    extraHeaders: Record<string, string>,
  ): Promise<WebAccessResponse> {
    if (!this.staticDir) {
      return this.errorResponse(404, "NOT_FOUND", "not found");
    }
    let body: string;
    try {
      body = await readFile(join(this.staticDir, file.fileName), "utf8");
    } catch {
      return this.errorResponse(404, "NOT_FOUND", "not found");
    }
    const headers: Record<string, string> = {
      ...this.baseHeaders(),
      "Content-Type": file.contentType,
      ...extraHeaders,
    };
    if (file.contentType.startsWith("text/html")) {
      headers["Content-Security-Policy"] = WEB_ACCESS_CSP;
      headers["X-Frame-Options"] = "DENY";
    }
    return { status: 200, headers, body };
  }

  private connectionIdFor(request: WebAccessRequest): string | null {
    if (request.connectionId) return request.connectionId;
    return directLiveConnectionId(
      headerValue(request.headers, WEB_ACCESS_LIVE_CLIENT_HEADER),
    );
  }

  private requireLive(
    pathConnectionId: string | null,
  ): { live: WebAccessLiveRoute; connectionId: string } {
    if (!pathConnectionId) {
      throw new WebAccessHttpError(
        400,
        "INVALID_PARAMS",
        "live routes require an authenticated connection id",
      );
    }
    if (!this.live) {
      throw new WebAccessHttpError(
        403,
        "CAPABILITY_UNAVAILABLE",
        "Live screen view is not available",
      );
    }
    return { live: this.live, connectionId: pathConnectionId };
  }

  private async handleLive(
    request: WebAccessRequest,
    url: URL,
    method: string,
  ): Promise<WebAccessResponse | null> {
    const pathname = url.pathname;
    if (pathname === "/api/live/subscribe") {
      if (method !== "POST") return this.methodNotAllowed("POST");
      const body = await this.readJsonBody(request);
      const { live, connectionId } = this.requireLive(
        this.connectionIdFor(request),
      );
      const result = await live.subscribe(connectionId, body);
      return this.json(200, { streamId: result.streamId });
    }
    if (pathname === "/api/live/unsubscribe") {
      if (method !== "POST") return this.methodNotAllowed("POST");
      const body = await this.readJsonBody(request);
      const { live, connectionId } = this.requireLive(
        this.connectionIdFor(request),
      );
      if (typeof body.streamId !== "string" || !body.streamId) {
        throw new WebAccessHttpError(
          400,
          "INVALID_PARAMS",
          "streamId is required",
        );
      }
      await live.unsubscribe(connectionId, body.streamId);
      return this.json(200, { ok: true });
    }
    if (pathname === "/api/live/events") {
      if (method !== "GET") return this.methodNotAllowed("GET");
      const connectionId = this.connectionIdFor(request);
      if (!connectionId || !isDirectLiveConnectionId(connectionId)) {
        throw new WebAccessHttpError(
          400,
          "INVALID_PARAMS",
          "live events require a direct connection id",
        );
      }
      if (!this.live) {
        throw new WebAccessHttpError(
          403,
          "CAPABILITY_UNAVAILABLE",
          "Live screen view is not available",
        );
      }
      const rawWait = Number(url.searchParams.get("waitMs"));
      const waitMs = Number.isFinite(rawWait) && rawWait > 0
        ? Math.min(WEB_ACCESS_LIVE_MAX_WAIT_MS, Math.floor(rawWait))
        : WEB_ACCESS_LIVE_DEFAULT_WAIT_MS;
      const event = await this.live.poll(connectionId, waitMs);
      return this.json(200, { event });
    }
    return null;
  }

  private async handleApi(
    request: WebAccessRequest,
    url: URL,
    method: string,
  ): Promise<WebAccessResponse> {
    const pathname = url.pathname;
    const liveResponse = await this.handleLive(request, url, method);
    if (liveResponse) return liveResponse;
    if (pathname === "/api/sessions") {
      if (method !== "GET") return this.methodNotAllowed("GET");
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
      return this.json(200, { sessions: safeSessions });
    }

    if (pathname === "/api/states") {
      if (method !== "GET") return this.methodNotAllowed("GET");
      const sessionId = requireId(
        url.searchParams.get("sessionId"),
        "sessionId",
      );
      const result = await this.call("session.states.list", { sessionId });
      return this.json(200, result);
    }

    if (pathname === "/api/states/preview") {
      if (method !== "GET") return this.methodNotAllowed("GET");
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
      return this.json(200, result);
    }

    if (pathname === "/api/states/switch") {
      if (method !== "POST") return this.methodNotAllowed("POST");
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
      return this.json(200, result);
    }

    if (pathname === "/api/states/fork") {
      if (method !== "POST") return this.methodNotAllowed("POST");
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
      return this.json(200, result);
    }

    return this.errorResponse(404, "NOT_FOUND", "not found");
  }

  private async readJsonBody(
    request: WebAccessRequest,
  ): Promise<Record<string, unknown>> {
    const contentType = headerValue(request.headers, "content-type") ?? "";
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json") {
      throw new WebAccessHttpError(
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Content-Type must be application/json",
      );
    }
    if (request.bodyTooLarge) {
      throw new WebAccessHttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        "request body exceeds 64 KiB",
      );
    }
    const lengthHeader = headerValue(request.headers, "content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (Number.isFinite(length) && length > MAX_WEB_ACCESS_BODY_BYTES) {
        throw new WebAccessHttpError(
          413,
          "PAYLOAD_TOO_LARGE",
          "request body exceeds 64 KiB",
        );
      }
    }
    const raw = (request.body ?? "").trim();
    if (Buffer.byteLength(raw, "utf8") > MAX_WEB_ACCESS_BODY_BYTES) {
      throw new WebAccessHttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        "request body exceeds 64 KiB",
      );
    }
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

function readNodeRequestBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<{ body?: string; bodyTooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.byteLength;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      resolve(
        tooLarge
          ? { bodyTooLarge: true }
          : { body: Buffer.concat(chunks).toString("utf8"), bodyTooLarge: false },
      );
    });
    request.on("error", reject);
  });
}

/**
 * Node HTTP listener for the state tree (Stage 8a).
 *
 * All request handling is delegated to {@link WebAccessRequestHandler} so the
 * relay host tunnel and this listener enforce identical checks.
 */
export class WebAccessServer {
  private readonly handler: WebAccessRequestHandler;
  private readonly staticDir: string | null;
  private readonly host: string;
  private readonly port: number;
  private readonly log?: WebAccessLog;
  private server: Server | null = null;
  private boundPort = 0;

  constructor(options: WebAccessServerOptions) {
    this.handler =
      options.handler ??
      new WebAccessRequestHandler({
        dataDir: options.dataDir,
        call: options.call,
        staticDir: options.staticDir,
        log: options.log,
      });
    this.staticDir = options.staticDir ?? resolveWebAccessStaticDir();
    this.host = options.host ?? WEB_ACCESS_DEFAULT_HOST;
    this.port = options.port ?? DEFAULT_WEB_ACCESS_PORT;
    this.log = options.log;
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  getInfo(): { host: string; port: number } {
    return { host: this.host, port: this.boundPort || this.port };
  }

  getToken(): string | null {
    return this.handler.getToken();
  }

  getHandler(): WebAccessRequestHandler {
    return this.handler;
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (
      !this.staticDir ||
      !existsSync(join(this.staticDir, "index.html"))
    ) {
      throw new Error("Web access client files are not available");
    }
    await this.handler.ensureToken();
    const server = createServer((request, response) => {
      void this.handleNodeRequest(request, response);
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
    await this.handler.rotateToken();
  }

  private async handleNodeRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const method = request.method ?? "GET";
      const url = request.url ?? "/";
      const headers = request.headers;
      let body: string | undefined;
      let bodyTooLarge = false;
      const declaredLength = Number(
        typeof headers["content-length"] === "string"
          ? headers["content-length"]
          : NaN,
      );
      if (
        method === "POST" &&
        Number.isFinite(declaredLength) &&
        declaredLength > MAX_WEB_ACCESS_BODY_BYTES
      ) {
        bodyTooLarge = true;
        request.resume();
      } else if (method !== "GET" && method !== "HEAD") {
        const buffered = await readNodeRequestBody(
          request,
          MAX_WEB_ACCESS_BODY_BYTES,
        );
        body = buffered.body;
        bodyTooLarge = buffered.bodyTooLarge;
      }
      const handled = await this.handler.handle({
        method,
        url,
        headers,
        body,
        bodyTooLarge,
      });
      const payload = Buffer.from(handled.body, "utf8");
      response.writeHead(handled.status, {
        ...handled.headers,
        "Content-Length": String(payload.byteLength),
      });
      response.end(payload);
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log?.("warn", "Web access request failed", message);
      const payload = JSON.stringify({
        error: "request failed",
        code: "INTERNAL",
      });
      response.writeHead(500, {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(payload)),
      });
      response.end(payload);
    }
  }
}
