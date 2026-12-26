import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AppSettings,
  UsagePriceEntry,
  UsageRangeResult,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { Badge, Button, Input } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import {
  formatUsageCost,
  formatUsageTokens,
  usageModelLabel,
  usageRangeLastSevenDays,
} from "../../features/session-usage/usage-panel-model";

const DEFAULT_RETENTION_DAYS = 90;

type PriceDraft = {
  key: string;
  providerId: string;
  modelId: string;
  inputPerMillion: string;
  cachedPerMillion: string;
  outputPerMillion: string;
  currency: string;
};

function normalizeRetention(settings: AppSettings): number {
  const days = settings.usage?.retentionDays;
  return typeof days === "number" &&
    Number.isInteger(days) &&
    days >= 1 &&
    days <= 3650
    ? days
    : DEFAULT_RETENTION_DAYS;
}

function draftFromEntry(entry: UsagePriceEntry, key: string): PriceDraft {
  const numberText = (value: number | null | undefined) =>
    typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  return {
    key,
    providerId: entry.providerId ?? "",
    modelId: entry.modelId ?? "",
    inputPerMillion: numberText(entry.inputPerMillion),
    cachedPerMillion: numberText(entry.cachedPerMillion),
    outputPerMillion: numberText(entry.outputPerMillion),
    currency: entry.currency ?? "",
  };
}

function parsePriceText(
  text: string,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return { ok: false };
  return { ok: true, value };
}

function UsageMetricBlock({
  title,
  totals,
  testId,
}: {
  title: string;
  totals: UsageRangeResult["totals"] | null;
  testId: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="usage-settings-block" data-usage-metrics={testId}>
      <div className="usage-settings-block-title">{title}</div>
      <div className="usage-settings-block-values">
        <div className="usage-settings-metric">
          <span>{t("usage.total")}</span>
          <strong data-usage-total>{formatUsageTokens(totals?.totalTokens)}</strong>
        </div>
        <div className="usage-settings-metric">
          <span>{t("usage.input")}</span>
          <strong data-usage-input>{formatUsageTokens(totals?.promptTokens)}</strong>
        </div>
        <div className="usage-settings-metric">
          <span>{t("usage.cached")}</span>
          <strong data-usage-cached>{formatUsageTokens(totals?.cachedTokens)}</strong>
        </div>
        <div className="usage-settings-metric">
          <span>{t("usage.output")}</span>
          <strong data-usage-output>{formatUsageTokens(totals?.completionTokens)}</strong>
        </div>
        <div className="usage-settings-metric">
          <span>{t("usage.estimatedCost")}</span>
          <strong data-usage-cost>
            {formatUsageCost(totals?.costEstimate, totals?.currency)}
          </strong>
        </div>
        <div className="usage-settings-metric">
          <span>{t("usage.eventsLabel")}</span>
          <strong>{totals?.eventCount ?? 0}</strong>
        </div>
      </div>
    </div>
  );
}

