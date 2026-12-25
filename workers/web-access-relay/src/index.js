import { APP_CSS, APP_JS, INDEX_HTML } from "./generated/static.js";
import { RelayHub } from "./core.ts";
import { WEB_ACCESS_RELAY_FRAME_VERSION } from "../../../packages/shared/src/web-access-relay.ts";

const COMMON_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const HTML_CSP =
  "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' ws: wss:";

const PAIR_BODY_LIMIT_BYTES = 4 * 1024;

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...COMMON_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed(allowed) {
  return jsonResponse(
    405,
    { error: "method not allowed", code: "METHOD_NOT_ALLOWED" },
    { Allow: allowed },
  );
}

function staticResponse(body, contentType, html = false) {
  return new Response(body, {
    status: 200,
    headers: {
      ...COMMON_HEADERS,
      "Content-Type": contentType,
      ...(html
        ? {
            "Content-Security-Policy": HTML_CSP,
            "X-Frame-Options": "DENY",
          }
        : {}),
    },
  });
}

function relayStub(env) {
  const id = env.RELAY.idFromName("web-access-relay");
  return env.RELAY.get(id);
}

function requestToken(request, url) {
  const authorization = request.headers.get("authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (match) return match[1].trim();
    return "";
  }
  return url.searchParams.get("token") || "";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/health") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return jsonResponse(200, {
        ok: true,
        service: "web-access-relay",
        version: WEB_ACCESS_RELAY_FRAME_VERSION,
      });
    }

    if (pathname === "/" || pathname === "/index.html") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return staticResponse(INDEX_HTML, "text/html; charset=utf-8", true);
    }
    if (pathname === "/app.js") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return staticResponse(APP_JS, "text/javascript; charset=utf-8");
    }
    if (pathname === "/app.css") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return staticResponse(APP_CSS, "text/css; charset=utf-8");
    }

    if (pathname === "/pair") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return relayStub(env).fetch(request);
    }

    if (pathname === "/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return jsonResponse(426, {
          error: "websocket upgrade required",
          code: "UPGRADE_REQUIRED",
        });
      }
      return relayStub(env).fetch(request);
    }

    return jsonResponse(404, { error: "not found", code: "NOT_FOUND" });
  },
};

export class RelayDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.connectionSeq = 0;
    this.hub = new RelayHub();
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const load = async () => {
      try {
        const stored = await state.storage.get("relay-state");
        this.hub = new RelayHub({
          initialSnapshot:
            stored && typeof stored === "object" ? stored : undefined,
          onChange: (snapshot) => {
            try {
              void Promise.resolve(
                state.storage.put("relay-state", snapshot),
              ).catch(() => undefined);
            } catch {
              // Storage write failures leave the in-memory state active.
            }
          },
        });
        resolveReady();
      } catch (error) {
        rejectReady(error);
      }
    };
    if (typeof state.blockConcurrencyWhile === "function") {
      try {
        const returned = state.blockConcurrencyWhile(load);
        if (returned && typeof returned.catch === "function") {
          returned.catch(() => undefined);
        }
      } catch (error) {
        rejectReady(error);
      }
    } else {
      void load();
    }
    this.ready = ready;
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === "/pair") return this.handlePair(request);
    if (url.pathname === "/ws") return this.handleWebSocket(request, url);
    return jsonResponse(404, { error: "not found", code: "NOT_FOUND" });
  }

  async handlePair(request) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > PAIR_BODY_LIMIT_BYTES) {
      return jsonResponse(413, {
        error: "request body exceeds limit",
        code: "PAYLOAD_TOO_LARGE",
      });
    }
    const raw = await request.text();
    if (raw.length > PAIR_BODY_LIMIT_BYTES) {
      return jsonResponse(413, {
        error: "request body exceeds limit",
        code: "PAYLOAD_TOO_LARGE",
      });
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonResponse(400, {
        error: "request body must be valid JSON",
        code: "INVALID_PARAMS",
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse(400, {
        error: "request body must be a JSON object",
        code: "INVALID_PARAMS",
      });
    }
    const clientKey =
      request.headers.get("cf-connecting-ip") ||
      request.headers.get("x-relay-client-key") ||
      "unknown";
    const result = this.hub.pair(body.code, clientKey);
    if (result.ok) {
      return jsonResponse(200, {
        clientToken: result.clientToken,
        room: result.room,
      });
    }
    return jsonResponse(result.status, {
      error: result.error,
      code: result.code,
    });
  }

  handleWebSocket(request, url) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse(426, {
        error: "websocket upgrade required",
        code: "UPGRADE_REQUIRED",
      });
    }
    const role = url.searchParams.get("role");
    const room = url.searchParams.get("room") ?? "";
    const token = requestToken(request, url);
    if (!role || !room || !token) {
      return jsonResponse(401, { error: "unauthorized", code: "UNAUTHORIZED" });
    }
    let preflight;
    if (role === "host") {
      preflight = this.hub.preflightHost(room, token);
    } else if (role === "client") {
      preflight = this.hub.preflightClient(room, token);
    } else {
      return jsonResponse(400, {
        error: "role must be host or client",
        code: "INVALID_PARAMS",
      });
    }
    if (!preflight.ok) {
      return jsonResponse(preflight.status, {
        error: preflight.error,
        code: preflight.code,
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const peerId = `${role}-${++this.connectionSeq}`;
    const peer = {
      id: peerId,
      send(data) {
        try {
          server.send(data);
        } catch {
          // Socket already closed.
        }
      },
      close(code, reason) {
        try {
          server.close(code, reason);
        } catch {
          // Socket already closed.
        }
      },
    };
    const attached =
      role === "host"
        ? this.hub.attachHost(room, token, peer)
        : this.hub.attachClient(room, token, peer);
    if (!attached.ok) {
      try {
        server.close(1008, attached.code);
      } catch {
        // Socket already closed.
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    server.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        try {
          server.close(1003, "text frames only");
        } catch {
          // Socket already closed.
        }
        return;
      }
      if (role === "host") this.hub.handleHostFrame(peerId, event.data);
      else this.hub.handleClientFrame(peerId, event.data);
    });
    server.addEventListener("close", () => {
      this.hub.handlePeerClose(peerId);
    });
    server.addEventListener("error", () => {
      this.hub.handlePeerClose(peerId);
    });
    return new Response(null, { status: 101, webSocket: client });
  }
}
