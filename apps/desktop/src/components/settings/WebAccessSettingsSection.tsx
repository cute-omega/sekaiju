import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, WebAccessSettings, WebAccessStatus } from "@pi-desktop/shared";
import {
  formatPairingCode,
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
  const { t, i18n } = useTranslation();
  const saved = normalizeWebAccessSettings(settings.webAccess);
  const [status, setStatus] = useState<WebAccessStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [busy, setBusy] = useState<
    "save" | "rotate" | "copy" | "relayCode" | "relayRevoke" | null
  >(null);
  const [portDraft, setPortDraft] = useState(String(saved.port));
  const [relayDraft, setRelayDraft] = useState(saved.relayUrl ?? "");
  const [stunDraft, setStunDraft] = useState((saved.stunUrls ?? []).join(", "));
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

  useEffect(() => {
    setRelayDraft(saved.relayUrl ?? "");
  }, [saved.relayUrl]);

  useEffect(() => {
    setStunDraft((saved.stunUrls ?? []).join(", "));
  }, [saved.stunUrls]);

  const refreshStatus = useCallback(
    async (silent = false) => {
      try {
        const next = await api.getWebAccessStatus();
        if (mounted.current) setStatus(next);
      } catch {
        if (!silent && mounted.current) {
          setError(t("settings.webAccess.saveError"));
        }
      } finally {
        if (!silent && mounted.current) setLoadingStatus(false);
      }
    },
    [t],
  );

  useEffect(() => {
    setLoadingStatus(true);
    void refreshStatus(false);
    // Poll so relay connection/pairing state updates without reopening Settings.
    const timer = window.setInterval(() => {
      void refreshStatus(true);
    }, 2500);
    return () => window.clearInterval(timer);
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

  const commitRelayUrl = () => {
    if (busy) return;
    const validation = validateWebAccessSettings({
      ...saved,
      relayUrl: relayDraft.trim(),
    });
    if (!validation.ok) {
      setError(t("settings.webAccess.relayUrlInvalid"));
      setRelayDraft(saved.relayUrl ?? "");
      return;
    }
    if ((validation.value.relayUrl ?? "") === (saved.relayUrl ?? "")) {
      setError(null);
      setRelayDraft(saved.relayUrl ?? "");
      return;
    }
    void persist(validation.value);
  };

  const commitStunUrls = () => {
    if (busy) return;
    const urls = stunDraft
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    const validation = validateWebAccessSettings({
      ...saved,
      stunUrls: urls,
    });
    if (!validation.ok) {
      setError(t("settings.webAccess.stunUrlsInvalid"));
      setStunDraft((saved.stunUrls ?? []).join(", "));
      return;
    }
    if (
      JSON.stringify(validation.value.stunUrls ?? []) ===
      JSON.stringify(saved.stunUrls ?? [])
    ) {
      setError(null);
      setStunDraft((saved.stunUrls ?? []).join(", "));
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

  const updatePairing = async (kind: "relayCode" | "relayRevoke") => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      const next =
        kind === "relayCode"
          ? await api.regenerateWebAccessPairingCode()
          : await api.revokeWebAccessRelayClients();
      if (mounted.current) {
        setStatus(next);
        setNotice(
          t(
            kind === "relayCode"
              ? "settings.webAccess.pairingRegenerated"
              : "settings.webAccess.clientsRevoked",
          ),
        );
      }
    } catch {
      if (mounted.current) setError(t("settings.webAccess.relayActionFailed"));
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

  const relay = status?.relay;
  const relayState = relay?.state ?? "disabled";
  const relayStatusError = Boolean(relay?.error);
  const relayText =
    loadingStatus && !status
      ? t("common.loading")
      : relay?.error
        ? t("settings.webAccess.relayError", { error: relay.error })
        : relayState === "connected"
          ? t("settings.webAccess.relayConnected")
          : relayState === "connecting"
            ? t("settings.webAccess.relayConnecting")
            : relayState === "disabled"
              ? t("settings.webAccess.relayDisabled")
              : t("settings.webAccess.relayDisconnected");

  const pairingCode = relay?.pairingCode ?? null;
  const pairingExpiresAt = relay?.pairingExpiresAt ?? null;
  const pairingExpired = Boolean(
    pairingCode && pairingExpiresAt && Date.now() >= pairingExpiresAt,
  );
  const pairingText = pairingCode
    ? formatPairingCode(pairingCode)
    : t("settings.webAccess.pairingCodeNone");
  const pairingExpiryText =
    pairingCode && pairingExpiresAt
      ? pairingExpired
        ? t("settings.webAccess.pairingCodeExpired")
        : t("settings.webAccess.pairingCodeExpires", {
            time: new Date(pairingExpiresAt).toLocaleTimeString(
              i18n.language || undefined,
              { hour: "2-digit", minute: "2-digit" },
            ),
          })
      : null;
  const relayControlsDisabled =
    busy !== null || !saved.enabled || !(saved.relayUrl ?? "");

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
        title={t("settings.webAccess.relayUrl")}
        description={t("settings.webAccess.relayUrlDesc")}
      >
        <Input
          className="settings-web-access-relay-url"
          type="text"
          inputMode="url"
          aria-label={t("settings.webAccess.relayUrl")}
          placeholder={t("settings.webAccess.relayUrlPlaceholder")}
          value={relayDraft}
          disabled={busy !== null}
          onChange={(event) => setRelayDraft(event.target.value)}
          onBlur={commitRelayUrl}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitRelayUrl();
            } else if (event.key === "Escape") {
              setRelayDraft(saved.relayUrl ?? "");
              setError(null);
            }
          }}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.webAccess.stunUrls")}
        description={t("settings.webAccess.stunUrlsDesc")}
      >
        <Input
          className="settings-web-access-stun-urls"
          type="text"
          aria-label={t("settings.webAccess.stunUrls")}
          placeholder={t("settings.webAccess.stunUrlsPlaceholder")}
          value={stunDraft}
          disabled={busy !== null}
          onChange={(event) => setStunDraft(event.target.value)}
          onBlur={commitStunUrls}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitStunUrls();
            } else if (event.key === "Escape") {
              setStunDraft((saved.stunUrls ?? []).join(", "));
              setError(null);
            }
          }}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.webAccess.relayStatus")}
        description={t("settings.webAccess.relayUrlDesc")}
        detail={
          <div
            className="settings-web-access-status"
            role={relayStatusError ? "alert" : "status"}
          >
            <span
              className={
                relayStatusError ? "settings-web-access-error" : undefined
              }
            >
              {relayText}
            </span>
            <span className="settings-web-access-p2p">
              {t("settings.webAccess.p2pCounts", {
                connecting: relay?.p2p?.connecting ?? 0,
                connected: relay?.p2p?.connected ?? 0,
              })}
            </span>
          </div>
        }
      >
        <span />
      </SettingsRow>
      <SettingsRow
        title={t("settings.webAccess.pairingCode")}
        description={t("settings.webAccess.pairingCodeDesc")}
        detail={
          <div className="settings-web-access-status" role="status">
            <span className="settings-web-access-pairing-code">
              {pairingText}
            </span>
            {pairingExpiryText ? (
              <span
                className={
                  pairingExpired ? "settings-web-access-error" : "settings-web-access-urls"
                }
              >
                {pairingExpiryText}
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
            disabled={relayControlsDisabled}
            onClick={() => void updatePairing("relayCode")}
          >
            {busy === "relayCode"
              ? t("settings.webAccess.regeneratingPairingCode")
              : t("settings.webAccess.regeneratePairingCode")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={relayControlsDisabled}
            onClick={() => void updatePairing("relayRevoke")}
          >
            {busy === "relayRevoke"
              ? t("settings.webAccess.revokingClients")
              : t("settings.webAccess.revokeAllClients")}
          </Button>
        </div>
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
