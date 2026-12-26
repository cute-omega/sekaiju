import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const shared = await import("../../../packages/shared/src/web-access.ts");
const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import(
  "../electron/main/runtime/provider-catalog.ts"
);
const main = createProviderCatalogRuntime({
  getHost: () => null,
  modelsDevCatalog: {},
});

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const readLocale = (locale) =>
  read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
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
  webAccessSectionSource,
  settingsSearchSource,
  protocolSource,
  apiSource,
  providerCatalogSource,
  serverSource,
  tokenStoreSource,
  managerSource,
  settingsIpcSource,
  registerSource,
  mainIndexSource,
  startupSource,
  shutdownSource,
  desktopPackage,
  securityDocs,
  securityDocsZh,
  stateTreeDocs,
  stateTreeDocsZh,
  ...localeSources
] = await Promise.all([
  read("../src/features/settings/SettingsPage.tsx"),
  read("../src/components/settings/WebAccessSettingsSection.tsx"),
  read("../src/lib/settings-search.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  read("../electron/main/runtime/provider-catalog.ts"),
  read("../electron/main/web-access/server.ts"),
  read("../electron/main/web-access/token-store.ts"),
  read("../electron/main/web-access/manager.ts"),
  read("../electron/main/ipc/settings-ipc.ts"),
  read("../electron/main/ipc/register.ts"),
  read("../electron/main/index.ts"),
  read("../electron/main/bootstrap/startup.ts"),
  read("../electron/main/bootstrap/shutdown.ts"),
  read("../package.json"),
  read("../../../docs/spec/05-security/01-security.md"),
  read("../../../docs/zh-CN/spec/05-security/01-security.md"),
  read("../../../docs/spec/03-runtime/23-session-state-tree.md"),
  read("../../../docs/zh-CN/spec/03-runtime/23-session-state-tree.md"),
  ...localeNames.map((locale) => readLocale(locale)),
]);

const DEFAULT_WEB_ACCESS = {
  enabled: false,
  port: 8378,
  lan: false,
  stunUrls: [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
  ],
};

test("web access settings default off on loopback with port 8378", () => {
  assert.equal(shared.DEFAULT_WEB_ACCESS_PORT, 8378);
  assert.deepEqual(shared.DEFAULT_WEB_ACCESS_SETTINGS, DEFAULT_WEB_ACCESS);
  assert.deepEqual(shared.normalizeWebAccessSettings(undefined), DEFAULT_WEB_ACCESS);
  assert.deepEqual(shared.normalizeWebAccessSettings({ enabled: true }), {
    ...DEFAULT_WEB_ACCESS,
    enabled: true,
  });
  assert.deepEqual(
    shared.validateWebAccessSettings(undefined),
    {
      ok: true,
      value: DEFAULT_WEB_ACCESS,
    },
  );
  assert.deepEqual(
    shared.validateWebAccessSettings({ enabled: true, port: 9000, lan: true }),
    {
      ok: true,
      value: { ...DEFAULT_WEB_ACCESS, enabled: true, port: 9000, lan: true },
    },
  );
  for (const invalid of [
    { enabled: "yes" },
    { lan: 1 },
    { port: 0 },
    { port: 65536 },
    { port: 80.5 },
    { port: "8378" },
  ]) {
    assert.equal(shared.validateWebAccessSettings(invalid).ok, false);
  }
  assert.equal(shared.validateWebAccessSettings(null).ok, true);
  assert.equal(shared.validateWebAccessSettings("off").ok, false);
});

test("renderer and main normalize defaults and reject invalid web access writes", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const displayed = renderer.normalizeSettings({
      defaultMode: "agent",
      theme: "light",
    });
    assert.deepEqual(displayed.webAccess, DEFAULT_WEB_ACCESS);
    assert.deepEqual(main.normalizeSettings({}).webAccess, DEFAULT_WEB_ACCESS);

    const written = renderer.validateSettingsWrite({
      ...displayed,
      webAccess: { enabled: true, port: 9123, lan: true },
    });
    assert.deepEqual(written.webAccess, {
      enabled: true,
      port: 9123,
      lan: true,
      stunUrls: DEFAULT_WEB_ACCESS.stunUrls,
    });
    const mainWritten = main.validateSettingsWrite({
      webAccess: { enabled: true, port: 9123 },
    });
    assert.deepEqual(mainWritten.webAccess, {
      enabled: true,
      port: 9123,
      lan: false,
      stunUrls: DEFAULT_WEB_ACCESS.stunUrls,
    });

    for (const invalid of [
      { enabled: true, port: 0, lan: false },
      { enabled: true, port: 70000, lan: false },
      { enabled: true, port: 9000.5, lan: false },
      { enabled: true, port: 9000, lan: "yes" },
    ]) {
      assert.throws(
        () =>
          renderer.validateSettingsWrite({
            ...displayed,
            webAccess: invalid,
          }),
        /webAccess/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ webAccess: invalid }),
        /webAccess/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings UI, IPC channels, and main lifecycle wire web access", () => {
  assert.match(protocolSource, /webAccessStatus: "pi-desktop\/web-access\/status"/);
  assert.match(
    protocolSource,
    /webAccessRotateToken: "pi-desktop\/web-access\/rotateToken"/,
  );
  assert.match(protocolSource, /webAccessCopyLink: "pi-desktop\/web-access\/copyLink"/);
  assert.match(apiSource, /getWebAccessStatus: \(\) =>/);
  assert.match(apiSource, /rotateWebAccessToken: \(\) =>/);
  assert.match(apiSource, /copyWebAccessLink: \(\) =>/);
  assert.match(apiSource, /webAccess: normalizeWebAccessSettings/);
  assert.match(apiSource, /validateWebAccessSettings/);
  assert.match(providerCatalogSource, /normalizeWebAccessSettings/);
  assert.match(providerCatalogSource, /validateWebAccessSettings/);

  assert.match(
    settingsPageSource,
    /<WebAccessSettingsSection[\s\S]*?settings=\{settings\}[\s\S]*?saveSettings=\{saveSettings\}/,
  );
  assert.match(webAccessSectionSource, /api\.getWebAccessStatus\(\)/);
  assert.match(webAccessSectionSource, /api\.rotateWebAccessToken\(\)/);
  assert.match(webAccessSectionSource, /api\.copyWebAccessLink\(\)/);
  assert.match(webAccessSectionSource, /settings\.webAccess\.rotate/);
  assert.match(webAccessSectionSource, /settings\.webAccess\.lan/);
  assert.match(webAccessSectionSource, /inputMode="numeric"/);
  assert.match(settingsSearchSource, /settings\.webAccess\.title/);
  assert.match(settingsSearchSource, /settings\.webAccess\.rotate/);

  assert.match(settingsIpcSource, /applyWebAccessSettings/);
  assert.match(settingsIpcSource, /applyWebAccessSettings\?\.\(prospectiveSettings\)/);
  assert.match(registerSource, /registerWebAccessIpc/);
  assert.match(mainIndexSource, /new WebAccessManager/);
  assert.match(
    mainIndexSource,
    /applyWebAccessSettings: \(settings\) => webAccess\.applySettings\(settings\)/,
  );
  assert.match(mainIndexSource, /webAccess,/);
  assert.match(startupSource, /applyWebAccessSettings\(stored\)/);
  assert.match(shutdownSource, /webAccess\?\.stop\(\)/);
  assert.match(desktopPackage, /"from": "resources\/web-access"/);
});

