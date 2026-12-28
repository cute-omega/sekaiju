import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  LEGACY_IMPORT_DECISION_FILE,
  applyLegacyImport,
  importLegacyPiConfig,
  legacyImportDecisionPath,
  legacyImportStatus,
  migrateLegacyImportForSettings,
  profileHasUserData,
  readLegacyImportDecision,
  resetLegacyImportDecision,
  skipLegacyImport,
} = await import("../electron/main/legacy-import.ts");
const { importGlobalPiConfig, importedPiAgentDir } = await import("@pi-desktop/agent-runtime");
const { IPC } = await import("@pi-desktop/shared");
const { registerLegacyImportIpc } = await import("../electron/main/ipc/legacy-import-ipc.ts");

async function put(path, content = "content") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

async function fixture(t, { legacy = true, pi = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "sekaiju-legacy-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const dataDir = join(home, ".sekaiju");
  const legacyDataDir = join(home, ".pi-desktop");
  await mkdir(home, { recursive: true });
  if (legacy) await put(join(legacyDataDir, "sessions", "chat.jsonl"), "old session");
  if (pi) {
    await put(join(home, ".pi", "agent", "models.json"), '{"providers":{"pi":{}}}');
    await put(join(home, ".pi", "agent", "prompts", "review.md"), "Review $1");
  }
  return { root, home, dataDir, legacyDataDir };
}

test("status reports legacy dirs, pi config, decision, and prompt eligibility", async (t) => {
  const value = await fixture(t);
  const initial = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: false,
  });
  assert.deepEqual(initial, {
    dataDir: value.dataDir,
    legacyDataDir: value.legacyDataDir,
    legacyDataExists: true,
    piConfigExists: true,
    decided: false,
    scope: { legacyDataDir: false, piConfig: false },
    overridden: false,
    canMigrateLegacy: true,
    piImportedAt: null,
    piImportedFiles: 0,
    shouldPrompt: true,
  });

  await skipLegacyImport({ dataDir: value.dataDir, now: () => new Date("2026-12-28T00:00:00.000Z") });
  const afterSkip = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: false,
  });
  assert.equal(afterSkip.decided, true);
  assert.equal(afterSkip.shouldPrompt, false);
  assert.deepEqual(afterSkip.scope, { legacyDataDir: false, piConfig: false });

  await put(join(value.dataDir, "new.txt"), "new data");
  assert.equal(await profileHasUserData(value.dataDir), true);
  const withData = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: false,
  });
  assert.equal(withData.canMigrateLegacy, false);

  const overridden = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: true,
  });
  assert.equal(overridden.overridden, true);
  assert.equal(overridden.shouldPrompt, false);
  assert.equal(overridden.canMigrateLegacy, false);
});

test("status detects legacy data and pi models without a pi agent directory", async (t) => {
  const value = await fixture(t, { legacy: false, pi: false });
  await mkdir(value.legacyDataDir, { recursive: true });
  await put(join(value.home, ".pi", "models.json"), '{"providers":{}}');
  const status = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: false,
  });
  assert.equal(status.legacyDataExists, true);
  assert.equal(status.piConfigExists, true);
  assert.equal(status.shouldPrompt, true);
});

