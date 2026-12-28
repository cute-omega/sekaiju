import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_SEKAIJU_DATA_DIR_NAME = ".sekaiju";
export const PI_IMPORT_MANIFEST_VERSION = 1;
export const PI_IMPORT_DIR = "imported/pi";

export type PiImportedFile = {
  path: string;
  bytes: number;
};

export type PiImportManifest = {
  version: 1;
  kind: "global" | "workspace";
  source: string;
  importedAt: string;
  files: PiImportedFile[];
  workspaceRoot?: string;
  error?: string;
};

export type PiImportResult = {
  status: "imported" | "already-imported" | "failed";
  root: string;
  manifestPath: string;
  manifest: PiImportManifest | null;
  error?: string;
};

export type PiImportOptions = {
  dataDir?: string;
  homeDir?: string;
  now?: () => Date;
  /** Replace an existing imported copy instead of reporting already-imported. */
  force?: boolean;
};

const pendingImports = new Map<string, Promise<PiImportResult>>();

export function resolveSekaijuDataDir(dataDir?: string): string {
  const explicit = dataDir?.trim() || process.env.PI_DESKTOP_DATA_DIR?.trim();
  return resolve(explicit || join(homedir(), DEFAULT_SEKAIJU_DATA_DIR_NAME));
}

/** Root that owns every copied pi CLI configuration tree. */
export function importedPiRoot(dataDir?: string): string {
  return join(resolveSekaijuDataDir(dataDir), "imported", "pi");
}

/** Copy of `~/.pi/agent` (models, auth, prompts, extensions, sessions, ...). */
export function importedPiAgentDir(dataDir?: string): string {
  return join(importedPiRoot(dataDir), "agent");
}

/** Copy of the legacy `~/.pi/models.json` file, when present at import time. */
export function importedPiLegacyModelsPath(dataDir?: string): string {
  return join(importedPiRoot(dataDir), "models.json");
}

export function workspacePiImportId(workspaceRoot: string): string {
  const normalized = resolve(workspaceRoot).replace(/\\/g, "/");
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

export function importedWorkspacePiRoot(workspaceRoot: string, dataDir?: string): string {
  return join(
    importedPiRoot(dataDir),
    "workspaces",
    workspacePiImportId(workspaceRoot),
  );
}

/** Copy of `<workspace>/.pi` for one workspace. */
export function importedWorkspacePiDir(workspaceRoot: string, dataDir?: string): string {
  return join(importedWorkspacePiRoot(workspaceRoot, dataDir), "pi");
}

export function globalPiImportManifestPath(dataDir?: string): string {
  return join(importedPiRoot(dataDir), "manifest.json");
}

export function workspacePiImportManifestPath(
  workspaceRoot: string,
  dataDir?: string,
): string {
  return join(importedWorkspacePiRoot(workspaceRoot, dataDir), "manifest.json");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile();
  } catch {
    return false;
  }
}

