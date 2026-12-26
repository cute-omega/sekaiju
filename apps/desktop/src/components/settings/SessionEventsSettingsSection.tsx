import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { SettingsToggle, Input } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

const DEFAULT_RETENTION_DAYS = 30;

function normalizeSection(settings: AppSettings): {
  enabled: boolean;
  retentionDays: number;
} {
  const section = settings.sessionEvents;
  const enabled = section?.enabled !== false;
  const days =
    typeof section?.retentionDays === "number" &&
    Number.isInteger(section.retentionDays) &&
    section.retentionDays >= 1 &&
    section.retentionDays <= 3650
      ? section.retentionDays
      : DEFAULT_RETENTION_DAYS;
  return { enabled, retentionDays: days };
}

/** Settings card for the append-only session event log retention controls. */
export function SessionEventsSettingsSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const saved = normalizeSection(settings);
  const [daysDraft, setDaysDraft] = useState(String(saved.retentionDays));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDaysDraft(String(saved.retentionDays));
  }, [saved.retentionDays]);

  const saveEnabled = async (enabled: boolean) => {
    setError(null);
    try {
      await saveSettings({
        sessionEvents: { enabled, retentionDays: saved.retentionDays },
      });
    } catch {
      setError(t("sessionEvents.saveError"));
    }
  };

  const saveRetention = async () => {
    const parsed = Number(daysDraft);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
      setError(t("sessionEvents.retentionDaysInvalid"));
      return;
    }
    if (parsed === saved.retentionDays) {
      setError(null);
      return;
    }
    setError(null);
    try {
      await saveSettings({
        sessionEvents: { enabled: saved.enabled, retentionDays: parsed },
      });
    } catch {
      setError(t("sessionEvents.saveError"));
    }
  };

  return (
    <SettingsCard
      title={t("sessionEvents.settingsTitle")}
      description={t("sessionEvents.settingsDescription")}
    >
      <SettingsRow
        title={t("sessionEvents.enable")}
        description={t("sessionEvents.enableDesc")}
      >
        <SettingsToggle
          checked={saved.enabled}
          label={t("sessionEvents.enable")}
          onChange={() => void saveEnabled(!saved.enabled)}
        />
      </SettingsRow>
      <SettingsRow
        title={t("sessionEvents.retentionDays")}
        description={t("sessionEvents.retentionDaysDesc")}
      >
        <Input
          className="session-events-retention-input"
          type="number"
          min={1}
          max={3650}
          step={1}
          value={daysDraft}
          aria-label={t("sessionEvents.retentionDays")}
          onChange={(event) => setDaysDraft(event.target.value)}
          onBlur={() => void saveRetention()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void saveRetention();
            }
          }}
        />
      </SettingsRow>
      {error ? (
        <div className="settings-computer-use-error" role="alert">
          {error}
        </div>
      ) : null}
    </SettingsCard>
  );
}
