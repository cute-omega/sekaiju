/**
 * WebRTC P2P transport constants and signaling payload types (Stage 8c).
 *
 * Signaling travels inside the existing relay room as `type: "signal"` frames
 * between a paired browser client and the host. Media/data encryption is DTLS
 * (part of WebRTC); the relay only sees opaque SDP and ICE candidates.
 */

export const DEFAULT_WEB_ACCESS_STUN_URLS: readonly string[] = [
  "stun:stun.cloudflare.com:3478",
  "stun:stun.l.google.com:19302",
];

export const WEB_ACCESS_STUN_URLS_MAX = 8;
export const WEB_ACCESS_STUN_URL_MAX_LENGTH = 256;
export const WEB_ACCESS_P2P_CHANNEL_LABEL = "pi-web-access-p2p";
export const WEB_ACCESS_P2P_TIMEOUT_MS = 6_000;
export const WEB_ACCESS_P2P_MAX_CONNECTIONS = 8;

export type WebAccessP2PConnectionCounts = {
  connecting: number;
  connected: number;
};

export type WebAccessP2POfferSignal = {
  kind: "offer";
  description: { type: "offer"; sdp: string };
};

export type WebAccessP2PAnswerSignal = {
  kind: "answer";
  description: { type: "answer"; sdp: string };
};

export type WebAccessP2PCandidateSignal = {
  kind: "candidate";
  candidate: Record<string, unknown> | null;
};

export type WebAccessP2PByeSignal = {
  kind: "bye";
};

export type WebAccessP2PRejectSignal = {
  kind: "reject";
  code: string;
  reason?: string;
};

export type WebAccessP2PSignal =
  | WebAccessP2POfferSignal
  | WebAccessP2PAnswerSignal
  | WebAccessP2PCandidateSignal
  | WebAccessP2PByeSignal
  | WebAccessP2PRejectSignal;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidStunUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > WEB_ACCESS_STUN_URL_MAX_LENGTH) return false;
  return /^stuns?:[^\s]+$/i.test(trimmed) && !/[?#]/.test(trimmed);
}

/**
 * Fill omitted or unusable settings with the documented default STUN list.
 * An explicit empty array stays empty (host candidates only).
 */
export function normalizeStunUrls(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [...DEFAULT_WEB_ACCESS_STUN_URLS];
  }
  if (!Array.isArray(value) || value.length > WEB_ACCESS_STUN_URLS_MAX) {
    return [...DEFAULT_WEB_ACCESS_STUN_URLS];
  }
  const urls: string[] = [];
  for (const entry of value) {
    if (!isValidStunUrl(entry)) return [...DEFAULT_WEB_ACCESS_STUN_URLS];
    const trimmed = entry.trim();
    if (!urls.includes(trimmed)) urls.push(trimmed);
  }
  return urls;
}

export type ValidateStunUrlsResult =
  | { ok: true; value: string[] }
  | { ok: false; error: string };

/** Strict write validation shared by renderer and Electron main. */
export function validateStunUrls(value: unknown): ValidateStunUrlsResult {
  if (value === undefined || value === null) {
    return { ok: true, value: [...DEFAULT_WEB_ACCESS_STUN_URLS] };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: "webAccess.stunUrls must be an array" };
  }
  if (value.length > WEB_ACCESS_STUN_URLS_MAX) {
    return {
      ok: false,
      error: `webAccess.stunUrls may contain at most ${WEB_ACCESS_STUN_URLS_MAX} entries`,
    };
  }
  const urls: string[] = [];
  for (const entry of value) {
    if (!isValidStunUrl(entry)) {
      return {
        ok: false,
        error:
          "webAccess.stunUrls entries must be stun: or stuns: URLs without TURN",
      };
    }
    const trimmed = entry.trim();
    if (!urls.includes(trimmed)) urls.push(trimmed);
  }
  return { ok: true, value: urls };
}

export function isP2PDescriptionSignal(
  value: unknown,
  kind: "offer" | "answer",
): value is { kind: "offer" | "answer"; description: { type: "offer" | "answer"; sdp: string } } {
  if (!isObjectRecord(value) || !isObjectRecord(value.description)) return false;
  return (
    value.kind === kind &&
    value.description.type === kind &&
    typeof value.description.sdp === "string" &&
    value.description.sdp.length > 0
  );
}
