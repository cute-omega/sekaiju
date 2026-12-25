import { describe, expect, it } from "vitest";
import {
  COMPUTER_USE_EMERGENCY_STOP_SHORTCUT,
  DEFAULT_COMPUTER_USE_SETTINGS,
  normalizeComputerUseSettings,
  validateComputerUseSettings,
} from "./computer-use.js";

describe("computer use settings", () => {
  it("defaults to disabled with the emergency stop shortcut enabled", () => {
    expect(COMPUTER_USE_EMERGENCY_STOP_SHORTCUT).toBe(
      "CommandOrControl+Alt+Escape",
    );
    expect(DEFAULT_COMPUTER_USE_SETTINGS).toEqual({
      enabled: false,
      emergencyStopShortcut: true,
    });
    expect(normalizeComputerUseSettings(undefined)).toEqual(
      DEFAULT_COMPUTER_USE_SETTINGS,
    );
    expect(validateComputerUseSettings(undefined)).toEqual({
      ok: true,
      value: DEFAULT_COMPUTER_USE_SETTINGS,
    });
  });

  it("normalizes partial objects and rejects malformed fields", () => {
    expect(normalizeComputerUseSettings({ enabled: true })).toEqual({
      enabled: true,
      emergencyStopShortcut: true,
    });
    expect(
      normalizeComputerUseSettings({
        enabled: true,
        emergencyStopShortcut: false,
      }),
    ).toEqual({ enabled: true, emergencyStopShortcut: false });
    expect(
      normalizeComputerUseSettings({ enabled: "yes", emergencyStopShortcut: 0 }),
    ).toEqual(DEFAULT_COMPUTER_USE_SETTINGS);
    expect(
      validateComputerUseSettings({ enabled: false, emergencyStopShortcut: true }),
    ).toEqual({
      ok: true,
      value: { enabled: false, emergencyStopShortcut: true },
    });
    expect(validateComputerUseSettings(null)).toEqual({
      ok: true,
      value: DEFAULT_COMPUTER_USE_SETTINGS,
    });
    for (const invalid of [
      "off",
      [],
      { enabled: "yes" },
      { emergencyStopShortcut: 1 },
    ]) {
      expect(validateComputerUseSettings(invalid).ok).toBe(false);
    }
  });
});