test("web access server enforces token auth, loopback default, limits, and no-store", () => {
  assert.match(serverSource, /WEB_ACCESS_DEFAULT_HOST = "127\.0\.0\.1"/);
  assert.match(serverSource, /WEB_ACCESS_LAN_HOST = "0\.0\.0\.0"/);
  assert.match(serverSource, /MAX_WEB_ACCESS_BODY_BYTES = 64 \* 1024/);
  assert.match(serverSource, /"Cache-Control": "no-store"/);
  assert.match(serverSource, /401, "UNAUTHORIZED", "unauthorized"/);
  assert.match(serverSource, /Set-Cookie/);
  assert.match(serverSource, /HttpOnly; SameSite=Strict/);
  assert.match(serverSource, /Content-Type must be application\/json/);
  assert.match(serverSource, /session\.states\.switch/);
  assert.match(serverSource, /session\.states\.fork/);
  assert.match(serverSource, /session\.rename/);
  assert.match(serverSource, /session\.list/);
  assert.match(tokenStoreSource, /randomBytes\(WEB_ACCESS_TOKEN_BYTES\)/);
  assert.match(tokenStoreSource, /WEB_ACCESS_TOKEN_BYTES = 32/);
  assert.match(tokenStoreSource, /timingSafeEqual/);
  assert.match(tokenStoreSource, /mode: 0o600/);
  assert.match(tokenStoreSource, /web-access\.json|WEB_ACCESS_TOKEN_FILE = "web-access\.json"/);
  assert.match(managerSource, /Port \$\{port\} is already in use\./);
  assert.match(managerSource, /EADDRINUSE/);
  assert.match(managerSource, /WEB_ACCESS_DEFAULT_HOST/);
  assert.match(managerSource, /WEB_ACCESS_LAN_HOST/);
  assert.doesNotMatch(serverSource, /console\.log/);
  assert.doesNotMatch(tokenStoreSource, /console\.log/);
});

