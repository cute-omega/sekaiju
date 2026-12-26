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
const localeSources = await Promise.all(
  localeNames.map((locale) =>
    read(`../../../packages/i18n/src/locales/${locale}/index.ts`),
  ),
);
const [
  protocolSource,
  apiSource,
  providerCatalogSource,
  sectionSource,
  settingsSearchSource,
  stateTreeDocs,
  stateTreeDocsZh,
  securityDocs,
  securityDocsZh,
  workerReadme,
  wranglerToml,
  workerPackage,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  read("../electron/main/runtime/provider-catalog.ts"),
  read("../src/components/settings/WebAccessSettingsSection.tsx"),
  read("../src/lib/settings-search.ts"),
  read("../../../docs/spec/03-runtime/23-session-state-tree.md"),
  read("../../../docs/zh-CN/spec/03-runtime/23-session-state-tree.md"),
  read("../../../docs/spec/05-security/01-security.md"),
  read("../../../docs/zh-CN/spec/05-security/01-security.md"),
  read("../../../workers/web-access-relay/README.md"),
  read("../../../workers/web-access-relay/wrangler.toml"),
  read("../../../workers/web-access-relay/package.json"),
]);

test("relay URL settings default empty and validate TLS unless loopback", () => {
  assert.equal("relayUrl" in shared.normalizeWebAccessSettings({}), false);
  assert.deepEqual(
    shared.normalizeRelayUrl(undefined),
    { ok: true, value: "" },
  );
  assert.deepEqual(shared.normalizeRelayUrl("  "), { ok: true, value: "" });
  assert.deepEqual(
    shared.normalizeRelayUrl("https://Relay.Example.test/"),
    { ok: true, value: "https://relay.example.test" },
  );
  assert.deepEqual(
    shared.normalizeRelayUrl("wss://relay.example.test"),
    { ok: true, value: "wss://relay.example.test" },
  );
  assert.deepEqual(
    shared.normalizeRelayUrl("http://127.0.0.1:8787"),
    { ok: true, value: "http://127.0.0.1:8787" },
  );
  assert.deepEqual(
    shared.normalizeRelayUrl("ws://localhost:8787"),
    { ok: true, value: "ws://localhost:8787" },
  );
  for (const invalid of [
    42,
    "not a url",
    "ftp://relay.example.test",
    "http://relay.example.test",
    "ws://relay.example.test",
    "https://relay.example.test/path",
    "https://relay.example.test/?query=1",
    "https://relay.example.test/#hash",
    "https://user:pass@relay.example.test",
  ]) {
    assert.equal(shared.normalizeRelayUrl(invalid).ok, false, String(invalid));
  }
  assert.deepEqual(
    shared.normalizeWebAccessSettings({
      enabled: true,
      relayUrl: "https://relay.example.test/",
    }),
    {
      enabled: true,
      port: 8378,
      lan: false,
      relayUrl: "https://relay.example.test",
      stunUrls: [
        "stun:stun.cloudflare.com:3478",
        "stun:stun.l.google.com:19302",
      ],
    },
  );
  assert.equal(
    shared.validateWebAccessSettings({ relayUrl: "http://relay.example.test" }).ok,
    false,
  );
  assert.deepEqual(
    shared.validateWebAccessSettings({
      relayUrl: "wss://relay.example.test",
    }),
    {
      ok: true,
      value: {
        enabled: false,
        port: 8378,
        lan: false,
        relayUrl: "wss://relay.example.test",
        stunUrls: [
          "stun:stun.cloudflare.com:3478",
          "stun:stun.l.google.com:19302",
        ],
      },
    },
  );
});

