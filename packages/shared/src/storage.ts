/** Desktop-owned bootstrap storage preferences; never synchronized between devices. */
export type StorageInfo = {
  dataPath: string;
  browserPath: string;
  managed: boolean;
  cacheBytes: number;
  pendingPath: string | null;
  lastError: string | null;
  backupPaths: string[];
};

export type StorageProgress = {
  stage: "scanning" | "copying" | "verifying" | "relocating" | "cleaning" | "complete" | "failed";
  completedBytes: number;
  totalBytes: number;
  completedFiles: number;
  totalFiles: number;
};

/** Explicit first-launch import choice for the previous Desktop profile and ~/.pi config. */
export type LegacyImportScope = {
  legacyDataDir: boolean;
  piConfig: boolean;
};

export type LegacyImportDecision = {
  decidedAt: string;
  choice: "imported" | "skipped";
  scope: LegacyImportScope;
};

export type LegacyImportStatus = {
  dataDir: string;
  legacyDataDir: string | null;
  legacyDataExists: boolean;
  piConfigExists: boolean;
  decided: boolean;
  scope: LegacyImportScope;
  /** True when PI_DESKTOP_DATA_DIR owns the profile; no prompt is shown. */
  overridden: boolean;
  /** True when the legacy directory exists and the new profile has no user data yet. */
  canMigrateLegacy: boolean;
  piImportedAt: string | null;
  piImportedFiles: number;
  /** True when the first-run wizard should be shown now. */
  shouldPrompt: boolean;
};

export type LegacyImportPiSummary = {
  status: "imported" | "already-imported" | "failed";
  files: number;
  importedAt: string | null;
  error?: string;
};

export type LegacyImportMigrationSummary = {
  status: "migrated" | "copied" | "created" | "destination-exists" | "already-migrated" | "failed";
  method?: "rename" | "copy";
  source: string;
  destination: string;
  dataDir: string;
  error?: string;
};

export type LegacyImportApplyResult = {
  decision: LegacyImportDecision | null;
  piImport: LegacyImportPiSummary | null;
  migration: LegacyImportMigrationSummary | null;
  /** Main is about to relaunch the app after a legacy data directory change. */
  restarting: boolean;
};
