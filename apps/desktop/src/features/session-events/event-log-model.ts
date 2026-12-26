import type {
  SessionEventChainStatus,
  SessionEventView,
} from "@pi-desktop/shared";

/** Filter the viewer rows by one event kind; empty/`all` returns everything. */
export function filterSessionEvents(
  events: readonly SessionEventView[],
  kind: string,
): SessionEventView[] {
  if (!kind || kind === "all") return [...events];
  return events.filter((event) => event.kind === kind);
}

/** Stable sorted kind list for the viewer's filter select. */
export function sessionEventKinds(events: readonly SessionEventView[]): string[] {
  return [...new Set(events.map((event) => event.kind))].sort((a, b) =>
    a.localeCompare(b),
  );
}

export type EventLogChainTone = "ok" | "trimmed" | "broken";

export function eventLogChainTone(chain: SessionEventChainStatus): EventLogChainTone {
  if (!chain.ok) return "broken";
  if (chain.truncated) return "trimmed";
  return "ok";
}

/** i18n key for the viewer's explicit unavailable-replay reason. */
export function eventLogReasonKey(reason?: string): string {
  switch (reason) {
    case "DISABLED":
      return "sessionEvents.reasonDisabled";
    case "EMPTY":
      return "sessionEvents.reasonEmpty";
    case "TRIMMED":
      return "sessionEvents.reasonTrimmed";
    case "CHAIN_BROKEN":
      return "sessionEvents.reasonCorrupt";
    case "INCOMPLETE":
      return "sessionEvents.reasonIncomplete";
    default:
      return "sessionEvents.reasonUnknown";
  }
}
