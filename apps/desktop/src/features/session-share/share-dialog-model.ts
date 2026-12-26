import type { ShareRecord } from "@pi-desktop/shared";

/** TTL choice -> seconds sent to `share.create` (null = never expires). */
export type ShareTtlChoice = "hour" | "day" | "never";

export const SHARE_TTL_SECONDS: Record<ShareTtlChoice, number | null> = {
  hour: 3600,
  day: 86_400,
  never: null,
};

/** What a share row shows: revoked wins over expired. */
export function shareState(share: ShareRecord): "active" | "revoked" | "expired" {
  if (share.revokedAt) return "revoked";
  if (!share.active) return "expired";
  return "active";
}
