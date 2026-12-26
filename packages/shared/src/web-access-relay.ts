/**
 * Relay protocol and pairing helpers shared by the Electron host tunnel,
 * the Cloudflare Worker room core, and tests.
 *
 * Frames are versioned JSON objects: `{ v: 1, id, type, ... }` where `type`
 * is one of `req`, `res`, `err`, `event`, or `signal`. Errors keep the same
 * `{ error, code }` shape as the LAN HTTP API.
 */
import type { WebAccessP2PSignal } from "./web-access-p2p.js";

export const WEB_ACCESS_RELAY_MAX_SIGNAL_BYTES = 16 * 1024;

export const WEB_ACCESS_RELAY_FRAME_VERSION = 1 as const;
export const WEB_ACCESS_RELAY_MAX_FRAME_BYTES = 256 * 1024;
export const WEB_ACCESS_RELAY_MAX_CLIENTS = 8;
export const WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND = 50;
export const WEB_ACCESS_RELAY_PAIR_CODE_LENGTH = 8;
export const WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const WEB_ACCESS_RELAY_PAIR_RATE_LIMIT = 5;
export const WEB_ACCESS_RELAY_PAIR_RATE_WINDOW_MS = 60 * 1000;
export const WEB_ACCESS_RELAY_CLIENT_TOKEN_BYTES = 32;

/**
 * Crockford Base32: 32 symbols, five bits each, excluding I, L, O, and U.
 * Eight characters therefore carry exactly 40 random bits.
 */
export const WEB_ACCESS_RELAY_PAIR_CODE_ALPHABET =
  "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export type WebAccessRelayRole = "host" | "client";
export type WebAccessRelayFrameId = number | string;

export type WebAccessRelayRequestFrame = {
  v: typeof WEB_ACCESS_RELAY_FRAME_VERSION;
  id: WebAccessRelayFrameId;
  type: "req";
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Assigned by the relay when forwarding to the host; echoed on responses. */
  clientId?: string;
};

export type WebAccessRelayResponseFrame = {
  v: typeof WEB_ACCESS_RELAY_FRAME_VERSION;
  id: WebAccessRelayFrameId;
  type: "res";
  status?: number;
  body?: unknown;
  clientId?: string;
};

export type WebAccessRelayErrorFrame = {
  v: typeof WEB_ACCESS_RELAY_FRAME_VERSION;
  id: WebAccessRelayFrameId;
  type: "err";
  status?: number;
  error: string;
  code: string;
  conflict?: unknown;
  clientId?: string;
};

export type WebAccessRelayEventFrame = {
  v: typeof WEB_ACCESS_RELAY_FRAME_VERSION;
  id: WebAccessRelayFrameId;
  type: "event";
  event: string;
  [key: string]: unknown;
};

export type WebAccessRelaySignalFrame = {
  v: typeof WEB_ACCESS_RELAY_FRAME_VERSION;
  id: WebAccessRelayFrameId;
  type: "signal";
  signal: WebAccessP2PSignal | Record<string, unknown>;
  /** Set by the relay on client→host frames; host targets a client by id. */
  clientId?: string;
};

export type WebAccessRelayFrame =
  | WebAccessRelayRequestFrame
  | WebAccessRelayResponseFrame
  | WebAccessRelayErrorFrame
  | WebAccessRelayEventFrame
  | WebAccessRelaySignalFrame;

export type WebAccessRelayPairingParams = {
  role: WebAccessRelayRole;
  room: string;
  token: string;
};

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    out += BASE64URL_ALPHABET[first >> 2] ?? "";
    out += BASE64URL_ALPHABET[((first & 3) << 4) | (second >> 4)] ?? "";
    if (index + 1 < bytes.length) {
      out +=
        BASE64URL_ALPHABET[((second & 15) << 2) | (third >> 6)] ?? "";
    }
    if (index + 2 < bytes.length) {
      out += BASE64URL_ALPHABET[third & 63] ?? "";
    }
  }
  return out;
}

export function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

/** Generate an 8-character Crockford Base32 pairing code (40 random bits). */
export function generatePairingCode(
  randomBytes: (length: number) => Uint8Array = (length) => {
    const bytes = new Uint8Array(length);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  },
): string {
  const bytes = randomBytes(5);
  let code = "";
  let buffer = 0;
  let bits = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    for (let bit = 7; bit >= 0; bit -= 1) {
      buffer = (buffer << 1) | ((byte >> bit) & 1);
      bits += 1;
      if (bits === 5) {
        code += WEB_ACCESS_RELAY_PAIR_CODE_ALPHABET[buffer] ?? "";
        buffer = 0;
        bits = 0;
      }
    }
  }
  return code;
}

export function normalizePairingCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (compact.length !== WEB_ACCESS_RELAY_PAIR_CODE_LENGTH) return null;
  for (const character of compact) {
    if (!WEB_ACCESS_RELAY_PAIR_CODE_ALPHABET.includes(character)) return null;
  }
  return compact;
}

export function isValidPairingCode(value: unknown): value is string {
  return normalizePairingCode(value) !== null;
}

/** Display a code as `XXXX-XXXX`; acceptance still ignores separators. */
export function formatPairingCode(value: string): string {
  const normalized = normalizePairingCode(value);
  if (!normalized) return "";
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

/** Build the WebSocket URL for a host or browser on the relay. */
export function webAccessRelaySocketUrl(
  baseUrl: string,
  params: WebAccessRelayPairingParams,
): string {
  const url = new URL(baseUrl);
  url.protocol =
    url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  url.search = "";
  url.hash = "";
  url.searchParams.set("role", params.role);
  url.searchParams.set("room", params.room);
  url.searchParams.set("token", params.token);
  return url.toString();
}

/** Convert a configured relay URL to an HTTP(S) URL for the `/pair` route. */
export function webAccessRelayHttpUrl(baseUrl: string, path = "/"): string {
  const url = new URL(baseUrl);
  url.protocol =
    url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString();
}
