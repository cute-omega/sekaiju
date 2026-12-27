import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ShareRecord, ShareScope } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { portalToBody } from "../../lib/portal-visibility";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import { Badge, Button, OverlayBackdrop, TooltipButton } from "../../components/ui";
import { IconClose, IconCopy, IconDownload, IconLink } from "../../components/icons";
import {
  SHARE_TTL_SECONDS,
  shareState,
  type ShareTtlChoice,
} from "./share-dialog-model";

/** Save exported text as a file through the renderer's blob download. */
function downloadExport(filename: string, mimeType: string, text: string) {
  let url: string | null = null;
  try {
    url = URL.createObjectURL(new Blob([text], { type: mimeType }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.rel = "noopener";
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    if (url) {
      const revoke = url;
      window.setTimeout(() => URL.revokeObjectURL(revoke), 1500);
    }
  }
}

/**
 * Read-only share links and session exports for one session.
 *
 * A created link is shown once (the host stores only its hash); the list below
 * carries metadata and view counts, never tokens.
 */
export function ShareDialog({
  sessionId,
  sessionTitle,
  onClose,
}: {
  sessionId: string;
  sessionTitle?: string;
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const [shares, setShares] = useState<ShareRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [scope, setScope] = useState<ShareScope>("transcript");
  const [ttl, setTtl] = useState<ShareTtlChoice>("hour");
  const [busy, setBusy] = useState(false);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [createdUrls, setCreatedUrls] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const [actionError, setActionError] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const current = ++requestId.current;
    setLoading(true);
    setError(false);
    try {
      const result = await api.listShares(sessionId);
      if (requestId.current !== current) return;
      setShares(result.shares ?? []);
    } catch {
      if (requestId.current !== current) return;
      setError(true);
    } finally {
      if (requestId.current === current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setShares([]);
    setCreatedUrl(null);
    setCreatedUrls({});
    setCopiedId(null);
    void load();
    return () => {
      requestId.current += 1;
    };
  }, [load]);

  useEffect(() => {
    closeRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  const create = async () => {
    setBusy(true);
    setActionError(false);
    setCopiedId(null);
    try {
      const result = await api.createShare({
        sessionId,
        scope,
        ttlSeconds: SHARE_TTL_SECONDS[ttl],
      });
      setCreatedUrl(result.url);
      setCreatedUrls((current) => ({
        ...current,
        [result.share.id]: result.url,
      }));
      await load();
    } catch {
      setActionError(true);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string | null | undefined, id: string) => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
    } catch {
      setActionError(true);
    }
  };

  const revoke = async (id: string) => {
    setActionError(false);
    try {
      await api.revokeShare(id);
      await load();
    } catch {
      setActionError(true);
    }
  };

  const runExport = async (kind: "markdown" | "json" | "stateTree") => {
    setExporting(kind);
    setActionError(false);
    try {
      const file =
        kind === "stateTree"
          ? await api.exportStateTree(sessionId)
          : await api.exportSession(sessionId, kind);
      downloadExport(file.filename, file.mimeType, file.text);
    } catch {
      setActionError(true);
    } finally {
      setExporting(null);
    }
  };

  const dialog = (
    <OverlayBackdrop
      className="overlay share-dialog-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog usage-dialog share-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="usage-head">
          <div>
            <h2 id="share-dialog-title" className="usage-title">
              <IconLink size={16} aria-hidden />
              {t("share.title")}
            </h2>
            {sessionTitle ? (
              <p className="usage-session-title" title={sessionTitle}>
                {sessionTitle}
              </p>
            ) : null}
          </div>
          <div className="usage-head-actions">
            <TooltipButton
              ref={closeRef}
              type="button"
              className="usage-icon-button"
              tooltip={t("share.close")}
              ariaLabel={t("share.close")}
              onClick={onClose}
            >
              <IconClose size={16} />
            </TooltipButton>
          </div>
        </header>

        <section className="share-section" aria-label={t("share.create")}>
          <div className="share-row">
            <label className="share-label" htmlFor="share-scope">
              {t("share.scopeLabel")}
            </label>
            <select
              id="share-scope"
              className="share-select"
              value={scope}
              onChange={(event) => setScope(event.target.value as ShareScope)}
            >
              <option value="transcript">{t("share.scopeTranscript")}</option>
              <option value="stateTree">{t("share.scopeStateTree")}</option>
              <option value="artifact">{t("share.scopeArtifact")}</option>
            </select>
            <label className="share-label" htmlFor="share-ttl">
              {t("share.ttlLabel")}
            </label>
            <select
              id="share-ttl"
              className="share-select"
              value={ttl}
              onChange={(event) => setTtl(event.target.value as ShareTtlChoice)}
            >
              <option value="hour">{t("share.ttlHour")}</option>
              <option value="day">{t("share.ttlDay")}</option>
              <option value="never">{t("share.ttlNever")}</option>
            </select>
            <Button
              type="button"
              className="share-create"
              disabled={busy}
              onClick={() => void create()}
            >
              {t("share.create")}
            </Button>
          </div>
          <p className="share-hint">{t("share.localOnly")}</p>
          {createdUrl ? (
            <div className="share-created" role="status">
              <div className="share-created-head">
                <strong>{t("share.created")}</strong>
                <span>{t("share.createdHint")}</span>
              </div>
              <div className="share-link-row">
                <code className="share-link" title={createdUrl}>
                  {createdUrl}
                </code>
                <Button
                  type="button"
                  data-action="copy-created-share-link"
                  onClick={() => void copy(createdUrl, "created")}
                >
                  <IconCopy size={14} aria-hidden />
                  {copiedId === "created" ? t("share.copied") : t("share.copy")}
                </Button>
              </div>
            </div>
          ) : null}
        </section>

        <section className="share-section" aria-label={t("share.listTitle")}>
          <h3 className="share-heading">{t("share.listTitle")}</h3>
          {loading ? (
            <div className="usage-state" role="status" aria-live="polite">
              <span className="route-pending-indicator" aria-hidden />
              {t("share.loading")}
            </div>
          ) : error ? (
            <div className="usage-state error" role="alert">
              <p>{t("share.loadError")}</p>
              <Button type="button" onClick={() => void load()}>
                {t("share.retry")}
              </Button>
            </div>
          ) : shares.length === 0 ? (
            <p className="share-empty">{t("share.empty")}</p>
          ) : (
            <ul className="share-list">
              {shares.map((share) => {
                const state = shareState(share);
                return (
                  <li key={share.id} className="share-item">
                    <div className="share-item-main">
                      <Badge>{t(`share.scope${share.scope[0].toUpperCase()}${share.scope.slice(1)}`)}</Badge>
                      <Badge>{t(`share.${state}`)}</Badge>
                      <span className="share-views">
                        {t("share.views", { count: share.viewCount })}
                      </span>
                    </div>
                    <div className="share-item-meta">
                      <span>{t("share.createdLabel")}: {share.createdAt}</span>
                      <span>
                        {t("share.expiresLabel")}: {share.expiresAt ?? t("share.ttlNever")}
                      </span>
                    </div>
                    {state === "active" ? (
                      <div className="share-item-actions">
                        {createdUrls[share.id] ? (
                          <Button
                            type="button"
                            data-action="copy-share-link"
                            onClick={() =>
                              void copy(createdUrls[share.id], share.id)
                            }
                          >
                            <IconCopy size={14} aria-hidden />
                            {copiedId === share.id
                              ? t("share.copied")
                              : t("share.copy")}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          data-action="revoke-share"
                          onClick={() => void revoke(share.id)}
                        >
                          {t("share.revoke")}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="share-section" aria-label={t("share.exportTitle")}>
          <h3 className="share-heading">{t("share.exportTitle")}</h3>
          <div className="share-row">
            <Button
              type="button"
              disabled={exporting !== null}
              onClick={() => void runExport("markdown")}
            >
              <IconDownload size={14} aria-hidden />
              {t("share.exportMarkdown")}
            </Button>
            <Button
              type="button"
              disabled={exporting !== null}
              onClick={() => void runExport("json")}
            >
              <IconDownload size={14} aria-hidden />
              {t("share.exportJson")}
            </Button>
            <Button
              type="button"
              disabled={exporting !== null}
              onClick={() => void runExport("stateTree")}
            >
              <IconDownload size={14} aria-hidden />
              {t("share.exportStateTree")}
            </Button>
          </div>
        </section>

        {actionError ? (
          <div className="usage-state error" role="alert">
            <p>{t("share.actionError")}</p>
          </div>
        ) : null}
      </div>
    </OverlayBackdrop>
  );

  return portalToBody(dialog);
}
