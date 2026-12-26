/**
 * Per-operation token and cost ledger (schema v34).
 *
 * Only numeric accounting facts and provider/model identifiers are stored;
 * prompt and response text never enter this ledger.
 */

export type UsagePriceEntry = {
  providerId: string;
  modelId: string;
  inputPerMillion?: number | null;
  cachedPerMillion?: number | null;
  outputPerMillion?: number | null;
  currency?: string | null;
};

export type UsageSettings = {
  /** Retention window for usage_events rows; default 90 days. */
  retentionDays?: number;
  /** Optional per provider/model token prices (per million tokens). */
  pricing?: UsagePriceEntry[];
};

export type UsageTotals = {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  costEstimate: number | null;
  currency: string | null;
  eventCount: number;
  unavailableEventCount: number;
  unpricedEventCount: number;
  usageUnavailableProviders: string[];
  mixedCostCurrencies: boolean;
};

export type UsageDayRow = UsageTotals & {
  date: string;
};

export type UsageModelRow = UsageTotals & {
  providerId: string | null;
  modelId: string | null;
  usageUnavailable: boolean;
};

export type UsageRangeResult = {
  from: number;
  to: number;
  totals: UsageTotals;
  byDay: UsageDayRow[];
  byModel: UsageModelRow[];
};

export type UsageTurnRow = {
  turnId: string;
  providerId: string | null;
  modelId: string | null;
  status: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  costEstimate: number | null;
  currency: string | null;
  eventCount: number;
  usageAvailable: boolean;
  usageUnavailable: boolean;
};

export type UsageSessionSummary = {
  sessionId: string;
  totals: UsageTotals;
  turns: UsageTurnRow[];
};
