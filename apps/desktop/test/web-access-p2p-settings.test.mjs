import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const shared = await import("../../../packages/shared/src/web-access.ts");
const p2pShared = await import("../../../packages/shared/src/web-access-p2p.ts");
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
  sectionSource,
  settingsSearchSource,
  stateTreeDocs,
  stateTreeDocsZh,
  securityDocs,
  securityDocsZh,
  workerReadme,
  ...localeSources
] = await Promise.all([
  read("../src/components/settings/WebAccessSettingsSection.tsx"),
  read("../src/lib/settings-search.ts"),
  read("../../../docs/spec/03-runtime/23-session-state-tree.md"),
  read("../../../docs/zh-CN/spec/03-runtime/23-session-state-tree.md"),
  read("../../../docs/spec/05-security/01-security.md"),
  read("../../../docs/zh-CN/spec/05-security/01-security.md"),
  read("../../../workers/web-access-relay/README.md"),
  ...localeNames.map((locale) =>
    read(`../../../packages/i18n/src/locales/${locale}/index.ts`),
  ),
]);

test("web access STUN URL settings default to two STUN servers and allow host-only mode", () => {
  assert.deepEqual(shared.DEFAULT_WEB_ACCESS_SETTINGS.stunUrls, [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
  ]);
  assert.deepEqual(shared.normalizeWebAccessSettings({}).stunUrls, [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
  ]);
  assert.deepEqual(
    shared.normalizeWebAccessSettings({ stunUrls: [] }).stunUrls,
    [],
  );
  assert.deepEqual(
    shared.normalizeWebAccessSettings({
      stunUrls: [" stun:stun.example.test:3478 ", "stun:stun.example.test:3478"],
    }).stunUrls,
    ["stun:stun.example.test:3478"],
  );
  assert.deepEqual(
    shared.normalizeWebAccessSettings({ stunUrls: ["turn:turn.example.test"] })
      .stunUrls,
    [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
    ],
  );
  assert.deepEqual(
    shared.validateWebAccessSettings({ stunUrls: [] }),
    {
      ok: true,
      value: {
        enabled: false,
        port: 8378,
        lan: false,
        stunUrls: [],
      },
    },
  );
  assert.deepEqual(
    shared.validateWebAccessSettings({ stunUrls: ["stuns:stun.example.test"] })
      .value.stunUrls,
    ["stuns:stun.example.test"],
  );
  for (const invalid of [
    "stun:stun.example.test",
    { stunUrls: "stun:stun.example.test" },
    { stunUrls: ["turn:turn.example.test"] },
    { stunUrls: ["https://example.test"] },
    { stunUrls: ["stun:"] },
    {
      stunUrls: Array.from(
        { length: 9 },
        (_, index) => `stun:stun${index}.example.test:3478`,
      ),
    },
  ]) {
    assert.equal(shared.validateWebAccessSettings(invalid).ok, false);
  }
  assert.equal(p2pShared.isValidStunUrl("stun:stun.example.test:3478"), true);
  assert.equal(p2pShared.isValidStunUrl("stuns:stun.example.test:5349"), true);
  assert.equal(p2pShared.isValidStunUrl("turn:turn.example.test"), false);
});

test("renderer and main reject malformed STUN lists and keep defaults", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const displayed = renderer.normalizeSettings({
      defaultMode: "agent",
      theme: "light",
    });
    assert.deepEqual(displayed.webAccess.stunUrls, [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
    ]);
    const mainNormalized = main.normalizeSettings({
      webAccess: { stunUrls: [] },
    });
    assert.deepEqual(mainNormalized.webAccess.stunUrls, []);
    const written = renderer.validateSettingsWrite({
      ...displayed,
      webAccess: { ...displayed.webAccess, stunUrls: [] },
    });
    assert.deepEqual(written.webAccess.stunUrls, []);
    for (const invalid of [
      { stunUrls: ["turn:turn.example.test"] },
      { stunUrls: "stun:stun.example.test" },
      { stunUrls: ["stun:"] },
    ]) {
      assert.throws(
        () =>
          renderer.validateSettingsWrite({
            ...displayed,
            webAccess: { ...displayed.webAccess, ...invalid },
          }),
        /webAccess\.stunUrls/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ webAccess: invalid }),
        /webAccess\.stunUrls/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings UI exposes STUN list and P2P counts in every locale", () => {
  assert.match(sectionSource, /settings\.webAccess\.stunUrls/);
  assert.match(sectionSource, /settings\.webAccess\.stunUrlsPlaceholder/);
  assert.match(sectionSource, /settings\.webAccess\.stunUrlsInvalid/);
  assert.match(sectionSource, /settings\.webAccess\.p2pCounts/);
  assert.match(sectionSource, /relay\?\.p2p\?\.connecting/);
  assert.match(sectionSource, /relay\?\.p2p\?\.connected/);
  assert.match(settingsSearchSource, /settings\.webAccess\.stunUrls/);
  for (const [index, locale] of localeNames.entries()) {
    const source = localeSources[index];
    for (const key of [
      "stunUrls",
      "stunUrlsDesc",
      "stunUrlsPlaceholder",
      "stunUrlsInvalid",
      "p2pCounts",
    ]) {
      assert.match(source, new RegExp(`["']?${key}["']?:`), `${locale}: ${key}`);
    }
  }
});

test("P2P documentation covers signaling, DTLS, degradation, and limits", () => {
  assert.match(stateTreeDocs, /P2P/);
  assert.match(stateTreeDocs, /DataChannel/);
  assert.match(stateTreeDocs, /DTLS/);
  assert.match(stateTreeDocs, /TURN/);
  assert.match(stateTreeDocs, /16 KiB/);
  assert.match(stateTreeDocsZh, /P2P/);
  assert.match(securityDocs, /WebRTC/);
  assert.match(securityDocs, /DTLS/);
  assert.match(securityDocsZh, /WebRTC/);
  assert.match(workerReadme, /signal/i);
  assert.match(workerReadme, /16 KiB/);
});
