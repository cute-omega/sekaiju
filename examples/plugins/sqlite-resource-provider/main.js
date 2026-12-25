/**
 * Demo state resource provider: workspace SQLite database.
 *
 * The database path comes from the `databasePath` plugin setting and must stay
 * inside the session workspace. Capture prefers `node:sqlite` VACUUM INTO for a
 * consistent single-file snapshot and falls back to copying the database plus
 * its -wal/-shm companions when node:sqlite is unavailable or cannot vacuum the
 * file. Snapshots are content-addressed under the host-supplied `storageDir`.
 */
const { createHash, randomUUID } = require("node:crypto");
const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, isAbsolute, join, normalize, resolve, sep } = require("node:path");

const PROVIDER_ID = "sqlite";
const DEFAULT_DATABASE_PATH = "app.sqlite";
const REF_PATTERN = /^sha256:[0-9a-f]{64}$/;
const DELTA_PATH = (label) => label.replace(/\\/g, "/");

let sqliteModule;
let sqliteLoaded = false;

function loadNodeSqlite() {
  if (sqliteLoaded) return sqliteModule;
  sqliteLoaded = true;
  try {
    sqliteModule = require("node:sqlite");
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function missingHash() {
  return sha256Hex(Buffer.from("sqlite:missing\0", "utf8"));
}

function snapshotRefFor(hash) {
  return `sha256:${hash}`;
}

function validateRelativePath(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  const selected = value || DEFAULT_DATABASE_PATH;
  if (!selected || selected.includes("\0")) {
    throw new Error("databasePath must be a non-empty relative path");
  }
  if (/^[A-Za-z]:/.test(selected) || /^[\\/]/.test(selected) || isAbsolute(selected)) {
    throw new Error("databasePath must be relative to the workspace");
  }
  const segments = selected.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.includes("..")) {
    throw new Error("databasePath must stay inside the workspace");
  }
  const relative = normalize(segments.join(sep));
  if (!relative || relative === "." || relative.startsWith(`..${sep}`) || relative === "..") {
    throw new Error("databasePath must stay inside the workspace");
  }
  return relative;
}

function resolveDatabasePath(workspacePath, databasePathSetting) {
  if (typeof workspacePath !== "string" || !workspacePath.trim()) {
    throw new Error("workspacePath is required");
  }
  const relative = validateRelativePath(databasePathSetting);
  const workspace = resolve(workspacePath);
  const target = resolve(workspace, relative);
  const prefix = workspace.endsWith(sep) ? workspace : `${workspace}${sep}`;
  if (!target.startsWith(prefix)) {
    throw new Error("databasePath must stay inside the workspace");
  }
  return { path: target, label: DELTA_PATH(relative) };
}

async function configuredDatabasePath(workspacePath) {
  const settings = await pi.plugin.getSettings();
  return resolveDatabasePath(workspacePath, settings?.databasePath);
}

function metadataPath(storageDir, hash) {
  return join(storageDir, `${hash}.json`);
}

function snapshotSqlitePath(storageDir, hash) {
  return join(storageDir, `${hash}.sqlite`);
}

function snapshotWalPath(storageDir, hash) {
  return join(storageDir, `${hash}.sqlite-wal`);
}

function snapshotShmPath(storageDir, hash) {
  return join(storageDir, `${hash}.sqlite-shm`);
}

function hashFromRef(snapshotRef) {
  if (!REF_PATTERN.test(String(snapshotRef ?? ""))) {
    throw new Error(`invalid sqlite snapshotRef: ${String(snapshotRef)}`);
  }
  return snapshotRef.slice("sha256:".length);
}

async function readOptional(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function missingSnapshot() {
  const sha256 = missingHash();
  return {
    exists: false,
    method: "missing",
    sha256,
    bytes: 0,
    primaryBytes: null,
    walBytes: null,
    shmBytes: null,
  };
}

async function tryVacuum(dbPath) {
  const sqlite = loadNodeSqlite();
  if (!sqlite || typeof sqlite.DatabaseSync !== "function") return null;
  const temp = join(tmpdir(), `pi-sqlite-vacuum-${process.pid}-${randomUUID()}.sqlite`);
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const escaped = temp.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    return await readFile(temp);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Closing an already-failed handle must not hide the snapshot fallback.
    }
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

async function inspectLive(dbPath) {
  const primaryBytes = await readOptional(dbPath);
  if (!primaryBytes) return missingSnapshot();
  // Read companions before attempting VACUUM: opening a WAL database can touch
  // the shm file, and the file-copy fallback must preserve the original bytes.
  const walBytes = await readOptional(`${dbPath}-wal`);
  const shmBytes = await readOptional(`${dbPath}-shm`);
  const vacuumBytes = await tryVacuum(dbPath);
  if (vacuumBytes) {
    return {
      exists: true,
      method: "vacuum",
      sha256: sha256Hex(vacuumBytes),
      bytes: vacuumBytes.length,
      primaryBytes: vacuumBytes,
      walBytes: null,
      shmBytes: null,
    };
  }
  const hasCompanions = Boolean(walBytes || shmBytes);
  const hashed = hasCompanions
    ? Buffer.concat([
        primaryBytes,
        Buffer.from("\0wal\0", "utf8"),
        walBytes ?? Buffer.alloc(0),
        Buffer.from("\0shm\0", "utf8"),
        shmBytes ?? Buffer.alloc(0),
      ])
    : primaryBytes;
  return {
    exists: true,
    method: "file-copy",
    sha256: sha256Hex(hashed),
    bytes: primaryBytes.length,
    primaryBytes,
    walBytes,
    shmBytes,
  };
}

async function persistSnapshot(storageDir, snapshot) {
  await mkdir(storageDir, { recursive: true });
  const hash = snapshot.sha256;
  const meta = {
    exists: snapshot.exists,
    sha256: hash,
    bytes: snapshot.bytes,
    method: snapshot.method,
  };
  if (snapshot.exists) {
    await writeFile(snapshotSqlitePath(storageDir, hash), snapshot.primaryBytes);
    if (snapshot.walBytes) {
      await writeFile(snapshotWalPath(storageDir, hash), snapshot.walBytes);
    } else {
      await rm(snapshotWalPath(storageDir, hash), { force: true });
    }
    if (snapshot.shmBytes) {
      await writeFile(snapshotShmPath(storageDir, hash), snapshot.shmBytes);
    } else {
      await rm(snapshotShmPath(storageDir, hash), { force: true });
    }
  }
  await writeFile(metadataPath(storageDir, hash), JSON.stringify(meta), "utf8");
  return snapshotRefFor(hash);
}

async function readMetadata(storageDir, snapshotRef) {
  const hash = hashFromRef(snapshotRef);
  const raw = await readFile(metadataPath(storageDir, hash), "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || typeof parsed.exists !== "boolean") {
    throw new Error(`sqlite snapshot metadata is invalid: ${snapshotRef}`);
  }
  const exists = parsed.exists === true;
  const method = String(parsed.method ?? "");
  if (exists && method !== "vacuum" && method !== "file-copy") {
    throw new Error(`sqlite snapshot metadata method is invalid: ${snapshotRef}`);
  }
  if (!exists && method !== "missing") {
    throw new Error(`sqlite snapshot metadata method is invalid: ${snapshotRef}`);
  }
  return {
    exists,
    sha256: typeof parsed.sha256 === "string" ? parsed.sha256 : hash,
    bytes: Number.isFinite(parsed.bytes) ? Number(parsed.bytes) : 0,
    method,
  };
}

function deltaFor(previous, current, label) {
  if (previous.exists === current.exists && previous.sha256 === current.sha256) {
    return {};
  }
  if (!previous.exists && current.exists) return { added: [label] };
  if (previous.exists && !current.exists) return { deleted: [label] };
  return { modified: [label] };
}

async function capture(input) {
  const { path: dbPath, label } = await configuredDatabasePath(input.workspacePath);
  const live = await inspectLive(dbPath);
  const snapshotRef = await persistSnapshot(input.storageDir, live);
  let changed = false;
  let delta = {};
  if (input.parentSnapshotRef) {
    const parent = await readMetadata(input.storageDir, input.parentSnapshotRef);
    changed = parent.exists !== live.exists || parent.sha256 !== live.sha256;
    if (changed) delta = deltaFor(parent, live, label);
  }
  return {
    managed: true,
    changed,
    snapshotRef,
    delta,
    unmanaged: { entries: [], truncated: false },
  };
}

async function diff(input) {
  const { path: dbPath, label } = await configuredDatabasePath(input.workspacePath);
  const live = await inspectLive(dbPath);
  const target = await readMetadata(input.storageDir, input.targetSnapshotRef);
  const changed = target.exists !== live.exists || target.sha256 !== live.sha256;
  return {
    managed: true,
    changed,
    snapshotRef: input.targetSnapshotRef,
    delta: changed ? deltaFor(target, live, label) : {},
    unmanaged: { entries: [], truncated: false },
  };
}

async function restore(input) {
  const { path: dbPath } = await configuredDatabasePath(input.workspacePath);
  const target = await readMetadata(input.storageDir, input.targetSnapshotRef);
  const hash = hashFromRef(input.targetSnapshotRef);
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  if (!target.exists) {
    await rm(dbPath, { force: true });
    await rm(walPath, { force: true });
    await rm(shmPath, { force: true });
    return {
      managed: true,
      changed: false,
      snapshotRef: input.targetSnapshotRef,
      delta: {},
      unmanaged: { entries: [], truncated: false },
    };
  }
  const bytes = await readFile(snapshotSqlitePath(input.storageDir, hash));
  const walBytes = await readOptional(snapshotWalPath(input.storageDir, hash));
  const shmBytes = await readOptional(snapshotShmPath(input.storageDir, hash));
  await mkdir(dirname(dbPath), { recursive: true });
  // Remove old companion files before replacing the main database so an old
  // WAL cannot be replayed onto the restored pages.
  await rm(walPath, { force: true });
  await rm(shmPath, { force: true });
  const temp = `${dbPath}.restore-${randomUUID()}`;
  try {
    await writeFile(temp, bytes);
    await rm(dbPath, { force: true });
    await rename(temp, dbPath);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
  if (walBytes) await writeFile(walPath, walBytes);
  if (shmBytes) await writeFile(shmPath, shmBytes);
  return {
    managed: true,
    changed: false,
    snapshotRef: input.targetSnapshotRef,
    delta: {},
    unmanaged: { entries: [], truncated: false },
  };
}

module.exports = {
  async onLoad() {
    await pi.stateResources.registerProvider({
      id: PROVIDER_ID,
      capture,
      diff,
      restore,
    });
  },
  // Exported for unit tests without changing the registered callback contract.
  _internals: { validateRelativePath, resolveDatabasePath },
};
