import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const pageState = await import("../src/features/sandbox/sandbox-page-state.ts");

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const localeNames = ["en", "zh-CN", "zh-TW", "tr", "de", "es", "fr", "ko", "pt-BR"];

const sample = (overrides = {}) => ({
  id: "sb-1",
  name: "Research",
  rootPath: "/data/sandboxes/sb-1",
  createdAt: "2026-12-27T01:00:00.000Z",
  updatedAt: "2026-12-27T01:00:00.000Z",
  ...overrides,
});

test("sandbox page state helpers create, replace, reset, and split rows", () => {
  assert.equal(pageState.nextSandboxName("  Notes  ", 4, "Sandbox {{count}}"), "Notes");
  assert.equal(pageState.nextSandboxName("   ", 4, "Sandbox {{count}}"), "Sandbox 4");
  const original = [sample()];
  const created = pageState.addSandbox(original, sample({ id: "sb-2", name: "Two" }));
  assert.deepEqual(created.map((item) => item.id), ["sb-2", "sb-1"]);
  assert.equal(pageState.addSandbox(created, sample({ name: "Renamed" })).length, 2);
  assert.equal(
    pageState.addSandbox(created, sample({ name: "Renamed" }))[1].name,
    "Renamed",
  );
  const reset = pageState.applyResetResult(created, {
    sandbox: sample({ name: "After reset" }),
    delta: { added: [], modified: [], deleted: ["a"], addedCount: 0, modifiedCount: 0, deletedCount: 1, truncated: false },
  });
  assert.equal(reset.find((item) => item.id === "sb-1").name, "After reset");
  const sections = pageState.sandboxSections([
    sample(),
    sample({ id: "sb-2", archivedAt: "2026-12-27T02:00:00.000Z" }),
  ]);
  assert.deepEqual(sections.active.map((item) => item.id), ["sb-1"]);
  assert.deepEqual(sections.archived.map((item) => item.id), ["sb-2"]);
});

