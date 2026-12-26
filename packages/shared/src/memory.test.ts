import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_SETTINGS,
  MEMORY_KINDS,
  MEMORY_SCOPES,
  normalizeMemorySettings,
  validateMemorySettings,
} from "./memory.js";

describe("memory settings", () => {
  it("defaults to enabled and normalizes malformed sections", () => {
    expect(DEFAULT_MEMORY_SETTINGS).toEqual({ enabled: true });
    expect(normalizeMemorySettings(undefined)).toEqual({ enabled: true });
    expect(normalizeMemorySettings(null)).toEqual({ enabled: true });
    expect(normalizeMemorySettings("off")).toEqual({ enabled: true });
    expect(normalizeMemorySettings({})).toEqual({ enabled: true });
    expect(normalizeMemorySettings({ enabled: "false" })).toEqual({ enabled: true });
    expect(normalizeMemorySettings({ enabled: false })).toEqual({ enabled: false });
  });

  it("validates writes without accepting non-boolean enabled values", () => {
    expect(validateMemorySettings(undefined)).toEqual({
      ok: true,
      value: { enabled: true },
    });
    expect(validateMemorySettings(null)).toEqual({
      ok: true,
      value: { enabled: true },
    });
    expect(validateMemorySettings({ enabled: false })).toEqual({
      ok: true,
      value: { enabled: false },
    });
    for (const invalid of ["yes", 1, [], { enabled: "no" }, { enabled: 0 }]) {
      expect(validateMemorySettings(invalid).ok).toBe(false);
    }
  });

  it("exposes the persisted scope and kind vocabulary", () => {
    expect(MEMORY_SCOPES).toEqual(["global", "project", "session"]);
    expect(MEMORY_KINDS).toEqual(["fact", "preference", "convention"]);
  });
});
