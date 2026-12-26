import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  SessionEventChainStatus,
  SessionEventsResponse,
  SessionReplayResponse,
  SessionSummary,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { portalToBody } from "../../lib/portal-visibility";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import { Badge, Button, OverlayBackdrop, Select, TooltipButton } from "../../components/ui";
import { IconClose, IconFileText, IconRefresh } from "../../components/icons";
import {
  eventLogChainTone,
  eventLogReasonKey,
  filterSessionEvents,
  sessionEventKinds,
} from "./event-log-model";

function formatEventTime(ts: number, locale: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return String(ts);
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function chainLabelKey(chain: SessionEventChainStatus): string {
  if (!chain.ok) return "sessionEvents.chainBroken";
  return "sessionEvents.chainOk";
}

/**
 * Read-only session event log viewer: chain validation state, kind filter,
 * seq/ts/summary rows, and an on-demand replay comparison. Trimmed, damaged,
 * or disabled logs are surfaced explicitly rather than silently treated as
 * empty or consistent.
 */
export function EventLogDialog({
  session,
  onClose,
}: {
  session: Pick<SessionSummary, "id" | "title">;
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<SessionEventsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState("all");
  const [replay, setReplay] = useState<SessionReplayResponse | null>(null);
  const [replaying, setReplaying] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const loadedSession = useRef(session.id);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setReplay(null);
    try {
      const next = await api.getSessionEvents(session.id);
      if (loadedSession.current !== session.id) return;
      setData(next);
    } catch (cause) {
      if (loadedSession.current !== session.id) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (loadedSession.current === session.id) setLoading(false);
    }
  }, [session.id]);

  useEffect(() => {
    loadedSession.current = session.id;
    setData(null);
    setKindFilter("all");
    void load();
  }, [load, session.id]);

  useEffect(() => {
    closeRef.current?.focus();
    const previous = document.body.style.overflow;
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
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  const kinds = useMemo(
    () => sessionEventKinds(data?.events ?? []),
    [data],
  );
  const visibleEvents = useMemo(
    () => filterSessionEvents(data?.events ?? [], kindFilter),
    [data, kindFilter],
  );

  const checkReplay = async () => {
    if (replaying) return;
    setReplaying(true);
    try {
      setReplay(await api.replaySession(session.id));
    } catch (cause) {
      setReplay({
        sessionId: session.id,
        replayable: false,
        reason: "ERROR",
        detail: cause instanceof Error ? cause.message : String(cause),
        chain: data?.chain ?? {
          ok: false,
          truncated: false,
          eventCount: 0,
        },
      });
    } finally {
      setReplaying(false);
    }
  };

  const chain = data?.chain;
  const tone = chain ? eventLogChainTone(chain) : "ok";
  const reasonText = (reason?: string) =>
    reason === "ERROR"
      ? t("sessionEvents.replayError")
      : t(eventLogReasonKey(reason));

  const dialog = (
    <OverlayBackdrop
      className="overlay event-log-dialog-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog event-log-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="event-log-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="event-log-head">
          <div className="event-log-heading">
            <h2 id="event-log-dialog-title" className="event-log-title">
              <IconFileText size={16} aria-hidden />
              {t("sessionEvents.open")}
            </h2>
            <p className="event-log-session-title" title={session.title}>
              {session.title}
            </p>
          </div>
          <div className="event-log-head-actions">
            <TooltipButton
              type="button"
              className="event-log-icon-button"
              tooltip={t("sessionEvents.refresh")}
              ariaLabel={t("sessionEvents.refresh")}
              disabled={loading}
              onClick={() => void load()}
            >
              <IconRefresh size={15} />
            </TooltipButton>
            <TooltipButton
              ref={closeRef}
              type="button"
              className="event-log-icon-button"
              tooltip={t("sessionEvents.close")}
              ariaLabel={t("sessionEvents.close")}
              onClick={onClose}
            >
              <IconClose size={16} />
            </TooltipButton>
          </div>
        </header>

        {loading && !data ? (
          <div className="event-log-state" role="status" aria-live="polite">
            <span className="route-pending-indicator" aria-hidden />
            {t("sessionEvents.loading")}
          </div>
        ) : error && !data ? (
          <div className="event-log-state event-log-error" role="alert">
            <p>{t("sessionEvents.loadError")}</p>
            <p className="event-log-detail">{error}</p>
            <Button variant="secondary" onClick={() => void load()}>
              {t("sessionEvents.retry")}
            </Button>
          </div>
        ) : data ? (
          <>
            <div className="event-log-toolbar">
              <div
                className="event-log-chain-status"
                data-chain-state={tone}
                role="status"
                aria-live="polite"
              >
                <Badge tone={tone === "ok" ? "success" : tone === "trimmed" ? "warning" : "error"}>
                  {t(chainLabelKey(data.chain), {
                    seq: data.chain.brokenAtSeq ?? data.chain.trimmedAtSeq ?? 0,
                    count: data.chain.eventCount,
                  })}
                </Badge>
                <span className="event-log-chain-count">
                  {t("sessionEvents.eventCount", { count: data.chain.eventCount })}
                </span>
              </div>
              <div className="event-log-controls">
                <label className="event-log-filter">
                  <span>{t("sessionEvents.filter")}</span>
                  <Select
                    aria-label={t("sessionEvents.filter")}
                    value={kindFilter}
                    onChange={(event) => setKindFilter(event.target.value)}
                  >
                    <option value="all">{t("sessionEvents.allKinds")}</option>
                    {kinds.map((kind) => (
                      <option key={kind} value={kind}>
                        {kind}
                      </option>
                    ))}
                  </Select>
                </label>
                <Button
                  variant="secondary"
                  disabled={replaying}
                  onClick={() => void checkReplay()}
                >
                  {replaying ? t("sessionEvents.replayChecking") : t("sessionEvents.replayCheck")}
                </Button>
              </div>
            </div>

            {!data.enabled ? (
              <div className="event-log-notice warning" role="status">
                {t("sessionEvents.disabled")}
              </div>
            ) : null}
            {data.chain.truncated ? (
              <div className="event-log-notice warning" role="alert">
                {t("sessionEvents.truncated")}
              </div>
            ) : null}
            {!data.replayable && data.reason ? (
              <div className="event-log-notice danger" role="alert" data-reason={data.reason}>
                {t("sessionEvents.unavailable", { reason: reasonText(data.reason) })}
                {data.detail ? <span className="event-log-detail"> {data.detail}</span> : null}
              </div>
            ) : null}
            {replay ? (
              <div
                className={`event-log-notice ${
                  replay.replayable && replay.diff?.consistent ? "success" : "danger"
                }`}
                data-replay-state={
                  replay.replayable
                    ? replay.diff?.consistent
                      ? "consistent"
                      : "mismatch"
                    : "unavailable"
                }
                role="status"
              >
                {replay.replayable && replay.diff?.consistent
                  ? t("sessionEvents.replayConsistent")
                  : replay.replayable
                    ? t("sessionEvents.replayMismatch", {
                        fields: (replay.diff?.mismatched ?? []).join(", "),
                      })
                    : t("sessionEvents.replayUnavailable", {
                        reason: reasonText(replay.reason),
                      })}
              </div>
            ) : null}

            {visibleEvents.length === 0 ? (
              <div className="event-log-empty" role="status">
                {data.events.length === 0
                  ? t("sessionEvents.empty")
                  : t("sessionEvents.filterEmpty")}
              </div>
            ) : (
              <div className="event-log-table-wrap">
                <table className="event-log-table">
                  <thead>
                    <tr>
                      <th scope="col">{t("sessionEvents.seq")}</th>
                      <th scope="col">{t("sessionEvents.time")}</th>
                      <th scope="col">{t("sessionEvents.kind")}</th>
                      <th scope="col">{t("sessionEvents.summary")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleEvents.map((event) => (
                      <tr key={event.seq} data-event-seq={event.seq} data-event-kind={event.kind}>
                        <td className="event-log-seq">{event.seq}</td>
                        <td className="event-log-time">{formatEventTime(event.ts, locale)}</td>
                        <td className="event-log-kind">{event.kind}</td>
                        <td className="event-log-summary">{event.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </div>
    </OverlayBackdrop>
  );

  return typeof document === "undefined" ? dialog : portalToBody(dialog);
}
