/**
 * Read-only share links and session exports (stage 16).
 *
 * A share record never carries the plaintext token: the host stores only its
 * SHA-256 hash and returns the link once at creation time.
 */

export type ShareScope = "transcript" | "stateTree" | "artifact";

export type ShareRecord = {
  id: string;
  sessionId: string;
  scope: ShareScope;
  createdAt: string;
  expiresAt?: string | null;
  revokedAt?: string | null;
  viewCount: number;
  active: boolean;
};

export type ShareCreateResult = {
  share: ShareRecord;
  url: string;
};

export type ShareListResult = {
  shares: ShareRecord[];
};

export type SessionExportFormat = "markdown" | "json";

export type ExportFile = {
  format: string;
  filename: string;
  mimeType: string;
  text: string;
};
