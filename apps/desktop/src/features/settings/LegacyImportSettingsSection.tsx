import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LegacyImportStatus } from "@pi-desktop/shared";
import { Button } from "../../components/ui";
import { api } from "../../lib/api";
import { SettingsCard, SettingsRow } from "./primitives";
import {
  LEGACY_IMPORT_DECIDED_EVENT,
  LEGACY_IMPORT_OPEN_EVENT,
  formatLegacyImportTime,
} from "./LegacyImportWizard";

type Confirmation = "importPi" | "migrate";

export function LegacyImportSettingsSection() {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<LegacyImportStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const mounted = useRef(false);
  const operation = useRef(false);
  const confirmationRef = useRef<HTMLHeadingElement>(null);
  const language = i18n.resolvedLanguage ?? i18n.language ?? "en";

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.getLegacyImportStatus();
      if (mounted.current) setStatus(next);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const refreshAfterWizard = () => { void refresh(); };
    window.addEventListener(LEGACY_IMPORT_DECIDED_EVENT, refreshAfterWizard);
    return () => {
      mounted.current = false;
      window.removeEventListener(LEGACY_IMPORT_DECIDED_EVENT, refreshAfterWizard);
    };
  }, [refresh]);

  useEffect(() => {
    if (confirmation) {
      confirmationRef.current?.focus({ preventScroll: true });
      confirmationRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [confirmation]);

  const disabled = loading || busy || restarting || !status || status.overridden;
  const setNoticeForMigration = (destinationExists: boolean) => {
    setMessage(t(destinationExists
      ? "settings.legacyImport.destinationExists"
      : "settings.legacyImport.restarting"));
  };
  const confirm = async () => {
    if (!confirmation || disabled || operation.current) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      if (confirmation === "importPi") {
        const result = await api.importLegacyPiConfig();
        if (result.status === "failed") {
          throw new Error(result.error ?? "import failed");
        }
        if (mounted.current) {
          setMessage(t("settings.legacyImport.importDone", {
            count: result.files,
            time: formatLegacyImportTime(result.importedAt, language),
          }));
          setConfirmation(null);
        }
        await refresh();
      } else {
        const result = await api.migrateLegacyDataDir();
        if (result.migration?.status === "failed") {
          throw new Error(result.migration.error ?? "migration failed");
        }
        if (mounted.current) {
          setNoticeForMigration(result.migration?.status === "destination-exists");
          setConfirmation(null);
          if (result.restarting) setRestarting(true);
        }
        if (!result.restarting) await refresh();
      }
    } catch (cause) {
      if (mounted.current) {
        setError(t(
          confirmation === "importPi"
            ? "settings.legacyImport.importFailed"
            : "settings.legacyImport.migrationFailed",
          { error: cause instanceof Error ? cause.message : String(cause) },
        ));
      }
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const reopenWizard = async () => {
    if (disabled || operation.current) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await api.resetLegacyImportDecision();
      if (mounted.current) {
        setStatus(next);
        setConfirmation(null);
        window.dispatchEvent(new Event(LEGACY_IMPORT_OPEN_EVENT));
      }
    } catch (cause) {
      if (mounted.current) {
        setError(t("settings.legacyImport.operationError", {
          error: cause instanceof Error ? cause.message : String(cause),
        }));
      }
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const confirmationTitle = confirmation === "importPi"
    ? t("settings.legacyImport.importPiConfirmTitle")
    : t("settings.legacyImport.migrateConfirmTitle");
  const lastImport = status?.piImportedAt
    ? t("settings.legacyImport.importPiLast", {
        time: formatLegacyImportTime(status.piImportedAt, language),
        count: status.piImportedFiles,
      })
    : t("settings.legacyImport.importPiNever");

  return (
    <div className="settings-legacy-import" aria-busy={loading || busy || restarting}>
      <SettingsCard
        title={t("settings.legacyImport.settingsTitle")}
        description={t("settings.legacyImport.settingsDescription")}
      >
        {status ? (
          <>
            <SettingsRow
              title={t("settings.legacyImport.importPi")}
              description={t("settings.legacyImport.importPiConfirmHint")}
              detail={<span className="settings-storage-path">{lastImport}</span>}
            >
              <Button
                variant="secondary"
                disabled={disabled || !status.piConfigExists}
                onClick={() => { setError(null); setMessage(null); setConfirmation("importPi"); }}
              >
                {t("settings.legacyImport.importPi")}
              </Button>
            </SettingsRow>
            {!status.piConfigExists ? (
              <p className="settings-storage-message">{t("settings.legacyImport.importPiUnavailable")}</p>
            ) : null}

            <SettingsRow
              title={t("settings.legacyImport.migrate")}
              description={t("settings.legacyImport.migrateUnavailable", {
                source: status.legacyDataDir ?? "~/.pi-desktop",
                destination: status.dataDir,
              })}
            >
              <Button
                variant="secondary"
                disabled={disabled || !status.canMigrateLegacy}
                onClick={() => { setError(null); setMessage(null); setConfirmation("migrate"); }}
              >
                {t("settings.legacyImport.migrate")}
              </Button>
            </SettingsRow>

            <SettingsRow
              title={t("settings.legacyImport.reopenWizard")}
              description={t("settings.legacyImport.reopenHint")}
            >
              <Button
                variant="secondary"
                disabled={disabled}
                onClick={() => void reopenWizard()}
              >
                {t("settings.legacyImport.reopenWizard")}
              </Button>
            </SettingsRow>
          </>
        ) : (
          <SettingsRow title={t("settings.legacyImport.settingsTitle")}>
            {loading ? (
              <span role="status">{t("common.loading")}</span>
            ) : (
              <Button variant="secondary" onClick={() => void refresh()}>
                {t("settings.storage.retry")}
              </Button>
            )}
          </SettingsRow>
        )}

        {confirmation && status ? (
          <div className="settings-storage-confirmation" role="region" aria-label={confirmationTitle}>
            <h4 ref={confirmationRef} tabIndex={-1}>{confirmationTitle}</h4>
            {confirmation === "importPi" ? (
              <p>{t("settings.legacyImport.importPiConfirmHint")}</p>
            ) : (
              <>
                <dl>
                  <dt>{t("settings.storage.source")}</dt>
                  <dd>{status.legacyDataDir ?? "~/.pi-desktop"}</dd>
                  <dt>{t("settings.storage.destination")}</dt>
                  <dd>{status.dataDir}</dd>
                </dl>
                <p>{t("settings.legacyImport.migrateConfirmHint", {
                  source: status.legacyDataDir ?? "~/.pi-desktop",
                  destination: status.dataDir,
                })}</p>
              </>
            )}
            <div className="settings-storage-actions">
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => setConfirmation(null)}
              >
                {t("settings.legacyImport.cancel")}
              </Button>
              <Button disabled={busy || restarting} onClick={() => void confirm()}>
                {restarting
                  ? t("settings.legacyImport.restarting")
                  : busy
                    ? t("settings.legacyImport.importing")
                    : t(confirmation === "importPi"
                        ? "settings.legacyImport.importPiConfirm"
                        : "settings.legacyImport.migrateConfirm")}
              </Button>
            </div>
          </div>
        ) : null}
        {message ? <p className="settings-storage-message" role="status">{message}</p> : null}
        {error ? <p className="settings-storage-message error" role="alert">{error}</p> : null}
      </SettingsCard>
    </div>
  );
}
