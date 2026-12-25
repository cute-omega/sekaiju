import { describe, expect, it } from "vitest";
import {
  DEFAULT_WEB_ACCESS_PORT,
  DEFAULT_WEB_ACCESS_SETTINGS,
  isValidWebAccessPort,
  normalizeWebAccessSettings,
  validateWebAccessSettings,
} from "./web-access.js";

describe("web access settings", () => {
  it("defaults to disabled loopback access on port 8378", () => {
    expect(DEFAULT_WEB_ACCESS_PORT).toBe(8378);
    expect(DEFAULT_WEB_ACCESS_SETTINGS).toEqual({
      enabled: false,
      port: 8378,
      lan: false,
    });
    expect(normalizeWebAccessSettings(undefined)).toEqual(
      DEFAULT_WEB_ACCESS_SETTINGS,
    );
    expect(validateWebAccessSettings(undefined)).toEqual({
      ok: true,
      value: DEFAULT_WEB_ACCESS_SETTINGS,
    });
  });

  it("normalizes partial objects and rejects malformed fields", () => {
    expect(
      normalizeWebAccessSettings({ enabled: true, port: 9000, lan: true }),
    ).toEqual({ enabled: true, port: 9000, lan: true });
    expect(normalizeWebAccessSettings({ enabled: "yes", port: 0 })).toEqual(
      DEFAULT_WEB_ACCESS_SETTINGS,
    );
    expect(validateWebAccessSettings({ enabled: true })).toEqual({
      ok: true,
      value: { enabled: true, port: 8378, lan: false },
    });
    expect(validateWebAccessSettings(null)).toEqual({
      ok: true,
      value: DEFAULT_WEB_ACCESS_SETTINGS,
    });
    for (const invalid of [
      "off",
      [],
      { enabled: "yes" },
      { lan: 1 },
      { port: 0 },
      { port: 65536 },
      { port: 80.5 },
      { port: "8378" },
    ]) {
      expect(validateWebAccessSettings(invalid).ok).toBe(false);
    }
    expect(isValidWebAccessPort(1)).toBe(true);
    expect(isValidWebAccessPort(65535)).toBe(true);
    expect(isValidWebAccessPort(65536)).toBe(false);
  });
});