test("renderer and main validate relayUrl on settings writes", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const displayed = renderer.normalizeSettings({
      defaultMode: "agent",
      theme: "light",
      webAccess: { enabled: true, relayUrl: "https://relay.example.test/" },
    });
    assert.equal(displayed.webAccess.relayUrl, "https://relay.example.test");
    assert.equal(
      main.normalizeSettings({
        webAccess: { relayUrl: "https://relay.example.test/" },
      }).webAccess.relayUrl,
      "https://relay.example.test",
    );
    const written = renderer.validateSettingsWrite({
      ...displayed,
      webAccess: {
        enabled: true,
        port: 8378,
        lan: false,
        relayUrl: "https://relay.example.test",
      },
    });
    assert.equal(written.webAccess.relayUrl, "https://relay.example.test");
    const mainWritten = main.validateSettingsWrite({
      webAccess: { relayUrl: "https://relay.example.test" },
    });
    assert.equal(mainWritten.webAccess.relayUrl, "https://relay.example.test");
    for (const invalid of [
      { relayUrl: "http://relay.example.test" },
      { relayUrl: 42 },
      { relayUrl: "https://relay.example.test/extra" },
    ]) {
      assert.throws(
        () =>
          renderer.validateSettingsWrite({
            ...displayed,
            webAccess: { ...displayed.webAccess, ...invalid },
          }),
        /webAccess\.relayUrl/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ webAccess: invalid }),
        /webAccess\.relayUrl/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("relay IPC, settings UI, locale copy, and docs cover Stage 8b", () => {
  assert.match(
    protocolSource,
    /webAccessRelayRegenerateCode: "pi-desktop\/web-access\/relay\/regenerateCode"/,
  );
  assert.match(
    protocolSource,
    /webAccessRelayRevokeClients: "pi-desktop\/web-access\/relay\/revokeClients"/,
  );
  assert.match(apiSource, /regenerateWebAccessPairingCode: \(\) =>/);
  assert.match(apiSource, /revokeWebAccessRelayClients: \(\) =>/);
  assert.match(providerCatalogSource, /normalizeWebAccessSettings/);

  assert.match(sectionSource, /settings\.webAccess\.relayUrl/);
  assert.match(sectionSource, /settings\.webAccess\.relayStatus/);
  assert.match(sectionSource, /settings\.webAccess\.pairingCode/);
  assert.match(sectionSource, /formatPairingCode/);
  assert.match(sectionSource, /api\.regenerateWebAccessPairingCode\(\)/);
  assert.match(sectionSource, /api\.revokeWebAccessRelayClients\(\)/);
  assert.match(sectionSource, /setInterval/);
  assert.match(settingsSearchSource, /settings\.webAccess\.relayUrl/);
  assert.match(settingsSearchSource, /settings\.webAccess\.pairingCode/);

  const newKeys = [
    "relayUrl",
    "relayUrlDesc",
    "relayUrlPlaceholder",
    "relayUrlInvalid",
    "relayStatus",
    "relayDisabled",
    "relayConnecting",
    "relayConnected",
    "relayDisconnected",
    "relayError",
    "pairingCode",
    "pairingCodeDesc",
    "pairingCodeNone",
    "pairingCodeExpires",
    "pairingCodeExpired",
    "regeneratePairingCode",
    "regeneratingPairingCode",
    "revokeAllClients",
    "revokingClients",
    "pairingRegenerated",
    "clientsRevoked",
    "relayActionFailed",
  ];
  for (const [index, locale] of localeNames.entries()) {
    const source = localeSources[index];
    for (const key of newKeys) {
      assert.match(source, new RegExp(`${key}:`), `${locale}: ${key}`);
    }
    assert.match(source, /\{\{error\}\}/, `${locale}: {{error}}`);
    assert.match(source, /\{\{time\}\}/, `${locale}: {{time}}`);
  }

  for (const docs of [stateTreeDocs, stateTreeDocsZh]) {
    assert.match(docs, /LAN/);
    assert.match(docs, /P2P/);
    assert.match(docs, /Cloudflare Worker/);
    assert.match(docs, /relayUrl/);
    assert.match(docs, /deviceToken/);
    assert.match(docs, /roomId/);
    assert.match(docs, /web-access-relay\.json/);
    assert.match(docs, /10 分钟|10-minute/);
    assert.match(docs, /256 KiB/);
    assert.match(docs, /30 秒|30 seconds/);
    assert.match(docs, /workers\/web-access-relay/);
  }
  for (const docs of [securityDocs, securityDocsZh]) {
    assert.match(docs, /8\.2/);
    assert.match(docs, /Cloudflare Worker|Worker/);
    assert.match(docs, /Durable\s+Object/);
    assert.match(docs, /deviceToken/);
    assert.match(docs, /256 KiB/);
    assert.match(docs, /P2P/);
    assert.match(docs, /workers\/web-access-relay/);
  }
  assert.match(stateTreeDocs, /does not\s+log frame contents/);
  assert.match(stateTreeDocsZh, /不记录帧内容/);
  assert.match(securityDocs, /Cross-network relay boundary/);
  assert.match(securityDocsZh, /跨网中继边界/);
});

test("worker package config and README document deployment without account secrets", () => {
  assert.match(workerPackage, /"type": "module"/);
  assert.match(workerPackage, /"check:static": "node scripts\/sync-static\.mjs --check"/);
  assert.match(wranglerToml, /name = "pi-desktop-web-access-relay"/);
  assert.match(wranglerToml, /main = "src\/index\.js"/);
  assert.match(wranglerToml, /\[\[durable_objects\.bindings\]\]/);
  assert.match(wranglerToml, /name = "RELAY"/);
  assert.match(wranglerToml, /class_name = "RelayDurableObject"/);
  assert.match(wranglerToml, /\[\[migrations\]\]/);
  assert.match(wranglerToml, /new_sqlite_classes = \["RelayDurableObject"\]/);
  assert.doesNotMatch(wranglerToml, /account_id\s*=/);
  assert.doesNotMatch(wranglerToml, /[a-f0-9]{32}/);

  assert.match(workerReadme, /npx wrangler login/);
  assert.match(workerReadme, /npx wrangler deploy/);
  assert.match(workerReadme, /npx wrangler dev/);
  assert.match(workerReadme, /node scripts\/sync-static\.mjs/);
  assert.match(workerReadme, /node scripts\/sync-static\.mjs --check/);
  assert.match(workerReadme, /node --test/);
  assert.match(workerReadme, /apps\/desktop\/test\/web-access-relay\.test\.mjs/);
  assert.match(workerReadme, /web-access-relay-node\.mjs/);
  assert.match(workerReadme, /does not log frame contents/i);
  assert.doesNotMatch(workerReadme, /account_id\s*=/);
});
