import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

export const DATA_DIR_MIGRATION_MARKER = ".migrated-from-pi-desktop.json";

export type LegacyDataMigrationStatus =
  | "migrated"
  | "copied"
  | "created"
  | "destination-exists"
  | "already-migrated"
  | "failed";

export type LegacyDataMigrationResult = {
  status: LegacyDataMigrationStatus;
  /** Directory the application must use after this attempt. */
  dataDir: string;
  source: string;
  destination: string;
  method?: "rename" | "copy";
  markerPath?: string;
  error?: string;
};

export type LegacyDataMigrationOptions = {
  source: string;
  destination: string;
  /** Rewrite host-owned paths inside destination after moving/copying. */
  relocate?: (oldRoot: string, newRoot: string) => Promise<void>;
  /** Test seam; production compares the source and destination device ids. */
  sameDevice?: (source: string, destination: string) => Promise<boolean>;
  /**
   * Explicit user-confirmed replacement of a destination that holds no user
   * data yet (a fresh profile created before the import wizard decided).
   */
  replaceFreshDestination?: () => boolean | Promise<boolean>;
  now?: () => Date;
  log?: (message: string) => void;
};

/** Legacy sibling directory for the new `.sekaiju` / `.sekaiju-dev` names. */
export function legacyDataDirFor(destination: string): string | null {
  const base = destination.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  if (base === ".sekaiju") return join(dirname(destination), ".pi-desktop");
  if (base === ".sekaiju-dev") return join(dirname(destination), ".pi-desktop-dev");
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function defaultSameDevice(source: string, destination: string): Promise<boolean> {
  try {
    const sourceInfo = await stat(source);
    const parent = dirname(destination);
    await mkdir(parent, { recursive: true });
    const parentInfo = await stat(parent);
    return sourceInfo.dev === parentInfo.dev;
  } catch {
    return false;
  }
}

type CopiedEntry =
  | { kind: "directory"; from: string; to: string; mode: number }
  | { kind: "file"; from: string; to: string; mode: number; hash: string; bytes: number }
  | { kind: "link"; from: string; to: string; link: string };

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function inventory(
  from: string,
  to: string,
  entries: CopiedEntry[],
): Promise<void> {
  const info = await lstat(from);
  if (info.isSymbolicLink()) {
    entries.push({ kind: "link", from, to, link: await readlink(from) });
  } else if (info.isDirectory()) {
    entries.push({ kind: "directory", from, to, mode: info.mode });
    for (const name of (await readdir(from)).sort()) {
      await inventory(join(from, name), join(to, name), entries);
    }
  } else if (info.isFile()) {
    entries.push({
      kind: "file",
      from,
      to,
      mode: info.mode,
      hash: await hashFile(from),
      bytes: info.size,
    });
  } else {
    throw new Error("Legacy data directory contains a special file that cannot be migrated.");
  }
}

function relocatedLink(link: string, _from: string, _to: string, source: string, destination: string): string {
  if (!isAbsolute(link)) return link;
  const within = (root: string, candidate: string) =>
    candidate === root || candidate.startsWith(`${root}${sep}`);
  return within(source, link) ? join(destination, relative(source, link)) : link;
}

async function copyTree(
  source: string,
  destination: string,
  entries: CopiedEntry[],
): Promise<void> {
  await inventory(source, destination, entries);
  for (const entry of entries) {
    if (entry.kind === "directory") {
      await mkdir(entry.to, { recursive: true, mode: 0o700 });
    } else if (entry.kind === "link") {
      const kind = process.platform === "win32" && (await stat(entry.from)).isDirectory()
        ? "junction"
        : undefined;
      await symlink(
        relocatedLink(entry.link, entry.from, entry.to, source, destination),
        entry.to,
        kind,
      );
    } else {
      const hash = createHash("sha256");
      await pipeline(
        createReadStream(entry.from),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            hash.update(chunk);
            callback(null, chunk);
          },
        }),
        createWriteStream(entry.to, { flags: "wx", mode: 0o600 }),
      );
      if (hash.digest("hex") !== entry.hash) {
        throw new Error("A legacy data file changed while it was being copied.");
      }
      await chmod(entry.to, entry.mode & 0o777);
    }
  }
}