test("skip writes only the decision and never moves or copies source files", async (t) => {
  const value = await fixture(t);
  const decision = await skipLegacyImport({
    dataDir: value.dataDir,
    now: () => new Date("2026-12-28T01:02:03.000Z"),
  });
  assert.deepEqual(decision, {
    decidedAt: "2026-12-28T01:02:03.000Z",
    choice: "skipped",
    scope: { legacyDataDir: false, piConfig: false },
  });
  assert.equal(legacyImportDecisionPath(value.dataDir), join(value.dataDir, LEGACY_IMPORT_DECISION_FILE));
  assert.deepEqual(
    JSON.parse(await readFile(join(value.dataDir, LEGACY_IMPORT_DECISION_FILE), "utf8")),
    decision,
  );
  assert.equal(await readFile(join(value.legacyDataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
  assert.equal(await readFile(join(value.home, ".pi", "agent", "models.json"), "utf8"), '{"providers":{"pi":{}}}');
  assert.equal(existsSync(join(value.dataDir, "imported")), false);
});

test("explicit pi import replaces an existing imported copy without touching ~/.pi", async (t) => {
  const value = await fixture(t);
  await importGlobalPiConfig({
    dataDir: value.dataDir,
    homeDir: value.home,
    now: () => new Date("2026-12-27T00:00:00.000Z"),
  });
  await put(join(value.home, ".pi", "agent", "models.json"), '{"providers":{"updated":{}}}');
  const outcome = await applyLegacyImport({
    dataDir: value.dataDir,
    homeDir: value.home,
    scope: { legacyDataDir: false, piConfig: true },
    now: () => new Date("2026-12-28T02:00:00.000Z"),
  });
  assert.equal(outcome.piImport?.status, "imported");
  assert.equal(outcome.piImport?.files, 2);
  assert.equal(outcome.piImport?.importedAt, "2026-12-28T02:00:00.000Z");
  assert.equal(outcome.migration, null);
  assert.equal(outcome.restarting, false);
  assert.equal(outcome.decision?.choice, "imported");
  assert.deepEqual(outcome.decision?.scope, { legacyDataDir: false, piConfig: true });
  assert.equal(
    await readFile(join(importedPiAgentDir(value.dataDir), "models.json"), "utf8"),
    '{"providers":{"updated":{}}}',
  );
  assert.equal(
    await readFile(join(value.home, ".pi", "agent", "models.json"), "utf8"),
    '{"providers":{"updated":{}}}',
  );
  assert.equal(await readFile(join(value.legacyDataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
});

test("selecting both migrates a fresh profile and then imports pi into it", async (t) => {
  const value = await fixture(t);
  // A fresh boot created only host-core scaffolding before the wizard decided.
  await put(join(value.dataDir, "logs", "app", "runtime.log"), "log");
  await writeFile(join(value.dataDir, "pi.sqlite"), "");
  await mkdir(join(value.dataDir, "plugins", "installed"), { recursive: true });
  const relocations = [];
  const outcome = await applyLegacyImport({
    dataDir: value.dataDir,
    homeDir: value.home,
    scope: { legacyDataDir: true, piConfig: true },
    relocate: async (oldRoot, newRoot) => { relocations.push([oldRoot, newRoot]); },
    sameDevice: async () => true,
    now: () => new Date("2026-12-28T03:00:00.000Z"),
  });
  assert.equal(outcome.migration?.status, "migrated");
  assert.equal(outcome.migration?.method, "rename");
  assert.deepEqual(relocations, [[value.legacyDataDir, value.dataDir]]);
  assert.equal(outcome.piImport?.status, "imported");
  assert.equal(outcome.restarting, true);
  assert.deepEqual(outcome.decision?.scope, { legacyDataDir: true, piConfig: true });
  assert.equal(existsSync(value.legacyDataDir), false);
  assert.equal(await readFile(join(value.dataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
  assert.equal(
    await readFile(join(importedPiAgentDir(value.dataDir), "models.json"), "utf8"),
    '{"providers":{"pi":{}}}',
  );
  assert.equal(existsSync(join(value.home, ".pi", "agent", "models.json")), true);
  assert.equal(await readFile(join(legacyImportDecisionPath(value.dataDir)), "utf8").then((raw) => JSON.parse(raw).choice), "imported");
});

test("fresh host-core scaffolding does not count as user data", async (t) => {
  const value = await fixture(t);
  await put(join(value.dataDir, "cache", "entry.bin"), "cache");
  await put(join(value.dataDir, "crash-dumps", "dump.log"), "dump");
  await put(join(value.dataDir, "logs", "app", "runtime.log"), "log");
  await put(join(value.dataDir, "scratch", "tmp.txt"), "scratch");
  await put(join(value.dataDir, "window-state.json"), "{}");
  await writeFile(join(value.dataDir, "pi.sqlite"), "");
  await put(join(value.dataDir, "secrets", ".machine-key"), "k".repeat(32));
  await mkdir(join(value.dataDir, "state-snapshots", "contexts"), { recursive: true });
  await mkdir(join(value.dataDir, "state-snapshots", "objects"), { recursive: true });
  await put(join(value.dataDir, "plugins", "registry.json"), "[]");
  assert.equal(await profileHasUserData(value.dataDir), false);
  const status = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: false,
  });
  assert.equal(status.canMigrateLegacy, true);
});

test("secrets beyond the machine key count as user data", async (t) => {
  const value = await fixture(t);
  await put(join(value.dataDir, "secrets", ".machine-key"), "k".repeat(32));
  await put(join(value.dataDir, "secrets", "provider-key"), "secret");
  assert.equal(await profileHasUserData(value.dataDir), true);
  const status = await legacyImportStatus({
    dataDir: value.dataDir,
    homeDir: value.home,
    overridden: false,
  });
  assert.equal(status.canMigrateLegacy, false);
});

test("migration refuses to overwrite a new profile that has user data", async (t) => {
  const value = await fixture(t);
  await put(join(value.dataDir, "existing.txt"), "keep me");
  const outcome = await applyLegacyImport({
    dataDir: value.dataDir,
    homeDir: value.home,
    scope: { legacyDataDir: true, piConfig: false },
    relocate: async () => assert.fail("must not relocate when destination has data"),
  });
  assert.equal(outcome.migration?.status, "destination-exists");
  assert.equal(outcome.restarting, true);
  assert.equal(outcome.decision?.choice, "imported");
  assert.equal(await readFile(join(value.dataDir, "existing.txt"), "utf8"), "keep me");
  assert.equal(await readFile(join(value.legacyDataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
  assert.equal(existsSync(join(value.dataDir, "sessions", "chat.jsonl")), false);
});

test("migration failure preserves the old directory and leaves the decision open", async (t) => {
  const value = await fixture(t);
  const outcome = await applyLegacyImport({
    dataDir: value.dataDir,
    homeDir: value.home,
    scope: { legacyDataDir: true, piConfig: true },
    relocate: async () => { throw new Error("rewrite failed"); },
    sameDevice: async () => true,
  });
  assert.equal(outcome.migration?.status, "failed");
  assert.match(outcome.migration?.error ?? "", /rewrite failed/);
  assert.equal(outcome.piImport, null);
  assert.equal(outcome.decision, null);
  assert.equal(outcome.restarting, false);
  assert.equal(await readFile(join(value.legacyDataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
  assert.equal(existsSync(legacyImportDecisionPath(value.dataDir)), false);
});

test("settings migration works after a skip while the new profile has no user data", async (t) => {
  const value = await fixture(t);
  await skipLegacyImport({ dataDir: value.dataDir, now: () => new Date("2026-12-28T04:00:00.000Z") });
  await put(join(value.dataDir, "logs", "app.log"), "fresh");
  const relocations = [];
  const outcome = await migrateLegacyImportForSettings({
    dataDir: value.dataDir,
    relocate: async (oldRoot, newRoot) => relocations.push([oldRoot, newRoot]),
    sameDevice: async () => false,
    now: () => new Date("2026-12-28T05:00:00.000Z"),
  });
  assert.equal(outcome.migration?.status, "copied");
  assert.deepEqual(relocations, [[value.legacyDataDir, value.dataDir]]);
  assert.equal(outcome.restarting, true);
  assert.deepEqual(outcome.decision, {
    decidedAt: "2026-12-28T05:00:00.000Z",
    choice: "imported",
    scope: { legacyDataDir: true, piConfig: false },
  });
  assert.equal(await readFile(join(value.dataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
});

test("settings migration is unavailable once the new profile has user data", async (t) => {
  const value = await fixture(t);
  await put(join(value.dataDir, "existing.txt"), "keep");
  const status = await legacyImportStatus({ dataDir: value.dataDir, homeDir: value.home, overridden: false });
  assert.equal(status.canMigrateLegacy, false);
  const outcome = await migrateLegacyImportForSettings({
    dataDir: value.dataDir,
    relocate: async () => assert.fail("must not migrate"),
  });
  assert.equal(outcome.migration?.status, "destination-exists");
  assert.equal(await readFile(join(value.dataDir, "existing.txt"), "utf8"), "keep");
  assert.equal(await readFile(join(value.legacyDataDir, "sessions", "chat.jsonl"), "utf8"), "old session");
});

test("reset clears the decision so the wizard can open again", async (t) => {
  const value = await fixture(t);
  await skipLegacyImport({ dataDir: value.dataDir, now: () => new Date("2026-12-28T06:00:00.000Z") });
  assert.equal((await readLegacyImportDecision(value.dataDir))?.choice, "skipped");
  await resetLegacyImportDecision(value.dataDir);
  assert.equal(await readLegacyImportDecision(value.dataDir), null);
  const status = await legacyImportStatus({ dataDir: value.dataDir, homeDir: value.home, overridden: false });
  assert.equal(status.decided, false);
  assert.equal(status.shouldPrompt, true);
});

test("explicit pi import helper forces a fresh copy", async (t) => {
  const value = await fixture(t);
  await importGlobalPiConfig({ dataDir: value.dataDir, homeDir: value.home });
  await put(join(value.home, ".pi", "agent", "prompts", "new.md"), "New prompt");
  const summary = await importLegacyPiConfig({
    dataDir: value.dataDir,
    homeDir: value.home,
    now: () => new Date("2026-12-28T07:00:00.000Z"),
  });
  assert.equal(summary.status, "imported");
  assert.equal(summary.files, 3);
  assert.equal(summary.importedAt, "2026-12-28T07:00:00.000Z");
  assert.equal(
    await readFile(join(importedPiAgentDir(value.dataDir), "prompts", "new.md"), "utf8"),
    "New prompt",
  );
});

test("legacy import IPC exposes status, apply, skip, import, migrate, and reset", async (t) => {
  const value = await fixture(t);
  const handlers = new Map();
  const restarts = [];
  registerLegacyImportIpc({
    registrar: {
      handleWithEvent: (channel, handler) => handlers.set(channel, handler),
      assertMainWindowSender: (event) => { if (event !== "main") throw new Error("untrusted main window"); },
      handle: () => assert.fail("unused"),
      ipcMain: null,
    },
    getMainWindow: () => null,
    dataDir: value.dataDir,
    overridden: false,
    homeDir: value.home,
    restart: () => restarts.push("restart"),
    scheduleRestart: (task) => task(),
    sameDevice: async () => true,
    relocate: async () => {},
    now: () => new Date("2026-12-28T08:00:00.000Z"),
  });
  const invoke = (key, input, event = "main") => handlers.get(IPC.invoke[key])(event, input);

  await assert.rejects(invoke("legacyImportStatus", undefined, "other"), /untrusted main window/);
  const status = await invoke("legacyImportStatus");
  assert.equal(status.shouldPrompt, true);

  const skipped = await invoke("legacyImportSkip");
  assert.equal(skipped.decision.choice, "skipped");
  assert.equal((await invoke("legacyImportStatus")).decided, true);

  const afterReset = await invoke("legacyImportReset");
  assert.equal(afterReset.decided, false);

  const applied = await invoke("legacyImportApply", { scope: { legacyDataDir: true, piConfig: true } });
  assert.equal(applied.migration.status, "migrated");
  assert.equal(applied.piImport.status, "imported");
  assert.equal(applied.restarting, true);
  assert.deepEqual(restarts, ["restart"]);

  const imported = await invoke("legacyImportImportPi");
  assert.equal(imported.status, "imported");
  assert.equal(imported.files, 2);
  assert.deepEqual(restarts, ["restart"]);
});

test("renderer and IPC wiring expose the wizard, settings section, and preload api", async () => {
  const [shell, settings, wizard, section, apiSource, protocolSource, bootstrapSource, startupSource] = await Promise.all([
    readFile(new URL("../src/features/app/AppShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/features/settings/SettingsPage.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/features/settings/LegacyImportWizard.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/features/settings/LegacyImportSettingsSection.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8"),
    readFile(new URL("../../../packages/shared/src/protocol.ts", import.meta.url), "utf8"),
    readFile(new URL("../electron/main/storage/bootstrap.ts", import.meta.url), "utf8"),
    readFile(new URL("../electron/main/bootstrap/startup.ts", import.meta.url), "utf8"),
  ]);
  assert.match(shell, /<LegacyImportWizard \/>/);
  assert.match(settings, /<LegacyImportSettingsSection \/>/);
  assert.match(wizard, /role="dialog"/);
  assert.match(wizard, /settings\.legacyImport\.importSelected/);
  assert.match(wizard, /settings\.legacyImport\.legacyDataDirLabel/);
  assert.match(wizard, /settings\.legacyImport\.piConfigLabel/);
  assert.match(wizard, /api\.applyLegacyImport/);
  assert.match(section, /api\.importLegacyPiConfig/);
  assert.match(section, /api\.migrateLegacyDataDir/);
  assert.match(section, /api\.resetLegacyImportDecision/);
  for (const key of [
    "legacyImportStatus", "legacyImportApply", "legacyImportSkip",
    "legacyImportImportPi", "legacyImportMigrate", "legacyImportReset",
  ]) {
    assert.match(apiSource, new RegExp(`IPC\.invoke\.${key}`));
    assert.match(protocolSource, new RegExp(`${key}: "pi-desktop/legacyImport/`));
  }
  assert.doesNotMatch(bootstrapSource, /migrateLegacyDataDir/);
  assert.doesNotMatch(startupSource, /importGlobalPiConfig/);
});
