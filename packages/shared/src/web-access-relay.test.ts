import { describe, expect, it } from "vitest";
import {
  WEB_ACCESS_RELAY_FRAME_VERSION,
  WEB_ACCESS_RELAY_MAX_CLIENTS,
  WEB_ACCESS_RELAY_MAX_FRAME_BYTES,
  WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND,
  WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS,
  encodeBase64Url,
  formatPairingCode,
  generatePairingCode,
  isValidPairingCode,
  normalizePairingCode,
  randomBase64Url,
  webAccessRelayHttpUrl,
  webAccessRelaySocketUrl,
} from "./web-access-relay.js";

describe("web access relay protocol helpers", () => {
  it("exposes the documented relay limits and frame version", () => {
    expect(WEB_ACCESS_RELAY_FRAME_VERSION).toBe(1);
    expect(WEB_ACCESS_RELAY_MAX_FRAME_BYTES).toBe(256 * 1024);
    expect(WEB_ACCESS_RELAY_MAX_CLIENTS).toBe(8);
    expect(WEB_ACCESS_RELAY_MAX_FRAMES_PER_SECOND).toBe(50);
    expect(WEB_ACCESS_RELAY_PAIR_CODE_TTL_MS).toBe(10 * 60 * 1000);
  });

  it("generates and normalizes 8-character Crockford base32 pairing codes", () => {
    const code = generatePairingCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(code).not.toMatch(/[ILOU]/);
    expect(isValidPairingCode(code)).toBe(true);
    expect(normalizePairingCode(formatPairingCode(code))).toBe(code);
    expect(normalizePairingCode(code.toLowerCase())).toBe(code);
    expect(normalizePairingCode(` ${code.slice(0, 4)}-${code.slice(4)} `)).toBe(
      code,
    );
    expect(normalizePairingCode("ABCDO345")).toBeNull();
    expect(normalizePairingCode("ABCD234")).toBeNull();
    expect(generatePairingCode(() => new Uint8Array([0, 0, 0, 0, 0]))).toBe(
      "00000000",
    );
    expect(
      generatePairingCode(() => new Uint8Array([255, 255, 255, 255, 255])),
    ).toBe("ZZZZZZZZ");
  });

  it("builds WebSocket and HTTP relay URLs from the configured origin", () => {
    expect(
      webAccessRelaySocketUrl("https://relay.example.test", {
        role: "host",
        room: "room-1",
        token: "device-token",
      }),
    ).toBe(
      "wss://relay.example.test/ws?role=host&room=room-1&token=device-token",
    );
    expect(
      webAccessRelaySocketUrl("http://127.0.0.1:8787", {
        role: "client",
        room: "room 1",
        token: "client-token",
      }),
    ).toBe(
      "ws://127.0.0.1:8787/ws?role=client&room=room+1&token=client-token",
    );
    expect(webAccessRelayHttpUrl("wss://relay.example.test", "/pair")).toBe(
      "https://relay.example.test/pair",
    );
  });

  it("encodes base64url tokens without padding", () => {
    expect(encodeBase64Url(new Uint8Array([0xfb, 0xff, 0xbf]))).toBe("-_-_");
    const token = randomBase64Url(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url").length).toBe(32);
  });
});