test("sandbox page renders list actions, create form, rename, and two-step reset confirmation", async () => {
  const page = await read("../src/pages/SandboxesPage.tsx");
  const api = await read("../src/lib/api.ts");
  const sidebar = await read("../src/components/Sidebar.tsx");
  const topbar = await read("../src/components/ConversationTopbar.tsx");
  const appState = await read("../src/stores/app-state.ts");
  const appShell = await read("../src/features/app/AppShell.tsx");

  assert.match(api, /listSandboxes:/);
  assert.match(api, /createSandbox:/);
  assert.match(api, /renameSandbox:/);
  assert.match(api, /resetSandbox:/);
  assert.match(api, /archiveSandbox:/);
  assert.match(api, /openSandboxSession:/);
  assert.match(api, /openSandboxBrowser:/);

  for (const action of [
    "sandbox-open-session",
    "sandbox-open-browser",
    "sandbox-rename",
    "sandbox-reset",
    "sandbox-archive",
  ]) {
    assert.match(page, new RegExp(`data-action="${action}"`));
  }
  assert.match(page, /data-sandbox-row=\{sandbox\.id\}/);
  assert.match(page, /sandbox\.createdAt/);
  assert.match(page, /api\.createSandbox/);
  assert.match(page, /nextSandboxName/);
  assert.match(page, /api\.openSandboxSession/);
  assert.match(page, /refreshSessions\(\)/);
  assert.match(page, /selectSession\(result\.session\.id\)/);

  // First reset click only opens the confirmation; the reset API receives
  // confirmed=true only from the explicit second-step action.
  assert.match(page, /data-action="sandbox-reset"[\s\S]*?onClick=\{\(\) => setResetTarget\(sandbox\)\}/);
  const resetApiCalls = page.match(/api\.resetSandbox\(/g) ?? [];
  assert.equal(resetApiCalls.length, 1);
  assert.match(page, /submitReset[\s\S]*?api\.resetSandbox\(resetTarget\.id, true\)/);
  assert.match(page, /data-action="sandbox-reset-confirm"[\s\S]*?onClick=\{\(\) => void submitReset\(\)\}/);

  assert.match(sidebar, /data-nav="sandboxes"/);
  assert.match(sidebar, /setPage\("sandboxes"\)/);
  assert.match(topbar, /activeSession\?\.sandboxId/);
  assert.match(topbar, /t\("sandbox\.sessionBadge"\)/);
  assert.match(appState, /"sandboxes"/);
  assert.match(appShell, /page === "sandboxes"/);
  assert.match(appShell, /<SandboxesPage \/>/);
});

test("all nine locales provide complete sandbox and browser copy", async () => {
  for (const locale of localeNames) {
    const source = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    const quoted = locale === "de" || locale === "es" || locale === "fr";
    const key = (name) => (quoted ? `"${name}"` : name);
    assert.match(source, new RegExp(`  ${key("sandbox")}: \\{`), locale);
    for (const field of [
      "title",
      "description",
      "create",
      "createPlaceholder",
      "defaultName",
      "openSession",
      "openBrowser",
      "reset",
      "resetTitle",
      "resetConfirm",
      "resetWarning",
      "rename",
      "renameTitle",
      "archive",
      "archived",
      "emptyTitle",
      "emptyBody",
      "createdAt",
      "sessionBadge",
    ]) {
      assert.match(source, new RegExp(`${key(field)}: "[^"]+"`), `${locale}: sandbox.${field}`);
    }
    for (const field of ["title", "back", "forward", "reload", "address", "loadError"]) {
      assert.match(source, new RegExp(`${key(field)}: "[^"]+"`), `${locale}: sandbox.browser.${field}`);
    }
  }
});

test("shared browser window wiring keeps one persistent partition and both control paths", async () => {
  const [manager, shared, hostRuntime, index, ipc] = await Promise.all([
    read("../electron/main/sandbox-browser.ts"),
    read("../../../packages/shared/src/types/sandbox.ts"),
    read("../electron/main/runtime/host.ts"),
    read("../electron/main/index.ts"),
    read("../electron/main/ipc/sandbox-ipc.ts"),
  ]);
  assert.match(shared, /SANDBOX_BROWSER_PARTITION = "persist:sandbox-browser"/);
  assert.match(shared, /SANDBOX_BROWSER_TOOLBAR_HEIGHT = 52/);
  assert.match(manager, /new Map<string, BrowserEntry>\(\)/);
  assert.match(manager, /partition: SANDBOX_BROWSER_PARTITION/);
  assert.match(manager, /y: SANDBOX_BROWSER_TOOLBAR_HEIGHT/);
  assert.match(manager, /sandbox-browser/);
  assert.match(manager, /IPC\.event\.sandboxBrowserState/);
  assert.match(manager, /did-navigate/);
  assert.match(manager, /did-navigate-in-page/);
  assert.match(hostRuntime, /method === "browser\.execute"/);
  assert.match(hostRuntime, /method === "browser\.abort"/);
  assert.match(hostRuntime, /"browser\.resolveExecution"/);
  assert.match(index, /new SandboxBrowserManager/);
  assert.match(index, /sandboxBrowser\.disposeAll\(\)/);
  assert.match(ipc, /registerSandboxIpc/);
  assert.match(ipc, /sandboxBrowserNavigate/);
  assert.match(ipc, /sandboxBrowserAction/);
});

test("agent runtime registers Browser only for sandbox sessions", async () => {
  const runtime = await read("../../../packages/agent-runtime/src/runtime.ts");
  const sidecar = await read("../../../packages/agent-runtime/src/sidecar.ts");
  const launch = await read("../electron/main/runtime/session-launch.ts");
  assert.match(runtime, /\.\.\.\(this\.sandboxId \? \["Browser"\] : \[\]\)/);
  assert.match(runtime, /case "Browser":/);
  assert.match(runtime, /sanitizeBrowserTranscriptArgs/);
  assert.match(sidecar, /sandboxId\?: string/);
  assert.match(launch, /"sandbox\.location"/);
  assert.match(launch, /\.\.\.\(sandboxId \? \{ sandboxId \} : \{\}\)/);
});
