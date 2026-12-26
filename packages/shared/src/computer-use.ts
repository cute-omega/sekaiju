/**
 * Desktop computer-use settings and backend status (Stage 9a).
 *
 * Computer use is opt-in and disabled by default. The emergency-stop shortcut
 * is enabled by default so it remains available even before the feature is
 * turned on; the backend still refuses every action while disabled.
 */

export const COMPUTER_USE_EMERGENCY_STOP_SHORTCUT =
  "CommandOrControl+Alt+Escape";

export type ComputerUseSettings = {
  /** Allow the Computer tool to drive the local desktop. Default false. */
  enabled: boolean;
  /** Register the global emergency-stop shortcut. Default true. */
  emergencyStopShortcut: boolean;
  /** Allow authenticated web clients to subscribe to live screen frames. Default false. */
  liveView: boolean;
  /** Show the click-through action annotation overlay. Default true. */
  overlay: boolean;
};

export const DEFAULT_COMPUTER_USE_SETTINGS: ComputerUseSettings = {
  enabled: false,
  emergencyStopShortcut: true,
  liveView: false,
  overlay: true,
};

export type ComputerBackendKind = "windows-powershell" | "unsupported";

export type ComputerUseBackendStatus = {
  /** Node/Electron platform name, e.g. win32, darwin, linux. */
  platform: string;
  supported: boolean;
  backend: ComputerBackendKind;
  /** True while the persistent helper process is alive. */
  helperRunning: boolean;
  /** Last backend failure, never containing user input. */
  error: string | null;
  emergencyStopRegistered: boolean;
  emergencyStopShortcut: string;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Fill omitted or unusable fields with the documented defaults. */
export function normalizeComputerUseSettings(
  value: unknown,
): ComputerUseSettings {
  const record = isObjectRecord(value) ? value : {};
  return {
    enabled: record.enabled === true,
    emergencyStopShortcut: record.emergencyStopShortcut !== false,
    liveView: record.liveView === true,
    overlay: record.overlay !== false,
  };
}

export type ValidateComputerUseSettingsResult =
  | { ok: true; value: ComputerUseSettings }
  | { ok: false; error: string };

/** Strict write validation shared by renderer and Electron main. */
export function validateComputerUseSettings(
  value: unknown,
): ValidateComputerUseSettingsResult {
  if (value === undefined || value === null) {
    return { ok: true, value: { ...DEFAULT_COMPUTER_USE_SETTINGS } };
  }
  if (!isObjectRecord(value)) {
    return { ok: false, error: "computerUse must be an object" };
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return { ok: false, error: "computerUse.enabled must be a boolean" };
  }
  if (
    value.emergencyStopShortcut !== undefined &&
    typeof value.emergencyStopShortcut !== "boolean"
  ) {
    return {
      ok: false,
      error: "computerUse.emergencyStopShortcut must be a boolean",
    };
  }
  if (value.liveView !== undefined && typeof value.liveView !== "boolean") {
    return {
      ok: false,
      error: "computerUse.liveView must be a boolean",
    };
  }
  if (value.overlay !== undefined && typeof value.overlay !== "boolean") {
    return {
      ok: false,
      error: "computerUse.overlay must be a boolean",
    };
  }
  return { ok: true, value: normalizeComputerUseSettings(value) };
}
