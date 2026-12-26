import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UsageSessionSummary, UiMessage } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { portalToBody } from "../../lib/portal-visibility";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import { Badge, Button, OverlayBackdrop, TooltipButton } from "../../components/ui";
import { IconActivity, IconClose, IconRefresh } from "../../components/icons";
import {
  formatUsageCost,
  formatUsageDuration,
  formatUsageTokens,
  topToolDurations,
  usageModelLabel,
} from "./usage-panel-model";

/** Read-only session usage panel: totals, per-turn rows, and top tool time. */
export function UsageDialog({
  sessionId,
  sessionTitle,
  messages,
  onClose,
}: {
  sessionId: string;
  sessionTitle?: string;
  messages: readonly UiMessage[];
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const [summary, setSummary] = useState<UsageSessionSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const current = ++requestId.current;
    setLoading(true);
    setError(false);
    try {
      const next = await api.getUsageSessionSummary(sessionId);
      if (requestId.current !== current) return;
      setSummary(next);
    } catch {
      if (requestId.current !== current) return;
      setError(true);
    } finally {
      if (requestId.current === current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setSummary(null);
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

  const tools = useMemo(() => topToolDurations(messages), [messages]);
  const totals = summary?.totals;
  const hasUsage = Boolean(summary && summary.turns.length > 0) || Boolean(totals && totals.eventCount > 0);

  const dialog = (
    <OverlayBackdrop
      className="overlay usage-dialog-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dialog usage-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="usage-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="usage-head">
          <div>
            <h2 id="usage-dialog-title" className="usage-title">
              <IconActivity size={16} aria-hidden />
              {t("usage.title")}
            </h2>
            {sessionTitle ? (
              <p className="usage-session-title" title={sessionTitle}>
                {sessionTitle}
              </p>
            ) : null}
          </div>
          <div className="usage-head-actions">
            <TooltipButton
              type="button"
              className="usage-icon-button"
              tooltip={t("usage.refresh")}
              ariaLabel={t("usage.refresh")}
              disabled={loading}
              onClick={() => void load()}
            >
              <IconRefresh size={15} />
            </TooltipButton>
            <TooltipButton
              ref={closeRef}
              type="button"
              className="usage-icon-button"
              tooltip={t("usage.close")}
              ariaLabel={t("usage.close")}
              onClick={onClose}
            >
              <IconClose size={16} />
            </TooltipButton>
          </div>
        </header>

        {loading && !summary ? (
          <div className="usage-state" role="status" aria-live="polite">
            <span className="route-pending-indicator" aria-hidden />
            {t("usage.loading")}
          </div>
        ) : error && !summary ? (
          <div className="usage-state error" role="alert">
            <p>{t("usage.loadError")}</p>
            <Button variant="secondary" onClick={() => void load()}>
              {t("usage.retry")}
            </Button>
          </div>
        ) : summary && totals ? (
          <>
            <section aria-label={t("usage.sessionTotal")}>
              <div className="usage-section-title">{t("usage.sessionTotal")}</div>
              <div className="usage-summary">
                <div className="usage-stat">
                  <div className="usage-stat-label">{t("usage.total")}</div>
                  <div className="usage-stat-value" data-usage-total>
                    {formatUsageTokens(totals.totalTokens)}
                  </div>
                </div>
                <div className="usage-stat">
                  <div className="usage-stat-label">{t("usage.input")}</div>
                  <div className="usage-stat-value" data-usage-input>
                    {formatUsageTokens(totals.promptTokens)}
                  </div>
                </div>
                <div className="usage-stat">
                  <div className="usage-stat-label">{t("usage.cached")}</div>
                  <div className="usage-stat-value" data-usage-cached>
                    {formatUsageTokens(totals.cachedTokens)}
                  </div>
                </div>
                <div className="usage-stat">
                  <div className="usage-stat-label">{t("usage.output")}</div>
                  <div className="usage-stat-value" data-usage-output>
                    {formatUsageTokens(totals.completionTokens)}
                  </div>
                </div>
              </div>
              <div className="usage-stat" style={{ marginTop: 8 }}>
                <div className="usage-stat-label">{t("usage.estimatedCost")}</div>
                <div className="usage-stat-value" data-usage-cost>
                  {formatUsageCost(totals.costEstimate, totals.currency)}
                </div>
              </div>
            </section>

            {totals.usageUnavailableProviders.length > 0 ? (
              <div className="usage-notice warning" role="status" data-usage-unavailable>
                {t("usage.usageUnavailable", {
                  providers: totals.usageUnavailableProviders.join(", "),
                })}
              </div>
            ) : null}

            {!hasUsage ? (
              <div className="usage-state" role="status">
                {t("usage.empty")}
              </div>
            ) : (
              <>
                <section aria-label={t("usage.turns")}>
                  <div className="usage-section-title">{t("usage.turns")}</div>
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th scope="col">{t("usage.turn")}</th>
                          <th scope="col">{t("usage.model")}</th>
                          <th scope="col" className="num">
                            {t("usage.tokens")}
                          </th>
                          <th scope="col" className="num">
                            {t("usage.duration")}
                          </th>
                          <th scope="col" className="num">
                            {t("usage.cost")}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.turns.map((turn, index) => (
                          <tr key={turn.turnId} data-usage-turn={turn.turnId}>
                            <td className="usage-mono">
                              {index + 1}
                            </td>
                            <td className="wrap">
                              {usageModelLabel(turn.providerId, turn.modelId)}
                            </td>
                            <td className="num" title={`${formatUsageTokens(turn.promptTokens)} / ${formatUsageTokens(turn.cachedTokens)} / ${formatUsageTokens(turn.completionTokens)}`}>
                              {formatUsageTokens(turn.totalTokens)}
                            </td>
                            <td className="num">{formatUsageDuration(turn.durationMs)}</td>
                            <td className="num">
                              {formatUsageCost(turn.costEstimate, turn.currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section aria-label={t("usage.topTools")}>
                  <div className="usage-section-title">{t("usage.topTools")}</div>
                  {tools.length === 0 ? (
                    <p className="usage-settings-hint">{t("usage.noTools")}</p>
                  ) : (
                    <div className="usage-tool-list">
                      {tools.map((tool) => (
                        <div className="usage-tool-row" key={tool.toolName} data-usage-tool={tool.toolName}>
                          <span className="usage-tool-name">{tool.toolName}</span>
                          <span className="usage-mono">
                            {t("usage.calls", { count: tool.callCount })}
                          </span>
                          <span className="usage-mono">
                            {formatUsageDuration(tool.totalDurationMs)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}
          </>
        ) : (
          <div className="usage-state" role="status">
            {t("usage.empty")}
          </div>
        )}
      </div>
    </OverlayBackdrop>
  );

  return typeof document === "undefined" ? dialog : portalToBody(dialog);
}
