import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  DATA_DIR_MIGRATION_MARKER,
  legacyDataDirFor,
  migrateLegacyDataDir,
} = await import("../electron/main/data-dir-migration.ts");
const {
  DEVELOPMENT_DATA_DIR_NAME,
  INSTALLATION_DATA_DIR_NAME,
  resolveDataDir,
} = await import("../electron/main/data-paths.ts");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "sekaiju-data-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    source: join(root, ".pi-desktop"),
    destination: join(root, ".sekaiju"),
  };
}

async function put(path, content = "preserved") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

test("new data directory names and override resolution are stable", () => {
  assert.equal(INSTALLATION_DATA_DIR_NAME, ".sekaiju");
  assert.equal(DEVELOPMENT_DATA_DIR_NAME, ".sekaiju-dev");
  const home = join(tmpdir(), "sekaiju-profile-home");
  assert.equal(
    resolveDataDir({ override: undefined, development: false, home }),
    join(home, ".sekaiju"),
  );
  assert.equal(
    resolveDataDir({ override: undefined, development: true, home }),
    join(home, ".sekaiju-dev"),
  );
  assert.equal(
    resolveDataDir({ override: join(home, "custom"), development: true, home }),
    join(home, "custom"),
  );
  assert.equal(legacyDataDirFor(join(home, ".sekaiju")), join(home, ".pi-desktop"));
  assert.equal(legacyDataDirFor(join(home, ".sekaiju-dev")), join(home, ".pi-desktop-dev"));
  assert.equal(legacyDataDirFor(join(home, "custom")), null);
});

test("same-device migration renames the old profile, rewrites paths, and writes a marker", async (t) => {
  const value = await fixture(t);
  await put(join(value.source, "sessions/chat.jsonl"), "old session");
  const relocations = [];
  const result = await migrateLegacyDataDir({
    source: value.source,
    destination: value.destination,
    relocate: async (oldRoot, newRoot) => {
      relocations.push([oldRoot, newRoot]);
      await writeFile(join(newRoot, "sessions/chat.jsonl"), "rewritten");
    },
    sameDevice: async () => true,
    now: () => new Date("2026-12-28T00:00:00.000Z"),
  });
  assert.equal(result.status, "migrated");
  assert.equal(result.method, "rename");
  assert.equal(result.dataDir, value.destination);
  assert.deepEqual(relocations, [[value.source, value.destination]]);
  assert.equal(existsSync(value.source), false);
  assert.equal(await readFile(join(value.destination, "sessions/chat.jsonl"), "utf8"), "rewritten");
  const marker = JSON.parse(
    await readFile(join(value.destination, DATA_DIR_MIGRATION_MARKER), "utf8"),
  );
  assert.equal(marker.from, value.source);
  assert.equal(marker.to, value.destination);
  assert.equal(marker.method, "rename");
  assert.equal(marker.migratedAt, "2026-12-28T00:00:00.000Z");
});

test("cross-device migration copies, verifies, rewrites, then removes the old profile", async (t) => {
  const value = await fixture(t);
  await put(join(value.source, "sessions/chat.jsonl"), "old session");
  await put(join(value.source, "pi.sqlite"), "sqlite bytes");
  const relocations = [];
  const result = await migrateLegacyDataDir({
    source: value.source,
    destination: value.destination,
    relocate: async (oldRoot, newRoot) => relocations.push([oldRoot, newRoot]),
    sameDevice: async () => false,
  });
  assert.equal(result.status, "copied");
  assert.equal(result.method, "copy");
  assert.deepEqual(relocations, [[value.source, value.destination]]);
  assert.equal(existsSync(value.source), false);
  assert.equal(await readFile(join(value.destination, "sessions/chat.jsonl"), "utf8"), "old session");
  assert.equal(await readFile(join(value.destination, "pi.sqlite"), "utf8"), "sqlite bytes");
  assert.equal(existsSync(join(value.destination, DATA_DIR_MIGRATION_MARKER)), true);
});

test("an existing new directory is never overwritten or deleted and the old directory stays", async (t) => {
  const value = await fixture(t);
  await put(join(value.source, "old.txt"), "old");
  await put(join(value.destination, "new.txt"), "new");
  const logs = [];
  const result = await migrateLegacyDataDir({
    source: value.source,
    destination: value.destination,
    relocate: async () => assert.fail("must not relocate when destination exists"),
    log: (message) => logs.push(message),
  });
  assert.equal(result.status, "destination-exists");
  assert.equal(result.dataDir, value.destination);
  assert.equal(await readFile(join(value.source, "old.txt"), "utf8"), "old");
  assert.equal(await readFile(join(value.destination, "new.txt"), "utf8"), "new");
  assert.equal(existsSync(join(value.destination, "old.txt")), false);
  assert.equal(existsSync(join(value.destination, DATA_DIR_MIGRATION_MARKER)), false);
  assert.equal(logs.length, 1);
});

test("an explicit fresh-destination replacement lets the wizard migrate over empty scaffolding", async (t) => {
  const value = await fixture(t);
  await put(join(value.source, "sessions/chat.jsonl"), "old session");
  await put(join(value.destination, "logs/app.log"), "fresh boot log");
  const result = await migrateLegacyDataDir({
    source: value.source,
    destination: value.destination,
    replaceFreshDestination: async () => true,
    sameDevice: async () => true,
    relocate: async () => {},
  });
  assert.equal(result.status, "migrated");
  assert.equal(existsSync(value.source), false);
  assert.equal(await readFile(join(value.destination, "sessions/chat.jsonl"), "utf8"), "old session");
  assert.equal(existsSync(join(value.destination, "logs/app.log")), false);
});

test("missing old directory creates the new directory directly", async (t) => {
  const value = await fixture(t);
  const result = await migrateLegacyDataDir({
    source: value.source,
    destination: value.destination,
    relocate: async () => assert.fail("must not relocate without an old directory"),
  });
  assert.equal(result.status, "created");
  assert.equal(result.dataDir, value.destination);
  assert.equal(existsSync(value.destination), true);
  assert.equal(existsSync(join(value.destination, DATA_DIR_MIGRATION_MARKER)), true);
});

test("migration failure keeps the old directory active and leaves no new directory", async (t) => {
  for (const sameDevice of [true, false]) {
    const value = await fixture(t);
    await put(join(value.source, "sessions/chat.jsonl"), "precious");
    const result = await migrateLegacyDataDir({
      source: value.source,
      destination: value.destination,
      relocate: async () => {
        throw new Error("relocation failed");
      },
      sameDevice: async () => sameDevice,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.dataDir, value.source);
    assert.match(result.error ?? "", /relocation failed/);
    assert.equal(await readFile(join(value.source, "sessions/chat.jsonl"), "utf8"), "precious");
    assert.equal(existsSync(value.destination), false);
    await rm(value.root, { recursive: true, force: true });
  }
});
