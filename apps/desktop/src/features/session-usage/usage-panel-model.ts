import {
  formatCompactTokenCount,
  type UiMessage,
} from "@pi-desktop/shared";

export type UsageToolDurationRow = {
  toolName: string;
  totalDurationMs: number;
  callCount: number;
};

/** Render a nullable token count; missing provider usage is an em dash. */
export function formatUsageTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return formatCompactTokenCount(Math.max(0, Math.round(value)));
}

function formatCostNumber(value: number): string {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 6,
    minimumFractionDigits: 2,
  }).format(value);
}

/** Render a nullable estimated cost; no configured price is an em dash, never 0. */
export function formatUsageCost(
  value: number | null | undefined,
  currency?: string | null,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const code = (currency ?? "").trim();
  if (code) {
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: code,
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      }).format(value);
    } catch {
      return `${code} ${formatCostNumber(value)}`;
    }
  }
  return formatCostNumber(value);
}

export function formatUsageDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return `${safe} ms`;
  const seconds = safe / 1_000;
  if (seconds < 60) {
    return `${seconds.toFixed(1).replace(/\.0$/, "")}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function usageModelLabel(
  providerId?: string | null,
  modelId?: string | null,
): string {
  const provider = (providerId ?? "").trim();
  const model = (modelId ?? "").trim();
  if (provider && model) return `${provider}/${model}`;
  return model || provider || "—";
}

/** Top tool wall-clock totals from transcript tool rows. */
export function topToolDurations(
  messages: readonly UiMessage[],
  limit = 5,
): UsageToolDurationRow[] {
  const groups = new Map<string, UsageToolDurationRow>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const duration = message.toolDurationMs;
    if (
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      continue;
    }
    const toolName = message.toolName?.trim() || "—";
    const existing = groups.get(toolName);
    if (existing) {
      existing.totalDurationMs += duration;
      existing.callCount += 1;
    } else {
      groups.set(toolName, {
        toolName,
        totalDurationMs: duration,
        callCount: 1,
      });
    }
  }
  return [...groups.values()]
    .sort(
      (left, right) =>
        right.totalDurationMs - left.totalDurationMs ||
        right.callCount - left.callCount ||
        left.toolName.localeCompare(right.toolName),
    )
    .slice(0, Math.max(1, limit));
}

export function usageRangeLastSevenDays(now = Date.now()): {
  from: number;
  to: number;
} {
  return { from: now - 7 * 24 * 60 * 60 * 1_000, to: now };
}
