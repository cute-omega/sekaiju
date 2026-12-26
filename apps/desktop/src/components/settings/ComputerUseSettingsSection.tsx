import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, ComputerUseBackendStatus } from "@pi-desktop/shared";
import {
  COMPUTER_USE_EMERGENCY_STOP_SHORTCUT,
  normalizeComputerUseSettings,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { SettingsToggle } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

export function ComputerUseSettingsSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const saved = normalizeComputerUseSettings(settings.computerUse);
  const [status, setStatus] = useState<ComputerUseBackendStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refreshStatus = useCallback(async (silent = false) => {
    try {
      const next = await api.getComputerUseStatus();
      if (mounted.current) setStatus(next);
    } catch {
      if (!silent && mounted.current) setError(t("settings.computerUse.loadError"));
    } finally {
      if (!silent && mounted.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    setLoading(true);
    void refreshStatus(false);
    const timer = window.setInterval(() => {
      void refreshStatus(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [refreshStatus]);

  const persist = async (next: typeof saved) => {
    if (busy) return;
    setBusy("save");
    setError(null);
    try {
      await saveSettings({ computerUse: next });
      await refreshStatus(true);
    } catch {
      if (mounted.current) setError(t("settings.computerUse.saveError"));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const statusText =
    loading && !status
      ? t("common.loading")
      : status?.supported === false
        ? t("settings.computerUse.backendUnsupported")
        : status
          ? t("settings.computerUse.backendDetail", {
              helper: status.helperRunning
                ? t("settings.computerUse.helperRunning")
                : t("settings.computerUse.helperIdle"),
              shortcut: status.emergencyStopRegistered
                ? t("settings.computerUse.shortcutRegistered")
                : t("settings.computerUse.shortcutUnavailable"),
            })
          : t("settings.computerUse.loadError");

  return (
    <SettingsCard
      title={t("settings.computerUse.title")}
      description={t("settings.computerUse.description")}
    >
      <SettingsRow
        title={t("settings.computerUse.enable")}
        description={t("settings.computerUse.enableDesc")}
      >
        <SettingsToggle
          checked={saved.enabled}
          label={t("settings.computerUse.enable")}
          disabled={busy !== null}
          busy={busy === "save"}
          onChange={() => void persist({ ...saved, enabled: !saved.enabled })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.computerUse.liveView")}
        description={t("settings.computerUse.liveViewDesc")}
      >
        <SettingsToggle
          checked={saved.liveView}
          label={t("settings.computerUse.liveView")}
          disabled={busy !== null}
          busy={busy === "save"}
          onChange={() => void persist({ ...saved, liveView: !saved.liveView })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.computerUse.overlay")}
        description={t("settings.computerUse.overlayDesc")}
      >
        <SettingsToggle
          checked={saved.overlay}
          label={t("settings.computerUse.overlay")}
          disabled={busy !== null}
          busy={busy === "save"}
          onChange={() => void persist({ ...saved, overlay: !saved.overlay })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.computerUse.emergencyStop")}
        description={t("settings.computerUse.emergencyStopDesc", {
          shortcut: COMPUTER_USE_EMERGENCY_STOP_SHORTCUT,
        })}
      >
        <SettingsToggle
          checked={saved.emergencyStopShortcut}
          label={t("settings.computerUse.emergencyStop")}
          disabled={busy !== null}
          onChange={() =>
            void persist({
              ...saved,
              emergencyStopShortcut: !saved.emergencyStopShortcut,
            })
          }
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.computerUse.backendStatus")}
        description={t("settings.computerUse.backendStatusDesc")}
        detail={
          <div
            className="settings-computer-use-status"
            role={status?.error ? "alert" : "status"}
          >
            <span>{status?.error ? status.error : statusText}</span>
          </div>
        }
      >
        <span />
      </SettingsRow>
      {error ? (
        <div className="settings-computer-use-error" role="alert">
          {error}
        </div>
      ) : null}
    </SettingsCard>
  );
}
