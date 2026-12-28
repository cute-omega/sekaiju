import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  globalPiImportManifestPath,
  importGlobalPiConfig,
  type PiImportManifest,
  type PiImportOptions,
  type PiImportResult,
} from "@pi-desktop/agent-runtime";
import type {
  LegacyImportApplyResult,
  LegacyImportDecision,
  LegacyImportMigrationSummary,
  LegacyImportPiSummary,
  LegacyImportScope,
  LegacyImportStatus,
} from "@pi-desktop/shared";
import {
  legacyDataDirFor,
  migrateLegacyDataDir,
  type LegacyDataMigrationResult,
} from "./data-dir-migration";

export const LEGACY_IMPORT_DECISION_FILE = "import-decision.json";

const EMPTY_SCOPE: LegacyImportScope = { legacyDataDir: false, piConfig: false };
const IGNORED_TOP_LEVEL = new Set([
  "logs",
  "cache",
  "scratch",
  "crash-dumps",
  "crash-dumps.json",
  "window-state.json",
  "close-behavior.json",
  "plugins",
  "state-snapshots",
  "pi.sqlite",
  "pi.sqlite-wal",
  "pi.sqlite-shm",
  LEGACY_IMPORT_DECISION_FILE,
]);

function normalizeScope(value: unknown): LegacyImportScope {
  if (!value || typeof value !== "object") return { ...EMPTY_SCOPE };
  const scope = value as { legacyDataDir?: unknown; piConfig?: unknown };
  return {
    legacyDataDir: scope.legacyDataDir === true,
    piConfig: scope.piConfig === true,
  };
}

function normalizeDecision(value: unknown): LegacyImportDecision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as { decidedAt?: unknown; choice?: unknown; scope?: unknown };
  if (typeof raw.decidedAt !== "string") return null;
  if (raw.choice !== "imported" && raw.choice !== "skipped") return null;
  return {
    decidedAt: raw.decidedAt,
    choice: raw.choice,
    scope: normalizeScope(raw.scope),
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export function legacyImportDecisionPath(dataDir: string): string {
  return join(resolve(dataDir), LEGACY_IMPORT_DECISION_FILE);
}

export async function readLegacyImportDecision(
  dataDir: string,
): Promise<LegacyImportDecision | null> {
  try {
    return normalizeDecision(
      JSON.parse(await readFile(legacyImportDecisionPath(dataDir), "utf8")),
    );
  } catch {
    return null;
  }
}

export async function writeLegacyImportDecision(
  dataDir: string,
  decision: LegacyImportDecision,
): Promise<void> {
  const path = legacyImportDecisionPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(decision, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function resetLegacyImportDecision(dataDir: string): Promise<void> {
  await rm(legacyImportDecisionPath(dataDir), { force: true });
}

export async function piConfigExists(homeDir = homedir()): Promise<boolean> {
  const root = resolve(homeDir, ".pi");
  return (await isDirectory(join(root, "agent")))
    || (await isFile(join(root, "models.json")));
}

async function nonEmptyDirectory(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0;
  } catch {
    return false;
  }
}

async function secretsHaveUserData(dataDir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(join(dataDir, "secrets"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    // An unreadable or unexpected secrets entry is not proven fresh.
    return true;
  }
  return entries.some((name) => name !== ".machine-key");
}

async function pluginsHaveUserData(dataDir: string): Promise<boolean> {
  const root = join(dataDir, "plugins");
  for (const name of ["installed", "data", "imported", "logs"]) {
    if (await nonEmptyDirectory(join(root, name))) return true;
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, "registry.json"), "utf8"));
    const plugins = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { plugins?: unknown }).plugins
      : null;
    return Array.isArray(plugins) && plugins.length > 0;
  } catch {
    return false;
  }
}

async function sqliteHasUserData(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (info.size === 0) return false;
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const table of ["sessions", "providers", "projects", "scheduled_tasks", "kv"]) {
        try {
          const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n?: number } | undefined;
          if (Number(row?.n ?? 0) > 0) return true;
        } catch {
          // Older or partial schemas: ignore a missing table and check the rest.
        }
      }
      return false;
    } finally {
      db.close();
    }
  } catch {
    // An unreadable database is not proven empty; never replace it silently.
    return true;
  }
}

