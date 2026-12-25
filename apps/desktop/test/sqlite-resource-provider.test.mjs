import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginPath = join(here, "../../../examples/plugins/sqlite-resource-provider/main.js");
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

async function loadProvider(t, settings) {
  let provider = null;
  const previousPi = globalThis.pi;
  globalThis.pi = {
    plugin: {
      getSettings: async () => settings,
    },
    stateResources: {
      registerProvider: async (candidate) => {
        provider = candidate;
      },
    },
  };
  t.after(() => {
    globalThis.pi = previousPi;
    delete require.cache[require.resolve(pluginPath)];
  });
  delete require.cache[require.resolve(pluginPath)];
  const plugin = require(pluginPath);
  await plugin.onLoad();
  assert.ok(provider, "provider should be registered");
  assert.equal(provider.id, "sqlite");
  return provider;
}

async function fixture(t, settings = { databasePath: "app.sqlite" }) {
  const root = await mkdtemp(join(tmpdir(), "pi-sqlite-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "workspace");
  const storageDir = join(root, "storage");
  await mkdir(workspacePath, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  const provider = await loadProvider(t, settings);
  return { root, workspacePath, storageDir, provider };
}

function sqliteRows(dbPath, table) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT name FROM ${table} ORDER BY name`).all().map((row) => row.name);
  } finally {
    db.close();
  }
}

function createSqlite(dbPath, names) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS items (name TEXT PRIMARY KEY)");
    for (const name of names) {
      db.prepare("INSERT INTO items (name) VALUES (?)").run(name);
    }
  } finally {
    db.close();
  }
}

test("sqlite provider captures vacuum snapshots, diffs drift, and restores bytes", async (t) => {
  const { workspacePath, storageDir, provider } = await fixture(t);
  const dbPath = join(workspacePath, "app.sqlite");
  createSqlite(dbPath, ["alpha"]);

  const first = await provider.capture({
    workspacePath,
    storageDir,
    environment: [],
  });
  assert.equal(first.managed, true);
  assert.equal(first.changed, false);
  assert.match(first.snapshotRef, /^sha256:[0-9a-f]{64}$/);
  const firstHash = first.snapshotRef.slice("sha256:".length);
  const firstMeta = JSON.parse(await readFile(join(storageDir, `${firstHash}.json`), "utf8"));
  assert.deepEqual(firstMeta, {
    exists: true,
    sha256: firstHash,
    bytes: (await stat(join(storageDir, `${firstHash}.sqlite`))).size,
    method: "vacuum",
  });
  assert.ok(existsSync(join(storageDir, `${firstHash}.sqlite`)));

  createSqlite(dbPath, ["beta"]);
  const second = await provider.capture({
    workspacePath,
    storageDir,
    parentSnapshotRef: first.snapshotRef,
    environment: [],
  });
  assert.equal(second.changed, true);
  assert.notEqual(second.snapshotRef, first.snapshotRef);
  assert.deepEqual(second.delta, { modified: ["app.sqlite"] });

  // diff compares live state to the older target without writing a snapshot file.
  const snapshotsBeforeDiff = (await import("node:fs/promises")).readdir(storageDir);
  const diffed = await provider.diff({
    workspacePath,
    storageDir,
    targetSnapshotRef: first.snapshotRef,
    environment: [],
  });
  assert.equal(diffed.managed, true);
  assert.equal(diffed.changed, true);
  assert.equal(diffed.snapshotRef, first.snapshotRef);
  assert.deepEqual(diffed.delta, { modified: ["app.sqlite"] });
  assert.equal((await snapshotsBeforeDiff).length, 4);

  // Restoring clears old WAL companions and brings the database back to alpha.
  await writeFile(`${dbPath}-wal`, Buffer.from("stale-wal"));
  await writeFile(`${dbPath}-shm`, Buffer.from("stale-shm"));
  const restored = await provider.restore({
    workspacePath,
    storageDir,
    targetSnapshotRef: first.snapshotRef,
    environment: [],
  });
  assert.equal(restored.managed, true);
  assert.equal(restored.snapshotRef, first.snapshotRef);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
  assert.deepEqual(sqliteRows(dbPath, "items"), ["alpha"]);
});

test("sqlite provider records missing snapshots and classifies added/deleted transitions", async (t) => {
  const { workspacePath, storageDir, provider } = await fixture(t);
  const dbPath = join(workspacePath, "app.sqlite");

  const missing = await provider.capture({ workspacePath, storageDir, environment: [] });
  assert.equal(missing.managed, true);
  assert.equal(missing.changed, false);
  const missingHash = missing.snapshotRef.slice("sha256:".length);
  const missingMeta = JSON.parse(await readFile(join(storageDir, `${missingHash}.json`), "utf8"));
  assert.deepEqual(missingMeta, {
    exists: false,
    sha256: missingHash,
    bytes: 0,
    method: "missing",
  });
  assert.equal(existsSync(join(storageDir, `${missingHash}.sqlite`)), false);

  createSqlite(dbPath, ["created"]);
  const added = await provider.capture({
    workspacePath,
    storageDir,
    parentSnapshotRef: missing.snapshotRef,
    environment: [],
  });
  assert.equal(added.changed, true);
  assert.deepEqual(added.delta, { added: ["app.sqlite"] });

  await rm(dbPath, { force: true });
  const deleted = await provider.capture({
    workspacePath,
    storageDir,
    parentSnapshotRef: added.snapshotRef,
    environment: [],
  });
  assert.equal(deleted.changed, true);
  assert.deepEqual(deleted.delta, { deleted: ["app.sqlite"] });

  createSqlite(dbPath, ["remove-me"]);
  await writeFile(`${dbPath}-wal`, Buffer.from("wal"));
  await writeFile(`${dbPath}-shm`, Buffer.from("shm"));
  await provider.restore({
    workspacePath,
    storageDir,
    targetSnapshotRef: missing.snapshotRef,
    environment: [],
  });
  assert.equal(existsSync(dbPath), false);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
});

test("sqlite provider falls back to file-copy with db wal shm when vacuum is unavailable", async (t) => {
  const { workspacePath, storageDir, provider } = await fixture(t, {
    databasePath: "data/raw.sqlite",
  });
  const dbPath = join(workspacePath, "data", "raw.sqlite");
  await mkdir(dirname(dbPath), { recursive: true });
  const main = Buffer.from("not a sqlite database");
  const wal = Buffer.from("companion wal bytes");
  const shm = Buffer.from("companion shm bytes");
  await writeFile(dbPath, main);
  await writeFile(`${dbPath}-wal`, wal);
  await writeFile(`${dbPath}-shm`, shm);

  const captured = await provider.capture({ workspacePath, storageDir, environment: [] });
  const hash = captured.snapshotRef.slice("sha256:".length);
  const meta = JSON.parse(await readFile(join(storageDir, `${hash}.json`), "utf8"));
  assert.equal(meta.method, "file-copy");
  assert.equal(meta.exists, true);
  assert.equal(meta.bytes, main.length);
  assert.deepEqual(await readFile(join(storageDir, `${hash}.sqlite`)), main);
  assert.deepEqual(await readFile(join(storageDir, `${hash}.sqlite-wal`)), wal);
  assert.deepEqual(await readFile(join(storageDir, `${hash}.sqlite-shm`)), shm);

  await writeFile(dbPath, Buffer.from("changed main"));
  await writeFile(`${dbPath}-wal`, Buffer.from("changed wal"));
  await provider.restore({
    workspacePath,
    storageDir,
    targetSnapshotRef: captured.snapshotRef,
    environment: [],
  });
  assert.deepEqual(await readFile(dbPath), main);
  assert.deepEqual(await readFile(`${dbPath}-wal`), wal);
  assert.deepEqual(await readFile(`${dbPath}-shm`), shm);

  // A WAL-only change still produces a distinct snapshot hash.
  await writeFile(`${dbPath}-wal`, Buffer.from("different wal"));
  const next = await provider.capture({
    workspacePath,
    storageDir,
    parentSnapshotRef: captured.snapshotRef,
    environment: [],
  });
  assert.equal(next.changed, true);
  assert.notEqual(next.snapshotRef, captured.snapshotRef);
  assert.deepEqual(next.delta, { modified: ["data/raw.sqlite"] });
});

test("sqlite provider rejects database paths outside the workspace", async (t) => {
  for (const databasePath of [
    "../escape.sqlite",
    "sub/../../escape.sqlite",
    "C:\\outside\\app.sqlite",
    "/outside/app.sqlite",
    "\\\\server\\share\\app.sqlite",
  ]) {
    const { workspacePath, storageDir, provider } = await fixture(t, { databasePath });
    await assert.rejects(
      provider.capture({ workspacePath, storageDir, environment: [] }),
      /relative to the workspace|stay inside the workspace/,
      `expected rejection for ${databasePath}`,
    );
  }
});
