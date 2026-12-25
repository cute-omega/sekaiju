import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, WebAccessSettings, WebAccessStatus } from "@pi-desktop/shared";
import {
  normalizeWebAccessSettings,
  validateWebAccessSettings,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { Button, Input, SettingsToggle } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

function parsePortDraft(draft: string): number | null {
  const trimmed = draft.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isSafeInteger(port) ? port : null;
}

export function WebAccessSettingsSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const saved = normalizeWebAccessSettings(settings.webAccess);
  const [status, setStatus] = useState<WebAccessStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [busy, setBusy] = useState<"save" | "rotate" | "copy" | null>(null);
  const [portDraft, setPortDraft] = useState(String(saved.port));
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setPortDraft(String(saved.port));
  }, [saved.port]);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await api.getWebAccessStatus();
      if (mounted.current) setStatus(next);
    } catch {
      if (mounted.current) setError(t("settings.webAccess.saveError"));
    } finally {
      if (mounted.current) setLoadingStatus(false);
    }
  }, [t]);

  useEffect(() => {
    setLoadingStatus(true);
    void refreshStatus();
  }, [refreshStatus]);

  const persist = async (next: WebAccessSettings) => {
    if (busy) return;
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      await saveSettings({ webAccess: next });
      const updated = await api.getWebAccessStatus();
      if (mounted.current) setStatus(updated);
    } catch {
      if (mounted.current) setError(t("settings.webAccess.saveError"));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const commitPort = () => {
    if (busy) return;
    const parsed = parsePortDraft(portDraft);
    const validation = validateWebAccessSettings({
      ...saved,
      port: parsed,
    });
    if (parsed === null || !validation.ok) {
      setError(t("settings.webAccess.portInvalid"));
      setPortDraft(String(saved.port));
      return;
    }
    if (validation.value.port === saved.port) {
      setError(null);
      setPortDraft(String(saved.port));
      return;
    }
    void persist(validation.value);
  };

  const rotateToken = async () => {
    if (busy) return;
    setBusy("rotate");
    setError(null);
    setNotice(null);
    try {
      const next = await api.rotateWebAccessToken();
      if (mounted.current) {
        setStatus(next);
        setNotice(t("settings.webAccess.rotated"));
      }
    } catch {
      if (mounted.current) setError(t("settings.webAccess.rotateFailed"));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const copyLink = async () => {
    if (busy) return;
    setBusy("copy");
    setError(null);
    setNotice(null);
    try {
      const result = await api.copyWebAccessLink();
      if (mounted.current) {
        if (result.ok) setNotice(t("settings.webAccess.copied"));
        else setError(t("settings.webAccess.copyFailed"));
      }
    } catch {
      if (mounted.current) setError(t("settings.webAccess.copyFailed"));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const running = status?.running === true;
  const statusError = Boolean(status?.error);
  const statusText =
    loadingStatus && !status
      ? t("common.loading")
      : status?.error
        ? t("settings.webAccess.startError", { error: status.error })
        : running
          ? t("settings.webAccess.running", { url: status?.url ?? "" })
          : t("settings.webAccess.stopped");

  return (
    <SettingsCard
      title={t("settings.webAccess.title")}
      description={t("settings.webAccess.description")}
    >
      <SettingsRow
        title={t("settings.webAccess.enable")}
        description={t("settings.webAccess.enableDesc")}
      >
        <SettingsToggle
          checked={saved.enabled}
          label={t("settings.webAccess.enable")}
          disabled={busy !== null}
          busy={busy === "save"}
          onChange={() => void persist({ ...saved, enabled: !saved.enabled })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.webAccess.port")}
        description={t("settings.webAccess.portDesc")}
      >
        <Input
          className="settings-web-access-port"
          type="text"
          inputMode="numeric"
          aria-label={t("settings.webAccess.port")}
          value={portDraft}
          disabled={busy !== null}
          onChange={(event) => setPortDraft(event.target.value)}
          onBlur={commitPort}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitPort();
            } else if (event.key === "Escape") {
              setPortDraft(String(saved.port));
              setError(null);
            }
          }}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.webAccess.lan")}
        description={t("settings.webAccess.lanDesc")}
      >
        <SettingsToggle
          checked={saved.lan}
          label={t("settings.webAccess.lan")}
          disabled={busy !== null}
          onChange={() => void persist({ ...saved, lan: !saved.lan })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.webAccess.status")}
        description={t("settings.webAccess.tokenHint")}
        detail={
          <div
            className="settings-web-access-status"
            role={statusError ? "alert" : "status"}
          >
            <span className={statusError ? "settings-web-access-error" : undefined}>
              {statusText}
            </span>
            {running && status && status.urls.length > 1 ? (
              <span className="settings-web-access-urls">
                {status.urls.join(" · ")}
              </span>
            ) : null}
          </div>
        }
      >
        <div className="settings-web-access-actions">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!running || busy !== null}
            onClick={() => void copyLink()}
          >
            {t("settings.webAccess.copyLink")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy !== null}
            onClick={() => void rotateToken()}
          >
            {busy === "rotate"
              ? t("settings.webAccess.rotating")
              : t("settings.webAccess.rotate")}
          </Button>
        </div>
      </SettingsRow>
      {error ? (
        <p className="settings-web-access-message error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="settings-web-access-message" role="status">
          {notice}
        </p>
      ) : null}
    </SettingsCard>
  );
}