test("web access settings copy exists in every locale and docs describe the boundary", () => {
  for (const [index, locale] of localeNames.entries()) {
    const source = localeSources[index];
    assert.match(source, /webAccess: \{/, `${locale}: webAccess`);
    for (const key of [
      "title",
      "description",
      "enable",
      "enableDesc",
      "port",
      "portDesc",
      "portInvalid",
      "lan",
      "lanDesc",
      "status",
      "running",
      "stopped",
      "startError",
      "copyLink",
      "copied",
      "copyFailed",
      "rotate",
      "rotating",
      "rotated",
      "rotateFailed",
      "saveError",
      "tokenHint",
    ]) {
      assert.match(source, new RegExp(`${key}:`), `${locale}: ${key}`);
    }
    assert.match(source, /Running at \{\{url\}\}|正在运行：\{\{url\}\}|正在執行：\{\{url\}\}|Läuft unter \{\{url\}\}|En ejecución en \{\{url\}\}|En cours sur \{\{url\}\}|에서 실행 중|Em execução em \{\{url\}\}|adresinde çalışıyor/, `${locale}: {{url}}`);
    assert.match(source, /\{\{error\}\}/, `${locale}: {{error}}`);
  }
  assert.match(
    localeSources[0],
    /web-access\.json/,
  );
  assert.match(
    localeSources[1],
    /web-access\.json/,
  );

  for (const docs of [stateTreeDocs, stateTreeDocsZh]) {
    assert.match(docs, /2\.9/);
    assert.match(docs, /webAccess\.enabled/);
    assert.match(docs, /8378/);
    assert.match(docs, /127\.0\.0\.1/);
    assert.match(docs, /0\.0\.0\.0/);
    assert.match(docs, /web-access\.json/);
    assert.match(docs, /\/api\/states\/(switch|fork)|switch.*fork/i);
    assert.match(docs, /64 KiB/);
    assert.match(docs, /Cache-Control: no-store/);
  }
  assert.match(stateTreeDocs, /trusted LAN or behind a\s+tunnel/);
  assert.match(stateTreeDocsZh, /可信局域网/);
  for (const docs of [securityDocs, securityDocsZh]) {
    assert.match(docs, /2\.9|web-access\.json/);
    assert.match(docs, /8\.1/);
    assert.match(docs, /127\.0\.0\.1/);
    assert.match(docs, /0\.0\.0\.0/);
    assert.match(docs, /64 KiB/);
  }
  assert.match(securityDocs, /trusted LAN or a tunnel/);
  assert.match(securityDocsZh, /可信局域网或隧道/);
});
