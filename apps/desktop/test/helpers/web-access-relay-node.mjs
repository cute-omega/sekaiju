import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { RelayHub } from "../../../../workers/web-access-relay/src/core.ts";
import { WEB_ACCESS_RELAY_FRAME_VERSION } from "../../../../packages/shared/src/web-access-relay.ts";

function statusText(status) {
  if (status === 401) return "Unauthorized";
  if (status === 403) return "Forbidden";
  if (status === 400) return "Bad Request";
  if (status === 404) return "Not Found";
  if (status === 405) return "Method Not Allowed";
  if (status === 413) return "Payload Too Large";
  if (status === 429) return "Too Many Requests";
  return "Error";
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

/**
 * Local Node relay speaking the same RelayHub core as the Cloudflare Worker
 * Durable Object. Used by relay integration tests and host tunnel tests.
 */
export async function startNodeRelay(options = {}) {
  const hub = new RelayHub({
    ...(options.hubOptions ?? {}),
    now: options.now ?? options.hubOptions?.now,
    onChange: options.onChange ?? options.hubOptions?.onChange,
  });
  const sockets = new Set();
  const hostSockets = new Set();
  let peerSequence = 0;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
  });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        service: "web-access-relay",
        version: WEB_ACCESS_RELAY_FRAME_VERSION,
      });
      return;
    }
    if (url.pathname === "/pair") {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        sendJson(response, 405, {
          error: "method not allowed",
          code: "METHOD_NOT_ALLOWED",
        });
        return;
      }
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.byteLength;
        if (size > 4096) {
          tooLarge = true;
          break;
        }
        chunks.push(buffer);
      }
      if (tooLarge) {
        sendJson(response, 413, {
          error: "request body exceeds limit",
          code: "PAYLOAD_TOO_LARGE",
        });
        request.resume();
        return;
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        sendJson(response, 400, {
          error: "request body must be valid JSON",
          code: "INVALID_PARAMS",
        });
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJson(response, 400, {
          error: "request body must be a JSON object",
          code: "INVALID_PARAMS",
        });
        return;
      }
      const clientKey =
        request.headers["cf-connecting-ip"] ??
        request.headers["x-relay-client-key"] ??
        request.socket.remoteAddress ??
        "unknown";
      const result = hub.pair(body.code, String(clientKey));
      if (result.ok) {
        sendJson(response, 200, {
          clientToken: result.clientToken,
          room: result.room,
        });
      } else {
        sendJson(response, result.status, {
          error: result.error,
          code: result.code,
        });
      }
      return;
    }
    sendJson(response, 404, { error: "not found", code: "NOT_FOUND" });
  });

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const role = url.searchParams.get("role");
    const room = url.searchParams.get("room") ?? "";
    const authorization = request.headers.authorization;
    const bearer =
      typeof authorization === "string"
        ? /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim()
        : undefined;
    const token = bearer || url.searchParams.get("token") || "";
    const preflight =
      role === "host"
        ? hub.preflightHost(room, token)
        : role === "client"
          ? hub.preflightClient(room, token)
          : {
              ok: false,
              status: 400,
              code: "INVALID_PARAMS",
              error: "role must be host or client",
            };
    if (!preflight.ok) {
      socket.write(
        `HTTP/1.1 ${preflight.status} ${statusText(preflight.status)}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const peerId = `peer-${++peerSequence}`;
      sockets.add(ws);
      if (role === "host") hostSockets.add(ws);
      const peer = {
        id: peerId,
        send(data) {
          if (ws.readyState === 1) ws.send(data);
        },
        close(code, reason) {
          try {
            ws.close(code, reason);
          } catch {
            // Socket already closed.
          }
        },
      };
      const attached =
        role === "host"
          ? hub.attachHost(room, token, peer)
          : hub.attachClient(room, token, peer);
      if (!attached.ok) {
        ws.close(1008, attached.code);
        return;
      }
      ws.on("message", (data) => {
        const raw =
          typeof data === "string"
            ? data
            : Buffer.isBuffer(data)
              ? data.toString("utf8")
              : Buffer.from(data).toString("utf8");
        if (role === "host") hub.handleHostFrame(peerId, raw);
        else hub.handleClientFrame(peerId, raw);
      });
      ws.on("close", () => {
        sockets.delete(ws);
        hostSockets.delete(ws);
        hub.handlePeerClose(peerId);
      });
      ws.on("error", () => {
        hub.handlePeerClose(peerId);
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    hub,
    port,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    closeHosts() {
      for (const ws of [...hostSockets]) {
        try {
          ws.terminate();
        } catch {
          // Already closed.
        }
      }
    },
    async close() {
      for (const ws of [...sockets]) {
        try {
          ws.terminate();
        } catch {
          // Already closed.
        }
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function waitFor(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 3000;
  const intervalMs = options.intervalMs ?? 10;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        const value = predicate();
        if (value) {
          resolve(value);
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(
          new Error(
            options.message ?? `condition not met within ${timeoutMs}ms`,
          ),
        );
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

export function openRelaySocket(url, headers = {}) {
  return new Promise((resolve, reject) => {
    import("ws").then(({ WebSocket }) => {
      const socket = new WebSocket(url, { headers });
      const messages = [];
      socket.on("message", (data) => {
        try {
          messages.push(JSON.parse(data.toString("utf8")));
        } catch {
          // Ignore malformed server data in tests.
        }
      });
      let closed = false;
      const closeInfo = { code: null, reason: "" };
      socket.on("close", (code, reason) => {
        closed = true;
        closeInfo.code = code;
        closeInfo.reason = reason?.toString() ?? "";
      });
      socket.once("open", () => {
        resolve({
          socket,
          messages,
          closeInfo,
          isClosed: () => closed,
          send(frame) {
            socket.send(JSON.stringify(frame));
          },
          async waitForMessage(predicate, timeoutMs = 3000) {
            const started = Date.now();
            while (Date.now() - started <= timeoutMs) {
              const index = messages.findIndex(predicate);
              if (index >= 0) return messages.splice(index, 1)[0];
              if (closed) {
                throw new Error(
                  `socket closed (${closeInfo.code}: ${closeInfo.reason}) before message`,
                );
              }
              await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
            }
            throw new Error(`message not received within ${timeoutMs}ms`);
          },
          waitForClose(timeoutMs = 3000) {
            return new Promise((resolveClose, rejectClose) => {
              if (closed) {
                resolveClose(closeInfo);
                return;
              }
              const timer = setTimeout(() => {
                rejectClose(new Error(`socket did not close within ${timeoutMs}ms`));
              }, timeoutMs);
              socket.once("close", () => {
                clearTimeout(timer);
                resolveClose(closeInfo);
              });
            });
          },
          close() {
            socket.close();
          },
          terminate() {
            socket.terminate();
          },
        });
      });
      socket.once("error", (error) => reject(error));
      socket.once("unexpected-response", (_request, response) => {
        reject(new Error(`unexpected response ${response.statusCode}`));
      });
    });
  });
}