/**
 * True when the new profile contains anything a user could lose. Fresh
 * host-core scaffolding and the import decision file do not count, so a user
 * who skipped the wizard can still migrate the legacy profile later.
 */
export async function profileHasUserData(dataDir: string): Promise<boolean> {
  const root = resolve(dataDir);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  for (const name of entries) {
    // SQLite database files and their WAL/SHM/archive siblings are inspected
    // below through the main database instead of as standalone user data.
    if (name === "pi.sqlite" || name.startsWith("pi.sqlite-") || name.startsWith("pi.sqlite.")) {
      continue;
    }
    if (name === "secrets") {
      if (await secretsHaveUserData(root)) return true;
      continue;
    }
    if (IGNORED_TOP_LEVEL.has(name)) continue;
    if (name === "sessions" || name === "imported") {
      if (await nonEmptyDirectory(join(root, name))) return true;
      continue;
    }
    return true;
  }
  if (await pluginsHaveUserData(root)) return true;
  if (await pathExists(join(root, "pi.sqlite")) && await sqliteHasUserData(join(root, "pi.sqlite"))) {
    return true;
  }
  return false;
}

async function readPiManifest(dataDir: string): Promise<PiImportManifest | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(globalPiImportManifestPath(dataDir), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PiImportManifest)
      : null;
  } catch {
    return null;
  }
}

export type LegacyImportStatusOptions = {
  dataDir: string;
  overridden: boolean;
  homeDir?: string;
};

export async function legacyImportStatus(
  options: LegacyImportStatusOptions,
): Promise<LegacyImportStatus> {
  const dataDir = resolve(options.dataDir);
  const homeDir = options.homeDir ?? homedir();
  const decisionPath = legacyImportDecisionPath(dataDir);
  const decided = await pathExists(decisionPath);
  const decision = decided ? await readLegacyImportDecision(dataDir) : null;
  const legacyDataDir = legacyDataDirFor(dataDir);
  const legacyDataExists = legacyDataDir ? await pathExists(legacyDataDir) : false;
  const piExists = await piConfigExists(homeDir);
  const manifest = await readPiManifest(dataDir);
  const hasUserData = await profileHasUserData(dataDir);
  const overridden = options.overridden === true;
  return {
    dataDir,
    legacyDataDir,
    legacyDataExists,
    piConfigExists: piExists,
    decided,
    scope: decision?.scope ?? { ...EMPTY_SCOPE },
    overridden,
    canMigrateLegacy: !overridden && legacyDataExists && !hasUserData,
    piImportedAt: manifest?.importedAt ?? null,
    piImportedFiles: manifest?.files?.length ?? 0,
    shouldPrompt: !overridden && !decided && (legacyDataExists || piExists),
  };
}

export type LegacyImportMigrationOptions = {
  dataDir: string;
  relocate?: (oldRoot: string, newRoot: string) => Promise<void>;
  sameDevice?: (source: string, destination: string) => Promise<boolean>;
  now?: () => Date;
  log?: (message: string) => void;
};

function summarizeMigration(result: LegacyDataMigrationResult): LegacyImportMigrationSummary {
  return {
    status: result.status,
    ...(result.method ? { method: result.method } : {}),
    source: result.source,
    destination: result.destination,
    dataDir: result.dataDir,
    ...(result.error ? { error: result.error } : {}),
  };
}

export async function migrateLegacyDataDirForUser(
  options: LegacyImportMigrationOptions,
): Promise<LegacyImportMigrationSummary> {
  const dataDir = resolve(options.dataDir);
  const legacy = legacyDataDirFor(dataDir);
  if (!legacy) {
    return {
      status: "failed",
      source: "",
      destination: dataDir,
      dataDir,
      error: "This data directory has no legacy source path.",
    };
  }
  const result = await migrateLegacyDataDir({
    source: legacy,
    destination: dataDir,
    relocate: options.relocate,
    sameDevice: options.sameDevice,
    replaceFreshDestination: async () => !(await profileHasUserData(dataDir)),
    now: options.now,
    log: options.log,
  });
  return summarizeMigration(result);
}

