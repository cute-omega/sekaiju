/**
 * Settings for host-owned long-term memory (schema v30). Memory entries live
 * in host-core SQLite and stay local; this section only controls whether they
 * are injected into turns and whether the Memory tool is available.
 */
export type MemorySettings = {
  /** Inject memory into turns and enable the Memory tool. Default true. */
  enabled: boolean;
};

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = { enabled: true };

export type MemoryScope = "global" | "project" | "session";
export type MemoryKind = "fact" | "preference" | "convention";

export const MEMORY_SCOPES: readonly MemoryScope[] = [
  "global",
  "project",
  "session",
];
export const MEMORY_KINDS: readonly MemoryKind[] = [
  "fact",
  "preference",
  "convention",
];

export type MemoryEntry = {
  id: string;
  scope: MemoryScope;
  projectKey: string | null;
  sessionId: string | null;
  kind: MemoryKind;
  text: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  source: string | null;
  pinned: boolean;
};

export type MemoryListInput = {
  scope?: MemoryScope;
  projectPath?: string;
  sessionId?: string;
};

export type MemorySaveInput = {
  text: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  projectPath?: string;
  sessionId?: string;
  pinned?: boolean;
};

export type MemoryUpdateInput = {
  id: string;
  text?: string;
  pinned?: boolean;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Fill omitted or unusable fields with the documented defaults. */
export function normalizeMemorySettings(value: unknown): MemorySettings {
  const record = isObjectRecord(value) ? value : {};
  return { enabled: record.enabled !== false };
}

export type ValidateMemorySettingsResult =
  | { ok: true; value: MemorySettings }
  | { ok: false; error: string };

/** Strict write validation shared by renderer and Electron main. */
export function validateMemorySettings(
  value: unknown,
): ValidateMemorySettingsResult {
  if (value === undefined || value === null) {
    return { ok: true, value: { ...DEFAULT_MEMORY_SETTINGS } };
  }
  if (!isObjectRecord(value)) {
    return { ok: false, error: "memory must be an object" };
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return { ok: false, error: "memory.enabled must be a boolean" };
  }
  return { ok: true, value: normalizeMemorySettings(value) };
}