/** Settings → General: global usage summary and usage pricing/retention. */
export function UsageSettingsSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const savedRetention = normalizeRetention(settings);
  const [retentionDraft, setRetentionDraft] = useState(String(savedRetention));
  const [prices, setPrices] = useState<PriceDraft[]>(() =>
    (settings.usage?.pricing ?? []).map((entry, index) =>
      draftFromEntry(entry, `initial-${index}`),
    ),
  );
  const keyRef = useRef(1);
  const [retentionError, setRetentionError] = useState(false);
  const [priceError, setPriceError] = useState<string | null>(null);
  const [savingPrices, setSavingPrices] = useState(false);
  const [today, setToday] = useState<UsageRangeResult | null>(null);
  const [week, setWeek] = useState<UsageRangeResult | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState(false);
  const requestId = useRef(0);

  useEffect(() => {
    setRetentionDraft(String(savedRetention));
  }, [savedRetention]);

  useEffect(() => {
    setPrices(
      (settings.usage?.pricing ?? []).map((entry, index) => {
        keyRef.current += 1;
        return draftFromEntry(entry, `settings-${keyRef.current}-${index}`);
      }),
    );
  }, [settings.usage?.pricing]);

  const loadStats = useCallback(async () => {
    const current = ++requestId.current;
    setStatsLoading(true);
    setStatsError(false);
    try {
      const range = usageRangeLastSevenDays();
      const [todayResult, weekResult] = await Promise.all([
        api.getUsageToday(),
        api.getUsageRange(range),
      ]);
      if (requestId.current !== current) return;
      setToday(todayResult);
      setWeek(weekResult);
    } catch {
      if (requestId.current !== current) return;
      setStatsError(true);
    } finally {
      if (requestId.current === current) setStatsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
    return () => {
      requestId.current += 1;
    };
  }, [loadStats]);

  const saveRetention = async () => {
    const parsed = Number(retentionDraft);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
      setRetentionError(true);
      return;
    }
    if (parsed === savedRetention) {
      setRetentionError(false);
      return;
    }
    setRetentionError(false);
    try {
      await saveSettings({
        usage: {
          retentionDays: parsed,
          pricing: settings.usage?.pricing ?? [],
        },
      });
    } catch {
      setRetentionError(true);
    }
  };

  const updatePrice = (key: string, field: keyof Omit<PriceDraft, "key">, value: string) => {
    setPrices((current) =>
      current.map((row) => (row.key === key ? { ...row, [field]: value } : row)),
    );
  };

  const addPrice = () => {
    keyRef.current += 1;
    setPrices((current) => [
      ...current,
      {
        key: `new-${keyRef.current}`,
        providerId: "",
        modelId: "",
        inputPerMillion: "",
        cachedPerMillion: "",
        outputPerMillion: "",
        currency: "",
      },
    ]);
    setPriceError(null);
  };

  const removePrice = (key: string) => {
    setPrices((current) => current.filter((row) => row.key !== key));
    setPriceError(null);
  };

  const savePrices = async () => {
    if (savingPrices) return;
    const parsed: UsagePriceEntry[] = [];
    for (const row of prices) {
      const providerId = row.providerId.trim();
      const modelId = row.modelId.trim();
      if (!providerId || !modelId) {
        setPriceError(t("usage.priceFieldRequired"));
        return;
      }
      const input = parsePriceText(row.inputPerMillion);
      const cached = parsePriceText(row.cachedPerMillion);
      const output = parsePriceText(row.outputPerMillion);
      if (!input.ok || !cached.ok || !output.ok) {
        setPriceError(t("usage.priceInvalid"));
        return;
      }
      parsed.push({
        providerId,
        modelId,
        inputPerMillion: input.value,
        cachedPerMillion: cached.value,
        outputPerMillion: output.value,
        currency: row.currency.trim() ? row.currency.trim().toUpperCase() : null,
      });
    }
    setSavingPrices(true);
    setPriceError(null);
    try {
      await saveSettings({
        usage: {
          retentionDays: savedRetention,
          pricing: parsed,
        },
      });
    } catch {
      setPriceError(t("usage.priceSaveError"));
    } finally {
      setSavingPrices(false);
    }
  };

  const modelRows = useMemo(
    () =>
      [...(week?.byModel ?? [])].sort((left, right) => {
        const totalDiff =
          (right.totalTokens ?? -1) - (left.totalTokens ?? -1);
        if (totalDiff !== 0) return totalDiff;
        return usageModelLabel(left.providerId, left.modelId).localeCompare(
          usageModelLabel(right.providerId, right.modelId),
        );
      }),
    [week?.byModel],
  );

  return (
    <SettingsCard
      title={t("usage.settingsTitle")}
      description={t("usage.settingsDescription")}
    >
      <div className="usage-settings-section">
        {statsError ? (
          <div className="usage-settings-block" role="alert">
            <p style={{ margin: 0 }}>{t("usage.loadError")}</p>
            <Button
              variant="secondary"
              size="sm"
              style={{ marginTop: 8 }}
              onClick={() => void loadStats()}
            >
              {t("usage.retry")}
            </Button>
          </div>
        ) : (
          <div className="usage-settings-grid">
            <UsageMetricBlock
              title={t("usage.today")}
              totals={today?.totals ?? null}
              testId="today"
            />
            <UsageMetricBlock
              title={t("usage.last7Days")}
              totals={week?.totals ?? null}
              testId="week"
            />
          </div>
        )}

        <SettingsRow
          title={t("usage.retentionDays")}
          description={t("usage.retentionDaysDesc")}
        >
          <Input
            className="session-events-retention-input"
            type="number"
            min={1}
            max={3650}
            step={1}
            value={retentionDraft}
            aria-label={t("usage.retentionDays")}
            onChange={(event) => setRetentionDraft(event.target.value)}
            onBlur={() => void saveRetention()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void saveRetention();
              }
            }}
          />
        </SettingsRow>
        {retentionError ? (
          <p className="usage-settings-hint" role="alert">
            {t("usage.retentionDaysInvalid")}
          </p>
        ) : null}

        <div className="usage-settings-block">
          <div className="usage-settings-block-title">{t("usage.byModel")}</div>
          {statsLoading && !week ? (
            <p className="usage-settings-hint" role="status">
              {t("usage.loading")}
            </p>
          ) : modelRows.length === 0 ? (
            <p className="usage-settings-hint" data-usage-empty>
              {t("usage.noUsage")}
            </p>
          ) : (
            <div className="usage-settings-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th scope="col">{t("usage.model")}</th>
                    <th scope="col" className="num">
                      {t("usage.input")}
                    </th>
                    <th scope="col" className="num">
                      {t("usage.cached")}
                    </th>
                    <th scope="col" className="num">
                      {t("usage.output")}
                    </th>
                    <th scope="col" className="num">
                      {t("usage.total")}
                    </th>
                    <th scope="col" className="num">
                      {t("usage.estimatedCost")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {modelRows.map((row) => (
                    <tr
                      key={`${row.providerId ?? ""}:${row.modelId ?? ""}`}
                      data-usage-model={usageModelLabel(row.providerId, row.modelId)}
                      data-usage-unavailable={row.usageUnavailable ? "true" : undefined}
                    >
                      <td className="wrap">
                        {usageModelLabel(row.providerId, row.modelId)}
                        {row.usageUnavailable ? (
                          <Badge tone="warning" style={{ marginLeft: 6 }}>
                            {t("usage.usageUnavailableShort")}
                          </Badge>
                        ) : null}
                      </td>
                      <td className="num">{formatUsageTokens(row.promptTokens)}</td>
                      <td className="num">{formatUsageTokens(row.cachedTokens)}</td>
                      <td className="num">{formatUsageTokens(row.completionTokens)}</td>
                      <td className="num">{formatUsageTokens(row.totalTokens)}</td>
                      <td className="num">
                        {formatUsageCost(row.costEstimate, row.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="usage-settings-block" data-usage-pricing>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
            }}
          >
            <div className="usage-settings-block-title" style={{ flex: 1 }}>
              {t("usage.priceTable")}
            </div>
            <Button type="button" size="sm" variant="secondary" onClick={addPrice}>
              {t("usage.addPrice")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={savingPrices}
              onClick={() => void savePrices()}
            >
              {savingPrices ? t("usage.saving") : t("usage.savePrices")}
            </Button>
          </div>
          <p className="usage-settings-hint">{t("usage.priceTableHint")}</p>
          {prices.length === 0 ? (
            <p className="usage-settings-hint" data-usage-prices-empty>
              {t("usage.pricesEmpty")}
            </p>
          ) : (
            <div className="usage-settings-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th scope="col">{t("usage.provider")}</th>
                    <th scope="col">{t("usage.model")}</th>
                    <th scope="col">{t("usage.priceInput")}</th>
                    <th scope="col">{t("usage.priceCached")}</th>
                    <th scope="col">{t("usage.priceOutput")}</th>
                    <th scope="col">{t("usage.currency")}</th>
                    <th scope="col" aria-label={t("usage.removePrice")} />
                  </tr>
                </thead>
                <tbody>
                  {prices.map((row, index) => (
                    <tr key={row.key} data-usage-price-row={index}>
                      <td>
                        <Input
                          aria-label={`${t("usage.provider")} ${index + 1}`}
                          value={row.providerId}
                          maxLength={128}
                          onChange={(event) =>
                            updatePrice(row.key, "providerId", event.target.value)
                          }
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${t("usage.model")} ${index + 1}`}
                          value={row.modelId}
                          maxLength={256}
                          onChange={(event) =>
                            updatePrice(row.key, "modelId", event.target.value)
                          }
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${t("usage.priceInput")} ${index + 1}`}
                          type="number"
                          min={0}
                          step="any"
                          value={row.inputPerMillion}
                          onChange={(event) =>
                            updatePrice(row.key, "inputPerMillion", event.target.value)
                          }
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${t("usage.priceCached")} ${index + 1}`}
                          type="number"
                          min={0}
                          step="any"
                          value={row.cachedPerMillion}
                          onChange={(event) =>
                            updatePrice(row.key, "cachedPerMillion", event.target.value)
                          }
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${t("usage.priceOutput")} ${index + 1}`}
                          type="number"
                          min={0}
                          step="any"
                          value={row.outputPerMillion}
                          onChange={(event) =>
                            updatePrice(row.key, "outputPerMillion", event.target.value)
                          }
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${t("usage.currency")} ${index + 1}`}
                          value={row.currency}
                          maxLength={12}
                          onChange={(event) =>
                            updatePrice(row.key, "currency", event.target.value)
                          }
                        />
                      </td>
                      <td>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => removePrice(row.key)}
                        >
                          {t("usage.removePrice")}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {priceError ? (
            <p className="usage-settings-hint" role="alert">
              {priceError}
            </p>
          ) : null}
        </div>
      </div>
    </SettingsCard>
  );
}
