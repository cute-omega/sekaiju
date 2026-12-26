import { describe, expect, it } from "vitest";
import {
  DEFAULT_WEB_ACCESS_STUN_URLS,
  WEB_ACCESS_P2P_CHANNEL_LABEL,
  WEB_ACCESS_P2P_MAX_CONNECTIONS,
  WEB_ACCESS_P2P_TIMEOUT_MS,
  isP2PDescriptionSignal,
  isValidStunUrl,
  normalizeStunUrls,
  validateStunUrls,
} from "./web-access-p2p.js";

describe("web access P2P constants and STUN settings", () => {
  it("uses the documented defaults and bounds", () => {
    expect(DEFAULT_WEB_ACCESS_STUN_URLS).toEqual([
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
    ]);
    expect(WEB_ACCESS_P2P_CHANNEL_LABEL).toBe("pi-web-access-p2p");
    expect(WEB_ACCESS_P2P_TIMEOUT_MS).toBe(6_000);
    expect(WEB_ACCESS_P2P_MAX_CONNECTIONS).toBe(8);
  });

  it("validates STUN-only URLs and preserves the explicit host-only list", () => {
    expect(isValidStunUrl("stun:stun.example.test:3478")).toBe(true);
    expect(isValidStunUrl("stuns:stun.example.test:5349")).toBe(true);
    expect(isValidStunUrl("turn:turn.example.test")).toBe(false);
    expect(isValidStunUrl("https://stun.example.test")).toBe(false);
    expect(normalizeStunUrls(undefined)).toEqual([
      ...DEFAULT_WEB_ACCESS_STUN_URLS,
    ]);
    expect(validateStunUrls([])).toEqual({ ok: true, value: [] });
    expect(normalizeStunUrls(["stun:a.test", "stun:a.test"])).toEqual([
      "stun:a.test",
    ]);
    expect(normalizeStunUrls(["turn:turn.test"])).toEqual([
      ...DEFAULT_WEB_ACCESS_STUN_URLS,
    ]);
    expect(
      validateStunUrls(
        Array.from({ length: 9 }, (_, index) => `stun:s${index}.test:3478`),
      ).ok,
    ).toBe(false);
  });

  it("accepts only complete offer/answer signal descriptions", () => {
    expect(
      isP2PDescriptionSignal(
        { kind: "offer", description: { type: "offer", sdp: "v=0" } },
        "offer",
      ),
    ).toBe(true);
    expect(
      isP2PDescriptionSignal(
        { kind: "answer", description: { type: "answer", sdp: "" } },
        "answer",
      ),
    ).toBe(false);
    expect(
      isP2PDescriptionSignal(
        { kind: "offer", description: { type: "answer", sdp: "v=0" } },
        "offer",
      ),
    ).toBe(false);
  });
});
