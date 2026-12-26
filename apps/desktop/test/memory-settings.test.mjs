import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const shared = await import("../../../packages/shared/src/memory.ts");
const protocol = await import("../../../packages/shared/src/protocol.ts");
const IPC = protocol.IPC;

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
  modelSource,
  settingsSearchSource,
  protocolSource,
  apiSource,
  providerCatalogSource,
  memoryIpcSource,
  registerSource,
  sidecarSource,
  hostSidecarSource,
  runtimeSource,
  ...localeSources
] = await Promise.all([
  read("../src/features/settings/SettingsPage.tsx"),
  read("../src/components/settings/MemorySettingsSection.tsx"),
  read("../src/components/settings/memory-settings-model.ts"),
  read("../src/lib/settings-search.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  read("../electron/main/runtime/provider-catalog.ts"),
  read("../electron/main/ipc/memory-ipc.ts"),
  read("../electron/main/ipc/register.ts"),
  read("../../../packages/agent-runtime/src/sidecar.ts"),
  read("../../../packages/host-runtime/src/agent-sidecar.ts"),
  read("../../../packages/agent-runtime/src/runtime.ts"),
  ...localeNames.map((locale) =>
    read(`../../../packages/i18n/src/locales/${locale}/index.ts`),
  ),
]);

const renderer = await import("../src/lib/api.ts");
const model = await import("../src/components/settings/memory-settings-model.ts");
const { createProviderCatalogRuntime } = await import(
  "../electron/main/runtime/provider-catalog.ts"
);
const main = createProviderCatalogRuntime({
  getHost: () => null,
  modelsDevCatalog: {},
});

test("memory settings default enabled and validate at both boundaries", () => {
  assert.deepEqual(shared.DEFAULT_MEMORY_SETTINGS, { enabled: true });
  assert.deepEqual(shared.normalizeMemorySettings(undefined), { enabled: true });
  assert.deepEqual(shared.normalizeMemorySettings({ enabled: false }), {
    enabled: false,
  });
  assert.equal(shared.validateMemorySettings({ enabled: "no" }).ok, false);

  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32", invoke: async () => ({ ok: true, data: {} }) } };
  try {
    const displayed = renderer.normalizeSettings({
      defaultMode: "agent",
      theme: "dark",
    });
    assert.deepEqual(displayed.memory, { enabled: true });
    assert.deepEqual(main.normalizeSettings({}).memory, { enabled: true });
    assert.deepEqual(
      main.normalizeSettings({ memory: { enabled: false } }).memory,
      { enabled: false },
    );
    assert.deepEqual(
      renderer.validateSettingsWrite({ ...displayed, memory: { enabled: false } }).memory,
      { enabled: false },
    );
    for (const invalid of ["no", 1, [], { enabled: "no" }, { enabled: 0 }]) {
      assert.throws(
        () => renderer.validateSettingsWrite({ ...displayed, memory: invalid }),
        /memory/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ memory: invalid }),
        /memory/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings memory card lists, adds, edits, pins, and deletes through JS calls", async () => {
  const initial = [
    {
      id: "mem_global",
      scope: "global",
      projectKey: null,
      sessionId: null,
      kind: "fact",
      text: "Global fact",
      createdAt: 1,
      updatedAt: 10,
      lastUsedAt: null,
      source: "agent",
      pinned: false,
    },
    {
      id: "mem_project",
      scope: "project",
      projectKey: "/tmp/demo",
      sessionId: null,
      kind: "preference",
      text: "Project preference",
      createdAt: 2,
      updatedAt: 20,
      lastUsedAt: null,
      source: "user",
      pinned: true,
    },
  ];
  let entries = initial.map((entry) => ({ ...entry }));
  const calls = [];
  const previousWindow = globalThis.window;
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      async invoke(channel, ...args) {
        const input = args[0] ?? {};
        calls.push({ channel, input });
        switch (channel) {
          case IPC.invoke.memoryList: {
            const matched = entries.filter((entry) => {
              if (input.scope && entry.scope !== input.scope) return false;
              if (input.projectPath && entry.projectKey !== input.projectPath) return false;
              return true;
            });
            return { ok: true, data: { entries: matched } };
          }
          case IPC.invoke.memorySave: {
            const entry = {
              id: "mem_new",
              scope: input.scope ?? "global",
              projectKey: input.scope === "project" ? input.projectPath ?? null : null,
              sessionId: null,
              kind: input.kind ?? "fact",
              text: input.text.trim(),
              createdAt: 30,
              updatedAt: 30,
              lastUsedAt: null,
              source: "user",
              pinned: input.pinned === true,
            };
            entries.push(entry);
            return { ok: true, data: { entry, deduplicated: false } };
          }
          case IPC.invoke.memoryUpdate: {
            const index = entries.findIndex((entry) => entry.id === input.id);
            if (index < 0) {
              return {
                ok: false,
                error: { code: "NOT_FOUND", message: "memory entry not found" },
              };
            }
            const next = {
              ...entries[index],
              ...(input.text !== undefined ? { text: input.text.trim() } : {}),
              ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
              updatedAt: entries[index].updatedAt + 1,
            };
            entries[index] = next;
            return { ok: true, data: { entry: next } };
          }
          case IPC.invoke.memoryDelete: {
            const index = entries.findIndex((entry) => entry.id === input.id);
            if (index < 0) {
              return {
                ok: false,
                error: { code: "NOT_FOUND", message: "memory entry not found" },
              };
            }
            entries.splice(index, 1);
            return { ok: true, data: { ok: true, id: input.id } };
          }
          default:
            throw new Error(`Unexpected fixture IPC: ${channel}`);
        }
      },
    },
  };
  try {
    const loaded = await model.loadMemoryGroups("/tmp/demo");
    assert.equal(loaded.global.length, 1);
    assert.equal(loaded.project.length, 1);
    assert.deepEqual(
      calls.slice(0, 2).map((call) => call.channel),
      [IPC.invoke.memoryList, IPC.invoke.memoryList],
    );
    assert.deepEqual(calls[0].input, { scope: "global" });
    assert.deepEqual(calls[1].input, {
      scope: "project",
      projectPath: "/tmp/demo",
    });

    const created = await model.addMemoryEntry("/tmp/demo", {
      text: "  Prefer tiny commits  ",
      kind: "convention",
      scope: "project",
      pinned: true,
    });
    assert.equal(created.id, "mem_new");
    assert.equal(created.text, "Prefer tiny commits");
    assert.deepEqual(calls.at(-1), {
      channel: IPC.invoke.memorySave,
      input: {
        text: "Prefer tiny commits",
        kind: "convention",
        scope: "project",
        projectPath: "/tmp/demo",
        pinned: true,
      },
    });
    const withCreated = model.upsertMemoryEntry(loaded, created);
    assert.equal(withCreated.project[0].id, "mem_new");

    const edited = await model.editMemoryEntry(created.id, "  Prefer small commits ");
    assert.equal(edited.text, "Prefer small commits");
    assert.deepEqual(calls.at(-1), {
      channel: IPC.invoke.memoryUpdate,
      input: { id: "mem_new", text: "Prefer small commits" },
    });

    const pinned = await model.setMemoryPinned(created.id, false);
    assert.equal(pinned.pinned, false);
    assert.deepEqual(calls.at(-1), {
      channel: IPC.invoke.memoryUpdate,
      input: { id: "mem_new", pinned: false },
    });

    const removedId = await model.deleteMemoryEntry(created.id);
    assert.equal(removedId, "mem_new");
    assert.deepEqual(calls.at(-1), {
      channel: IPC.invoke.memoryDelete,
      input: { id: "mem_new" },
    });
    assert.equal(
      model.removeMemoryEntry(withCreated, created.id).project.some(
        (entry) => entry.id === created.id,
      ),
      false,
    );
    // Loading without a project skips the project query.
    calls.length = 0;
    const temporary = await model.loadMemoryGroups(null);
    assert.equal(temporary.project.length, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      channel: IPC.invoke.memoryList,
      input: { scope: "global" },
    });
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings memory card wires IPC, runtime injection, and main validation", () => {
  assert.match(sectionSource, /MemorySettingsSection/);
  assert.match(sectionSource, /loadMemoryGroups/);
  assert.match(sectionSource, /editMemoryEntry/);
  assert.match(sectionSource, /setMemoryPinned/);
  assert.match(sectionSource, /deleteMemoryEntry/);
  assert.match(sectionSource, /settings\.memory\.title/);
  assert.match(sectionSource, /settings\.memory\.enable/);
  assert.match(sectionSource, /settings\.memory\.newTitle/);
  assert.match(modelSource, /api\.listMemory/);
  assert.match(modelSource, /api\.saveMemory/);
  assert.match(modelSource, /api\.updateMemory/);
  assert.match(modelSource, /api\.deleteMemory/);
  assert.match(settingsPageSource, /<MemorySettingsSection[\s\S]*?settings=\{settings\}[\s\S]*?saveSettings=\{saveSettings\}/);
  assert.match(settingsSearchSource, /settings\.memory\.title/);
  assert.match(protocolSource, /memoryList: "pi-desktop\/memory\/list"/);
  assert.match(protocolSource, /memoryUpdate: "pi-desktop\/memory\/update"/);
  assert.match(protocolSource, /memoryDelete: "pi-desktop\/memory\/delete"/);
  assert.match(apiSource, /listMemory:/);
  assert.match(apiSource, /saveMemory:/);
  assert.match(apiSource, /updateMemory:/);
  assert.match(apiSource, /deleteMemory:/);
  assert.match(apiSource, /normalizeMemorySettings/);
  assert.match(apiSource, /validateMemorySettings/);
  assert.match(providerCatalogSource, /normalizeMemorySettings/);
  assert.match(providerCatalogSource, /validateMemorySettings/);
  assert.match(memoryIpcSource, /memory\.list/);
  assert.match(memoryIpcSource, /memory\.save/);
  assert.match(memoryIpcSource, /memory\.update/);
  assert.match(memoryIpcSource, /memory\.delete/);
  assert.match(registerSource, /registerMemoryIpc/);
  assert.match(hostSidecarSource, /"memory\.prompt"/);
  assert.match(sidecarSource, /memory\.prompt/);
  assert.match(sidecarSource, /setLongTermMemoryPrompt/);
  assert.match(runtimeSource, /longTermMemoryPrompt/);
});