const RESTART_STATUSES = new Set([
  "migrated",
  "copied",
  "destination-exists",
  "already-migrated",
]);

function summarizePiImport(result: PiImportResult): LegacyImportPiSummary {
  return {
    status: result.status,
    files: result.manifest?.files.length ?? 0,
    importedAt: result.manifest?.importedAt ?? null,
    ...(result.error ? { error: result.error } : {}),
  };
}

export async function importLegacyPiConfig(options: {
  dataDir: string;
  homeDir?: string;
  now?: () => Date;
}): Promise<LegacyImportPiSummary> {
  const result = await importGlobalPiConfig({
    dataDir: options.dataDir,
    homeDir: options.homeDir,
    force: true,
    now: options.now,
  } satisfies PiImportOptions);
  return summarizePiImport(result);
}

export type ApplyLegacyImportOptions = {
  dataDir: string;
  scope: LegacyImportScope;
  homeDir?: string;
  relocate?: (oldRoot: string, newRoot: string) => Promise<void>;
  sameDevice?: (source: string, destination: string) => Promise<boolean>;
  now?: () => Date;
  log?: (message: string) => void;
};

export async function applyLegacyImport(
  options: ApplyLegacyImportOptions,
): Promise<LegacyImportApplyResult> {
  const dataDir = resolve(options.dataDir);
  const scope = normalizeScope(options.scope);
  const now = options.now ?? (() => new Date());
  const outcome: LegacyImportApplyResult = {
    decision: null,
    piImport: null,
    migration: null,
    restarting: false,
  };
  if (!scope.legacyDataDir && !scope.piConfig) return outcome;

  // Migrate first: the legacy profile may already contain imported pi data,
  // and the fresh new profile must still be replaceable when pi is also chosen.
  if (scope.legacyDataDir) {
    outcome.migration = await migrateLegacyDataDirForUser({
      dataDir,
      relocate: options.relocate,
      sameDevice: options.sameDevice,
      now,
      log: options.log,
    });
    if (outcome.migration.status === "failed") return outcome;
  }

  const migrationRestart = scope.legacyDataDir
    && outcome.migration !== null
    && RESTART_STATUSES.has(outcome.migration.status);
  if (scope.piConfig) {
    outcome.piImport = await importLegacyPiConfig({
      dataDir,
      homeDir: options.homeDir,
      now,
    });
    if (outcome.piImport.status === "failed") {
      outcome.restarting = migrationRestart;
      return outcome;
    }
  }

  const decision: LegacyImportDecision = {
    decidedAt: now().toISOString(),
    choice: "imported",
    scope,
  };
  await writeLegacyImportDecision(dataDir, decision);
  outcome.decision = decision;
  outcome.restarting = migrationRestart;
  return outcome;
}

export async function skipLegacyImport(options: {
  dataDir: string;
  now?: () => Date;
}): Promise<LegacyImportDecision> {
  const now = options.now ?? (() => new Date());
  const decision: LegacyImportDecision = {
    decidedAt: now().toISOString(),
    choice: "skipped",
    scope: { ...EMPTY_SCOPE },
  };
  await writeLegacyImportDecision(options.dataDir, decision);
  return decision;
}

export async function migrateLegacyImportForSettings(
  options: LegacyImportMigrationOptions,
): Promise<LegacyImportApplyResult> {
  const dataDir = resolve(options.dataDir);
  const now = options.now ?? (() => new Date());
  const outcome: LegacyImportApplyResult = {
    decision: null,
    piImport: null,
    migration: null,
    restarting: false,
  };
  outcome.migration = await migrateLegacyDataDirForUser({
    dataDir,
    relocate: options.relocate,
    sameDevice: options.sameDevice,
    now,
    log: options.log,
  });
  if (outcome.migration.status === "failed") return outcome;
  const previous = await readLegacyImportDecision(dataDir);
  const decision: LegacyImportDecision = {
    decidedAt: now().toISOString(),
    choice: "imported",
    scope: {
      legacyDataDir: true,
      piConfig: previous?.scope.piConfig === true,
    },
  };
  await writeLegacyImportDecision(dataDir, decision);
  outcome.decision = decision;
  outcome.restarting = RESTART_STATUSES.has(outcome.migration.status);
  return outcome;
}
