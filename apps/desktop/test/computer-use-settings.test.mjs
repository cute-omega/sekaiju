import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const shared = await import("../../../packages/shared/src/computer-use.ts");
const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import(
  "../electron/main/runtime/provider-catalog.ts"
);
const main = createProviderCatalogRuntime({
  getHost: () => null,
  modelsDevCatalog: {},
});
const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const localeNames = [
  "en",
  "zh-CN",
  "zh-TW",
  "de",
  "es",
  "fr",
  "ko",
  "pt-BR",
  "tr",
];
const [
  settingsPageSource,
  sectionSource,
  settingsSearchSource,
  protocolSource,
  apiSource,
  providerCatalogSource,
  settingsIpcSource,
  registerSource,
  mainIndexSource,
  startupSource,
  shutdownSource,
  desktopPackage,
  toolsDocs,
  toolsDocsZh,
  securityDocs,
  securityDocsZh,
  ...localeSources
] = await Promise.all([
  read("../src/features/settings/SettingsPage.tsx"),
  read("../src/components/settings/ComputerUseSettingsSection.tsx"),
  read("../src/lib/settings-search.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  read("../electron/main/runtime/provider-catalog.ts"),
  read("../electron/main/ipc/settings-ipc.ts"),
  read("../electron/main/ipc/register.ts"),
  read("../electron/main/index.ts"),
  read("../electron/main/bootstrap/startup.ts"),
  read("../electron/main/bootstrap/shutdown.ts"),
  read("../package.json"),
  read("../../../docs/spec/03-runtime/03-tools-and-permissions.md"),
  read("../../../docs/zh-CN/spec/03-runtime/03-tools-and-permissions.md"),
  read("../../../docs/spec/05-security/01-security.md"),
  read("../../../docs/zh-CN/spec/05-security/01-security.md"),
  ...localeNames.map((locale) =>
    read(`../../../packages/i18n/src/locales/${locale}/index.ts`),
  ),
]);

test("computer use settings default off and validate at both boundaries", () => {
  assert.equal(shared.COMPUTER_USE_EMERGENCY_STOP_SHORTCUT, "CommandOrControl+Alt+Escape");
  assert.deepEqual(shared.DEFAULT_COMPUTER_USE_SETTINGS, {
    enabled: false,
    emergencyStopShortcut: true,
    liveView: false,
    overlay: true,
  });
  assert.deepEqual(shared.normalizeComputerUseSettings(undefined), {
    enabled: false,
    emergencyStopShortcut: true,
    liveView: false,
    overlay: true,
  });
  assert.equal(shared.validateComputerUseSettings("on").ok, false);

  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const displayed = renderer.normalizeSettings({
      defaultMode: "agent",
      theme: "light",
    });
    assert.deepEqual(displayed.computerUse, {
      enabled: false,
      emergencyStopShortcut: true,
      liveView: false,
      overlay: true,
    });
    assert.deepEqual(main.normalizeSettings({}).computerUse, {
      enabled: false,
      emergencyStopShortcut: true,
      liveView: false,
      overlay: true,
    });
    const written = renderer.validateSettingsWrite({
      ...displayed,
      computerUse: {
        enabled: true,
        emergencyStopShortcut: false,
        liveView: true,
        overlay: false,
      },
    });
    assert.deepEqual(written.computerUse, {
      enabled: true,
      emergencyStopShortcut: false,
      liveView: true,
      overlay: false,
    });
    const mainWritten = main.validateSettingsWrite({
      computerUse: { enabled: true, liveView: true },
    });
    assert.deepEqual(mainWritten.computerUse, {
      enabled: true,
      emergencyStopShortcut: true,
      liveView: true,
      overlay: true,
    });
    for (const invalid of [
      { enabled: "yes" },
      { emergencyStopShortcut: 1 },
      { liveView: "yes" },
      { overlay: 1 },
    ]) {
      assert.throws(
        () =>
          renderer.validateSettingsWrite({
            ...displayed,
            computerUse: invalid,
          }),
        /computerUse/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ computerUse: invalid }),
        /computerUse/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings UI, IPC status, and main lifecycle wire computer use", () => {
  assert.match(protocolSource, /computerUseStatus: "pi-desktop\/computer-use\/status"/);
  assert.match(apiSource, /getComputerUseStatus: \(\) =>/);
  assert.match(apiSource, /normalizeComputerUseSettings/);
  assert.match(apiSource, /validateComputerUseSettings/);
  assert.match(providerCatalogSource, /normalizeComputerUseSettings/);
  assert.match(providerCatalogSource, /validateComputerUseSettings/);
  assert.match(
    settingsPageSource,
    /<ComputerUseSettingsSection[\s\S]*?settings=\{settings\}[\s\S]*?saveSettings=\{saveSettings\}/,
  );
  assert.match(sectionSource, /api\.getComputerUseStatus\(\)/);
  assert.match(sectionSource, /settings\.computerUse\.enable/);
  assert.match(sectionSource, /settings\.computerUse\.liveView/);
  assert.match(sectionSource, /settings\.computerUse\.liveViewDesc/);
  assert.match(sectionSource, /settings\.computerUse\.overlay/);
  assert.match(sectionSource, /settings\.computerUse\.overlayDesc/);
  assert.match(sectionSource, /settings\.computerUse\.emergencyStop/);
  assert.match(sectionSource, /settings\.computerUse\.backendStatus/);
  assert.match(settingsSearchSource, /settings\.computerUse\.title/);
  assert.match(settingsSearchSource, /settings\.computerUse\.liveView/);
  assert.match(settingsSearchSource, /settings\.computerUse\.overlay/);
  assert.match(settingsIpcSource, /applyComputerUseSettings/);
  assert.match(settingsIpcSource, /applyComputerUseSettings\?\.\(prospectiveSettings\)/);
  assert.match(registerSource, /registerComputerUseIpc/);
  assert.match(mainIndexSource, /new ComputerUseManager/);
  assert.match(
    mainIndexSource,
    /applyComputerUseSettings: \(settings\) => computerUse\.applySettings\(settings\)/,
  );
  assert.match(mainIndexSource, /computerUse,/);
  assert.match(startupSource, /applyComputerUseSettings\?\.\(stored\)/);
  assert.match(shutdownSource, /computerUse\?\.dispose\(\)/);
  assert.match(desktopPackage, /"from": "resources\/cua"/);
});

test("computer use copy exists in every locale and is localized", () => {
  for (const [index, locale] of localeNames.entries()) {
    const source = localeSources[index];
    assert.match(source, /computerUse: \{/, `${locale}: computerUse`);
    for (const key of [
      "title",
      "description",
      "enable",
      "enableDesc",
      "liveView",
      "liveViewDesc",
      "overlay",
      "overlayDesc",
      "emergencyStop",
      "emergencyStopDesc",
      "backendStatus",
      "backendStatusDesc",
      "backendDetail",
      "backendUnsupported",
      "helperRunning",
      "helperIdle",
      "shortcutRegistered",
      "shortcutUnavailable",
      "loadError",
      "saveError",
    ]) {
      assert.match(source, new RegExp(`["']?${key}["']?:`), `${locale}: ${key}`);
    }
  }
  const englishTitle = localeSources[0].match(/computerUse: \{[\s\S]*?title: "([^"]+)"/)?.[1];
  assert.equal(englishTitle, "Computer use");
  for (let index = 1; index < localeNames.length; index += 1) {
    const title = localeSources[index].match(/computerUse: \{[\s\S]*?title: "([^"]+)"/)?.[1];
    assert.ok(title && title !== "Computer use", `${localeNames[index]} title must be localized`);
  }
});

test("docs describe Computer actions, permissions, guardrails, and UIPI boundary", () => {
  assert.match(toolsDocs, /## 13\. Computer use/);
  assert.match(toolsDocs, /`Computer`/);
  assert.match(toolsDocs, /primary monitor's\s+top-left at `\(0,0\)`/);
  assert.match(toolsDocs, /`screenshot`[\s\S]*`list_windows`[\s\S]*`wait` are plan-safe/);
  assert.match(toolsDocs, /MAX_INLINE_IMAGE_BYTES/);
  assert.match(toolsDocs, /SCREEN_LOCKED/);
  assert.match(toolsDocs, /NOT_SUPPORTED/);
  assert.match(toolsDocs, /计算机使用已被急停/);
  assert.match(toolsDocsZh, /## 13\. 计算机使用/);
  assert.match(toolsDocsZh, /MAX_INLINE_IMAGE_BYTES/);
  assert.match(toolsDocsZh, /SCREEN_LOCKED/);
  assert.match(securityDocs, /## 13\. Computer use \(CUA\) input boundary/);
  assert.match(securityDocs, /KEYEVENTF_UNICODE/);
  assert.match(securityDocs, /clipboard/);
  assert.match(securityDocs, /UIPI/);
  assert.match(securityDocsZh, /## 13\. 计算机使用（CUA）输入边界/);
  assert.match(securityDocsZh, /UIPI/);
  assert.doesNotMatch(
    `${toolsDocs}\n${securityDocs}`,
    /macOS and Linux.*supported|supported on macOS and Linux/i,
  );
});
