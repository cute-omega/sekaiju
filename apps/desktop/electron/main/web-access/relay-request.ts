import {
  WEB_ACCESS_RELAY_FRAME_VERSION,
  type WebAccessRelayFrameId,
} from "@pi-desktop/shared";
import type { WebAccessRequest, WebAccessRequestHandler } from "./server";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFrameId(value: unknown): value is WebAccessRelayFrameId {
  return (
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "string"
  );
}

function parseJsonObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export type RelayFrameSender = (frame: Record<string, unknown>) => void;

/**
 * Validate one request frame and execute it through the shared
 * WebAccessRequestHandler. Both the relay tunnel and the WebRTC DataChannel
 * path call this, so authentication, body limits, routing, and error mapping
 * stay identical across transports.
 */
export async function handleRelayRequestFrame(
  handler: WebAccessRequestHandler,
  frame: Record<string, unknown>,
  send: RelayFrameSender,
  clientId?: string,
): Promise<void> {
  const id = isFrameId(frame.id) ? frame.id : 0;
  if (
    !isFrameId(frame.id) ||
    typeof frame.method !== "string" ||
    !frame.method.trim() ||
    typeof frame.path !== "string" ||
    !frame.path.startsWith("/")
  ) {
    send({
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id,
      type: "err",
      status: 400,
      error: "invalid request frame",
      code: "INVALID_PARAMS",
      ...(clientId ? { clientId } : {}),
    });
    return;
  }
  let headers: Record<string, string> = {};
  if (frame.headers !== undefined) {
    if (!isRecord(frame.headers)) {
      send({
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id,
        type: "err",
        status: 400,
        error: "headers must be an object of strings",
        code: "INVALID_PARAMS",
        ...(clientId ? { clientId } : {}),
      });
      return;
    }
    for (const [key, value] of Object.entries(frame.headers)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  let body: string | undefined;
  if (frame.body !== undefined) {
    try {
      body = JSON.stringify(frame.body);
    } catch {
      send({
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id,
        type: "err",
        status: 400,
        error: "body is not serializable",
        code: "INVALID_PARAMS",
        ...(clientId ? { clientId } : {}),
      });
      return;
    }
  }
  const request: WebAccessRequest = {
    method: frame.method,
    url: frame.path,
    headers,
    body,
    transport: "relay",
    ...(clientId ? { connectionId: clientId } : {}),
  };
  try {
    const response = await handler.handle(request);
    const parsed = parseJsonObject(response.body);
    if (response.status >= 200 && response.status < 300) {
      send({
        v: WEB_ACCESS_RELAY_FRAME_VERSION,
        id: frame.id,
        type: "res",
        status: response.status,
        body: parsed ?? response.body,
        ...(clientId ? { clientId } : {}),
      });
      return;
    }
    const message =
      parsed && typeof parsed.error === "string"
        ? parsed.error
        : "request failed";
    const code =
      parsed && typeof parsed.code === "string" ? parsed.code : "INTERNAL";
    send({
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: frame.id,
      type: "err",
      status: response.status,
      error: message,
      code,
      ...(parsed && parsed.conflict !== undefined
        ? { conflict: parsed.conflict }
        : {}),
      ...(clientId ? { clientId } : {}),
    });
  } catch {
    send({
      v: WEB_ACCESS_RELAY_FRAME_VERSION,
      id: frame.id,
      type: "err",
      status: 500,
      error: "request failed",
      code: "INTERNAL",
      ...(clientId ? { clientId } : {}),
    });
  }
}
