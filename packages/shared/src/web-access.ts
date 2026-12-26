/**
 * LAN web access to the state tree (Stage 8a) and optional cross-network
 * relay configuration (Stage 8b).
 *
 * The settings section stays opt-in: off by default, loopback-only unless the
 * user explicitly enables LAN access, and relay off unless a relay URL is set.
 */

import {
  DEFAULT_WEB_ACCESS_STUN_URLS,
  normalizeStunUrls,
  validateStunUrls,
  type WebAccessP2PConnectionCounts,
} from "./web-access-p2p.js";

export const DEFAULT_WEB_ACCESS_PORT = 8378;
export const WEB_ACCESS_PORT_MIN = 1;
export const WEB_ACCESS_PORT_MAX = 65535;

export type WebAccessSettings = {
  /** Start the local state-tree web server. Default false. */
  enabled: boolean;
  /** TCP port for the server. Default 8378. */
  port: number;
  /** Bind 0.0.0.0 instead of 127.0.0.1. Default false. */
  lan: boolean;
  /** Optional Cloudflare Worker relay URL; absent/empty disables relay. */
  relayUrl?: string;
  /** STUN servers for WebRTC P2P; empty array means host candidates only. */
  stunUrls?: string[];
};

export const DEFAULT_WEB_ACCESS_SETTINGS: WebAccessSettings = {
  enabled: false,
  port: DEFAULT_WEB_ACCESS_PORT,
  lan: false,
  stunUrls: [...DEFAULT_WEB_ACCESS_STUN_URLS],
};

export type WebAccessRelayConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "disconnected";

export type WebAccessRelayStatus = {
  /** True when a relay URL is configured (even if the feature is disabled). */
  configured: boolean;
  relayUrl: string;
  state: WebAccessRelayConnectionState;
  connected: boolean;
  /** Last relay connection failure; never contains tokens. */
  error: string | null;
  /** Current one-time pairing code, or null when unavailable/expired. */
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  /** WebRTC P2P peers currently negotiating or connected to this host. */
  p2p: WebAccessP2PConnectionCounts;
};

export type WebAccessStatus = {
  enabled: boolean;
  running: boolean;
  /** Bind address: 127.0.0.1 by default, 0.0.0.0 when LAN access is enabled. */
  host: string;
  port: number;
  lan: boolean;
  /** Primary available URL while running, or null when stopped. */
  url: string | null;
  /** Loopback plus any LAN URLs while running; empty when stopped. */
  urls: string[];
  /** Human-readable listen failure; the enabled setting is preserved. */
  error: string | null;
  /** Read-only outbound relay tunnel state. */
  relay: WebAccessRelayStatus;
};

export const DEFAULT_WEB_ACCESS_RELAY_STATUS: WebAccessRelayStatus = {
  configured: false,
  relayUrl: "",
  state: "disabled",
  connected: false,
  error: null,
  pairingCode: null,
  pairingExpiresAt: null,
  p2p: { connecting: 0, connected: 0 },
};

const LOOPBACK_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);

type RelayUrlResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

/**
 * Normalize an optional relay URL. Empty means relay off. Remote relays must
 * use TLS (`https:`/`wss:`); plaintext is accepted only for loopback dev.
 */
export function normalizeRelayUrl(value: unknown): RelayUrlResult {
  if (value === undefined || value === null) {
    return { ok: true, value: "" };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "webAccess.relayUrl must be a string" };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: "" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "webAccess.relayUrl must be a valid URL" };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "webAccess.relayUrl must not contain credentials",
    };
  }
  if (
    parsed.protocol !== "https:" &&
    parsed.protocol !== "wss:" &&
    parsed.protocol !== "http:" &&
    parsed.protocol !== "ws:"
  ) {
    return {
      ok: false,
      error: "webAccess.relayUrl must use https or wss",
    };
  }
  if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
    return {
      ok: false,
      error: "webAccess.relayUrl must be an origin without a path or query",
    };
  }
  const loopback = LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  if (
    (parsed.protocol === "http:" || parsed.protocol === "ws:") &&
    !loopback
  ) {
    return {
      ok: false,
      error: "webAccess.relayUrl must use https or wss outside localhost",
    };
  }
  return { ok: true, value: `${parsed.protocol}//${parsed.host}` };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidWebAccessPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= WEB_ACCESS_PORT_MIN &&
    value <= WEB_ACCESS_PORT_MAX
  );
}

/** Fill omitted or unusable fields with the documented defaults. */
export function normalizeWebAccessSettings(value: unknown): WebAccessSettings {
  const record = isObjectRecord(value) ? value : {};
  const settings: WebAccessSettings = {
    enabled: record.enabled === true,
    port: isValidWebAccessPort(record.port)
      ? record.port
      : DEFAULT_WEB_ACCESS_PORT,
    lan: record.lan === true,
  };
  const relay = normalizeRelayUrl(record.relayUrl);
  if (relay.ok && relay.value) settings.relayUrl = relay.value;
  settings.stunUrls = normalizeStunUrls(record.stunUrls);
  return settings;
}

export type ValidateWebAccessSettingsResult =
  | { ok: true; value: WebAccessSettings }
  | { ok: false; error: string };

/** Strict write validation shared by renderer and Electron main. */
export function validateWebAccessSettings(
  value: unknown,
): ValidateWebAccessSettingsResult {
  if (value === undefined || value === null) {
    return { ok: true, value: { ...DEFAULT_WEB_ACCESS_SETTINGS } };
  }
  if (!isObjectRecord(value)) {
    return { ok: false, error: "webAccess must be an object" };
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return { ok: false, error: "webAccess.enabled must be a boolean" };
  }
  if (value.lan !== undefined && typeof value.lan !== "boolean") {
    return { ok: false, error: "webAccess.lan must be a boolean" };
  }
  if (value.port !== undefined && !isValidWebAccessPort(value.port)) {
    return {
      ok: false,
      error: `webAccess.port must be an integer between ${WEB_ACCESS_PORT_MIN} and ${WEB_ACCESS_PORT_MAX}`,
    };
  }
  if (value.relayUrl !== undefined) {
    const relay = normalizeRelayUrl(value.relayUrl);
    if (!relay.ok) return relay;
  }
  if (value.stunUrls !== undefined) {
    const stun = validateStunUrls(value.stunUrls);
    if (!stun.ok) return stun;
  }
  return { ok: true, value: normalizeWebAccessSettings(value) };
}
