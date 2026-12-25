/**
 * LAN web access to the state tree (Stage 8a).
 *
 * The settings section stays opt-in: off by default, loopback-only unless the
 * user explicitly enables LAN access. The HTTP server and token store live in
 * Electron main; this module owns the shared settings and status contracts.
 */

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
};

export const DEFAULT_WEB_ACCESS_SETTINGS: WebAccessSettings = {
  enabled: false,
  port: DEFAULT_WEB_ACCESS_PORT,
  lan: false,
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
};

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
  return {
    enabled: record.enabled === true,
    port: isValidWebAccessPort(record.port)
      ? record.port
      : DEFAULT_WEB_ACCESS_PORT,
    lan: record.lan === true,
  };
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
  return { ok: true, value: normalizeWebAccessSettings(value) };
}