test("memory card renders its toggle, groups, and new-memory form", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createInstance } = await import("i18next");
  const { I18nextProvider } = await import("react-i18next");
  const { catalogs } = await import("@pi-desktop/i18n");
  const { createServer } = await import("vite");
  const { fileURLToPath } = await import("node:url");
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { MemorySettingsSection } = await server.ssrLoadModule(
      "/src/components/settings/MemorySettingsSection.tsx",
    );
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(MemorySettingsSection, {
          settings: { memory: { enabled: true } },
          saveSettings: async () => {},
        }),
      ),
    );
    assert.match(html, /Long-term memory saved by the agent/);
    assert.match(html, /Enable long-term memory/);
    assert.match(html, /settings-memory-groups/);
    assert.match(html, /data-memory-group="global"/);
    assert.match(html, /data-memory-group="project"/);
    assert.match(html, /Loading memories/);
    assert.match(html, /Open a project to view or add project memories/);
    assert.match(html, /New memory/);
    assert.match(html, /Add memory/);
  } finally {
    await server.close();
  }
});

test("memory settings copy exists in all nine locales", () => {
  const keys = [
    "title",
    "description",
    "enable",
    "enableDesc",
    "globalGroup",
    "projectGroup",
    "noProject",
    "emptyGlobal",
    "emptyProject",
    "loading",
    "loadError",
    "saveError",
    "deleteError",
    "updateError",
    "newTitle",
    "newPlaceholder",
    "add",
    "scope",
    "scopeGlobal",
    "scopeProject",
    "kind",
    "kinds",
    "pinned",
    "pin",
    "unpin",
    "edit",
    "save",
    "cancel",
    "delete",
    "sourceAgent",
    "sourceUser",
    "sourceUnknown",
    "textRequired",
  ];
  for (const [index, locale] of localeNames.entries()) {
    const source = localeSources[index];
    assert.match(source, /memory: \{/, `${locale}: memory`);
    for (const key of keys) {
      assert.match(source, new RegExp(`["']?${key}["']?:`), `${locale}: ${key}`);
    }
    const title = source.match(/memory: \{[\s\S]*?title: "([^"]+)"/)?.[1];
    assert.ok(title, `${locale}: title`);
    if (locale !== "en") assert.notEqual(title, "Memory", `${locale}: localized title`);
  }
});