async function copyTree(
  source: string,
  destination: string,
  relativePrefix: string,
  files: PiImportedFile[],
  skipTopLevel: ReadonlySet<string> = new Set(),
  topLevel = true,
): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (topLevel && skipTopLevel.has(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    const relativePath = `${relativePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      await copyTree(from, to, relativePath, files, skipTopLevel, false);
    } else if (entry.isFile()) {
      await fs.copyFile(from, to);
      const info = await fs.stat(to);
      files.push({ path: relativePath, bytes: info.size });
    }
    // Symbolic links and special files are not copied: imported configuration
    // must stay inside the data directory and cannot point back to `~/.pi`.
  }
}

async function readManifest(path: string): Promise<PiImportManifest | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PiImportManifest)
      : null;
  } catch {
    return null;
  }
}

async function writeManifest(path: string, manifest: PiImportManifest): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(temporary, path);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function importedResult(
  status: PiImportResult["status"],
  root: string,
  manifestPath: string,
  manifest: PiImportManifest | null,
  error?: string,
): PiImportResult {
  return {
    status,
    root,
    manifestPath,
    manifest,
    ...(error ? { error } : {}),
  };
}

async function runOnce(
  manifestPath: string,
  task: () => Promise<PiImportResult>,
): Promise<PiImportResult> {
  const existing = pendingImports.get(manifestPath);
  if (existing) return existing;
  const run = task().finally(() => {
    pendingImports.delete(manifestPath);
  });
  pendingImports.set(manifestPath, run);
  return run;
}

/**
 * One-time copy of `~/.pi/agent` (and the legacy `~/.pi/models.json`) into the
 * Sekaiju data directory. The manifest is written even when the source is
 * absent or copying fails, so later launches never touch `~/.pi` again.
 */
export async function importGlobalPiConfig(
  options: PiImportOptions = {},
): Promise<PiImportResult> {
  const root = importedPiRoot(options.dataDir);
  const manifestPath = join(root, "manifest.json");
  return runOnce(manifestPath, async () => {
    if (!options.force && await pathExists(manifestPath)) {
      return importedResult(
        "already-imported",
        root,
        manifestPath,
        await readManifest(manifestPath),
      );
    }
    const home = options.homeDir ?? homedir();
    const sourceRoot = join(home, ".pi");
    const sourceAgent = join(sourceRoot, "agent");
    const files: PiImportedFile[] = [];
    let error: string | undefined;
    try {
      await fs.mkdir(root, { recursive: true });
      if (options.force) {
        await fs.rm(join(root, "agent"), { recursive: true, force: true });
        await fs.rm(join(root, "models.json"), { force: true });
      }
      if (await isDirectory(sourceAgent)) {
        await copyTree(sourceAgent, join(root, "agent"), "agent", files);
      } else {
        await fs.mkdir(join(root, "agent"), { recursive: true });
      }
      const legacyModels = join(sourceRoot, "models.json");
      if (await isFile(legacyModels)) {
        const target = join(root, "models.json");
        await fs.copyFile(legacyModels, target);
        files.push({
          path: "models.json",
          bytes: (await fs.stat(target)).size,
        });
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      await fs.rm(join(root, "agent"), { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(join(root, "models.json"), { force: true }).catch(() => undefined);
    }
    const manifest: PiImportManifest = {
      version: PI_IMPORT_MANIFEST_VERSION,
      kind: "global",
      source: "~/.pi/agent",
      importedAt: (options.now ?? (() => new Date()))().toISOString(),
      files,
      ...(error ? { error } : {}),
    };
    try {
      await writeManifest(manifestPath, manifest);
    } catch (cause) {
      const writeError = cause instanceof Error ? cause.message : String(cause);
      return importedResult(
        "failed",
        root,
        manifestPath,
        manifest,
        error ?? writeError,
      );
    }
    return importedResult(
      error ? "failed" : "imported",
      root,
      manifestPath,
      manifest,
      error,
    );
  });
}

/**
 * One-time copy of `<workspace>/.pi` into the data directory. `plan` and
 * `goal` are host-owned artifact folders and are intentionally not copied.
 */
export async function importWorkspacePiConfig(
  workspaceRoot: string,
  options: PiImportOptions = {},
): Promise<PiImportResult> {
  const workspace = resolve(workspaceRoot);
  const root = importedWorkspacePiRoot(workspace, options.dataDir);
  const manifestPath = join(root, "manifest.json");
  return runOnce(manifestPath, async () => {
    if (!options.force && await pathExists(manifestPath)) {
      return importedResult(
        "already-imported",
        root,
        manifestPath,
        await readManifest(manifestPath),
      );
    }
    const source = join(workspace, ".pi");
    const target = join(root, "pi");
    const files: PiImportedFile[] = [];
    let error: string | undefined;
    try {
      await fs.mkdir(root, { recursive: true });
      if (options.force) {
        await fs.rm(target, { recursive: true, force: true });
      }
      if (await isDirectory(source)) {
        await copyTree(
          source,
          target,
          "pi",
          files,
          new Set(["plan", "goal"]),
        );
      } else {
        await fs.mkdir(target, { recursive: true });
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
    const manifest: PiImportManifest = {
      version: PI_IMPORT_MANIFEST_VERSION,
      kind: "workspace",
      source: source,
      importedAt: (options.now ?? (() => new Date()))().toISOString(),
      files,
      workspaceRoot: workspace,
      ...(error ? { error } : {}),
    };
    try {
      await writeManifest(manifestPath, manifest);
    } catch (cause) {
      const writeError = cause instanceof Error ? cause.message : String(cause);
      return importedResult(
        "failed",
        root,
        manifestPath,
        manifest,
        error ?? writeError,
      );
    }
    return importedResult(
      error ? "failed" : "imported",
      root,
      manifestPath,
      manifest,
      error,
    );
  });
}

export async function ensureWorkspacePiImported(
  workspaceRoot: string | null | undefined,
  options: PiImportOptions = {},
): Promise<void> {
  const workspace = workspaceRoot?.trim();
  if (!workspace) return;
  await importWorkspacePiConfig(workspace, options).catch(() => undefined);
}
