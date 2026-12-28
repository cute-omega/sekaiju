import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BrowserWindow } from "electron";
import { IPC, type LegacyImportScope } from "@pi-desktop/shared";
import {
  applyLegacyImport,
  importLegacyPiConfig,
  legacyImportStatus,
  migrateLegacyImportForSettings,
  resetLegacyImportDecision,
  skipLegacyImport,
  type LegacyImportMigrationOptions,
} from "../legacy-import";
import type { IpcRegistrar } from "./types";

export type LegacyImportIpcDependencies = {
  registrar: IpcRegistrar;
  getMainWindow?: () => BrowserWindow | null;
  dataDir: string;
  overridden: boolean;
  restart: () => void;
  homeDir?: string;
  now?: () => Date;
  relocate?: (oldRoot: string, newRoot: string) => Promise<void>;
  sameDevice?: (source: string, destination: string) => Promise<boolean>;
  /** Test seam; production delays the relaunch so the last IPC reply flushes. */
  scheduleRestart?: (task: () => void) => void;
};

function parseScope(input: unknown): LegacyImportScope {
  const raw = input && typeof input === "object" && "scope" in input
    ? (input as { scope?: unknown }).scope
    : input;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid legacy import scope.");
  }
  const value = raw as { legacyDataDir?: unknown; piConfig?: unknown };
  if (typeof value.legacyDataDir !== "boolean" || typeof value.piConfig !== "boolean") {
    throw new Error("Invalid legacy import scope.");
  }
  if (!value.legacyDataDir && !value.piConfig) {
    throw new Error("Select at least one item to import.");
  }
  return { legacyDataDir: value.legacyDataDir, piConfig: value.piConfig };
}

export function registerLegacyImportIpc(dependencies: LegacyImportIpcDependencies): void {
  const { registrar, dataDir, overridden, restart } = dependencies;
  const homeDir = dependencies.homeDir;
  const now = dependencies.now;
  const scheduleRestart = dependencies.scheduleRestart ?? ((task: () => void) => {
    setTimeout(task, 800);
  });
  const relocate = dependencies.relocate ?? (async (oldRoot: string, newRoot: string) => {
    const { resolveHostBinary } = await import("../host-process");
    await promisify(execFile)(
      resolveHostBinary(),
      ["--rewrite-data-root", oldRoot, newRoot],
      { timeout: 30 * 60_000, maxBuffer: 1024 * 1024 },
    );
  });
  const migrationOptions = (): LegacyImportMigrationOptions => ({
    dataDir,
    relocate,
    sameDevice: dependencies.sameDevice,
    now,
  });
  const assertSender = (event: Parameters<IpcRegistrar["assertMainWindowSender"]>[0]) => {
    registrar.assertMainWindowSender(event);
  };
  const requireManaged = () => {
    if (overridden) throw new Error("Legacy import is disabled while PI_DESKTOP_DATA_DIR is set.");
  };

  registrar.handleWithEvent(IPC.invoke.legacyImportStatus, async (event) => {
    assertSender(event);
    return legacyImportStatus({ dataDir, overridden, homeDir });
  });

  registrar.handleWithEvent(IPC.invoke.legacyImportApply, async (event, input: unknown) => {
    assertSender(event);
    requireManaged();
    const result = await applyLegacyImport({
      dataDir,
      scope: parseScope(input),
      homeDir,
      relocate,
      sameDevice: dependencies.sameDevice,
      now,
    });
    if (result.restarting) scheduleRestart(restart);
    return result;
  });

  registrar.handleWithEvent(IPC.invoke.legacyImportSkip, async (event) => {
    assertSender(event);
    requireManaged();
    return { decision: await skipLegacyImport({ dataDir, now }) };
  });

  registrar.handleWithEvent(IPC.invoke.legacyImportImportPi, async (event) => {
    assertSender(event);
    requireManaged();
    return importLegacyPiConfig({ dataDir, homeDir, now });
  });

  registrar.handleWithEvent(IPC.invoke.legacyImportMigrate, async (event) => {
    assertSender(event);
    requireManaged();
    const result = await migrateLegacyImportForSettings(migrationOptions());
    if (result.restarting) scheduleRestart(restart);
    return result;
  });

  registrar.handleWithEvent(IPC.invoke.legacyImportReset, async (event) => {
    assertSender(event);
    requireManaged();
    await resetLegacyImportDecision(dataDir);
    return legacyImportStatus({
      dataDir,
      overridden,
      homeDir,
    });
  });
}