async function verifyCopy(source: string, destination: string, entries: CopiedEntry[]): Promise<void> {
  for (const entry of entries) {
    if (entry.kind === "file") {
      if ((await hashFile(entry.to)) !== entry.hash || (await hashFile(entry.from)) !== entry.hash) {
        throw new Error("Legacy data verification failed; the original directory is still active.");
      }
    } else if (entry.kind === "link") {
      if ((await readlink(entry.to)) !== relocatedLink(entry.link, entry.from, entry.to, source, destination)) {
        throw new Error("Legacy data symlink verification failed.");
      }
    }
  }
}

async function writeMarker(
  destination: string,
  source: string,
  method: "rename" | "copy" | "create",
  now: () => Date,
): Promise<string> {
  const markerPath = join(destination, DATA_DIR_MIGRATION_MARKER);
  const payload = `${JSON.stringify({
    version: 1,
    from: source,
    to: destination,
    method,
    migratedAt: now().toISOString(),
  }, null, 2)}\n`;
  const temporary = `${markerPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, markerPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return markerPath;
}

/**
 * One-time move of `~/.pi-desktop` (or `~/.pi-desktop-dev`) to the new
 * `.sekaiju` profile. Same-device moves rename and then rewrite host-owned
 * paths; cross-device moves copy, verify, rewrite, and only then remove the
 * old directory. Every failure leaves the old directory active.
 */
export async function migrateLegacyDataDir(
  options: LegacyDataMigrationOptions,
): Promise<LegacyDataMigrationResult> {
  const source = resolve(options.source);
  const destination = resolve(options.destination);
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const fail = (error: unknown, active = source): LegacyDataMigrationResult => ({
    status: "failed",
    dataDir: active,
    source,
    destination,
    error: error instanceof Error ? error.message : String(error),
  });

  if (source === destination) return fail(new Error("Migration source and destination are the same."));

  try {
    const destinationExists = await exists(destination);
    const sourceExists = await exists(source);
    const markerPath = join(destination, DATA_DIR_MIGRATION_MARKER);

    if (destinationExists) {
      if (await exists(markerPath)) {
        if (!sourceExists) {
          return {
            status: "already-migrated",
            dataDir: destination,
            source,
            destination,
            markerPath,
          };
        }
      }
      const replace = sourceExists
        && await isRealDirectory(source)
        && options.replaceFreshDestination
        && await options.replaceFreshDestination();
      if (!replace) {
        log(
          `Legacy data directory ${source} was not migrated because ${destination} already exists; the old directory is preserved.`,
        );
        return {
          status: "destination-exists",
          dataDir: destination,
          source,
          destination,
          ...(await exists(markerPath) ? { markerPath } : {}),
        };
      }
      await rm(destination, { recursive: true, force: true });
    }

    if (!sourceExists) {
      await mkdir(destination, { recursive: true, mode: 0o700 });
      const written = await writeMarker(destination, source, "create", now);
      return {
        status: "created",
        dataDir: destination,
        source,
        destination,
        markerPath: written,
      };
    }

    if (!(await isRealDirectory(source))) {
      throw new Error("Legacy data directory is not a regular directory.");
    }

    const sameDevice = await (options.sameDevice ?? defaultSameDevice)(source, destination);
    if (sameDevice) {
      await mkdir(dirname(destination), { recursive: true });
      await rename(source, destination);
      try {
        await options.relocate?.(source, destination);
      } catch (error) {
        try {
          await rename(destination, source);
        } catch (rollbackError) {
          throw new Error(
            `Relocation failed and the rename rollback failed: ${error instanceof Error ? error.message : String(error)}; ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          );
        }
        throw error;
      }
      const written = await writeMarker(destination, source, "rename", now);
      return {
        status: "migrated",
        dataDir: destination,
        source,
        destination,
        method: "rename",
        markerPath: written,
      };
    }

    const staging = `${destination}.migrating-${randomUUID()}`;
    const entries: CopiedEntry[] = [];
    try {
      await mkdir(dirname(destination), { recursive: true });
      await copyTree(source, staging, entries);
      await verifyCopy(source, staging, entries);
      await rename(staging, destination);
      try {
        await options.relocate?.(source, destination);
      } catch (error) {
        await rm(destination, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      const written = await writeMarker(destination, source, "copy", now);
      try {
        await rm(source, { recursive: true, force: true });
      } catch (error) {
        log(
          `Legacy data directory ${source} could not be removed after a verified copy: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return {
        status: "copied",
        dataDir: destination,
        source,
        destination,
        method: "copy",
        markerPath: written,
      };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (await exists(destination)) {
        await rm(destination, { recursive: true, force: true }).catch(() => undefined);
      }
      return fail(error);
    }
  } catch (error) {
    return fail(error);
  }
}
