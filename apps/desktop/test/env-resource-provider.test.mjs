import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
const exampleDir = join(repoRoot, "examples/plugins/env-resource-provider");
const hostEntry = join(here, "../electron/main/plugin-host-process.mjs");

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

test("env-resource-provider exposes session_env list/set/unset and commands", { timeout: 15_000 }, async (t) => {
  const providerKey = "plugin:demo.env-resource:env";
  let overlay = [];
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess: forkPluginProcess,
    getLocale: () => "en",
    stateResources: {
      getEnvironment: async ({ sessionId }) => {
        calls.push(["get", sessionId]);
        return {
          sessionId,
          providers: overlay.length
            ? [{ providerKey, pluginId: "demo.env-resource", providerId: "env", entries: overlay.map((entry) => ({ ...entry })) }]
            : [],
          environment: [],
        };
      },
      setEnvironment: async (input) => {
        calls.push(["set", input.sessionId, input.pluginId, input.providerId, input.entries]);
        overlay = input.entries.map((entry) => ({ ...entry }));
        return { ok: true, count: overlay.length };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  await runtime.loadFromPath(exampleDir, ["state.resourceProvider", "agent.tool.register", "ui.view"]);
  const tool = runtime.getTools().find((entry) => entry.name === "session_env");
  assert.ok(tool, "session_env tool should be registered");
  assert.deepEqual(tool.planSafeActions, ["list"]);

  // list never returns values.
  const listed = await tool.execute({ action: "list" }, { sessionId: "session-1" });
  assert.deepEqual(listed, { ok: true, action: "list", entries: [] });

  const set = await tool.execute(
    { action: "set", name: "APP_MODE", value: "secret-value" },
    { sessionId: "session-1" },
  );
  assert.deepEqual(set, { ok: true, action: "set", names: ["APP_MODE"] });
  assert.deepEqual(overlay, [{ name: "APP_MODE", value: "secret-value" }]);

  const afterSet = await tool.execute({ action: "list" }, { sessionId: "session-1" });
  assert.deepEqual(afterSet, {
    ok: true,
    action: "list",
    entries: [{ name: "APP_MODE", status: "set" }],
  });
  assert.equal(JSON.stringify(afterSet).includes("secret-value"), false);

  // set merges with existing entries.
  const secondSet = await tool.execute(
    { action: "set", name: "DEBUG", value: "1" },
    { sessionId: "session-1" },
  );
  assert.deepEqual(secondSet, { ok: true, action: "set", names: ["APP_MODE", "DEBUG"] });
  assert.deepEqual(overlay, [
    { name: "APP_MODE", value: "secret-value" },
    { name: "DEBUG", value: "1" },
  ]);

  // unset writes an explicit null removal marker, including for a name not seen before.
  const unset = await tool.execute({ action: "unset", name: "APP_MODE" }, { sessionId: "session-1" });
  assert.deepEqual(unset, { ok: true, action: "unset", names: ["APP_MODE", "DEBUG"] });
  assert.deepEqual(overlay, [
    { name: "APP_MODE", value: null },
    { name: "DEBUG", value: "1" },
  ]);
  const unsetNew = await tool.execute({ action: "unset", name: "NEVER_SET" }, { sessionId: "session-1" });
  assert.deepEqual(unsetNew, { ok: true, action: "unset", names: ["APP_MODE", "DEBUG", "NEVER_SET"] });
  assert.deepEqual(overlay.find((entry) => entry.name === "NEVER_SET"), {
    name: "NEVER_SET",
    value: null,
  });
  const afterUnset = await tool.execute({ action: "list" }, { sessionId: "session-1" });
  assert.deepEqual(afterUnset.entries, [
    { name: "APP_MODE", status: "unset" },
    { name: "DEBUG", status: "set" },
    { name: "NEVER_SET", status: "unset" },
  ]);
  assert.equal(JSON.stringify(afterUnset).includes("secret-value"), false);

  // Missing session context and invalid actions fail clearly.
  const noSession = await tool.execute({ action: "list" }, {});
  assert.equal(noSession.ok, false);
  assert.match(noSession.error, /sessionId/);
  const badAction = await tool.execute({ action: "delete" }, { sessionId: "session-1" });
  assert.equal(badAction.ok, false);
  assert.match(badAction.error, /list, set, or unset/);
  const badValue = await tool.execute({ action: "set", name: "APP_MODE" }, { sessionId: "session-1" });
  assert.equal(badValue.ok, false);
  assert.match(badValue.error, /string value/);

  // Commands use the last session context remembered by the host.
  runtime.drainToasts();
  const show = runtime.getCommands().find((entry) => entry.id === "env.show");
  assert.ok(show, "env.show command should be registered");
  await show.run();
  assert.match(runtime.drainToasts().at(-1) ?? "", /APP_MODE/);
  assert.equal(calls.some((entry) => entry[0] === "get" && entry[1] === "session-1"), true);

  const clear = runtime.getCommands().find((entry) => entry.id === "env.clear");
  assert.ok(clear, "env.clear command should be registered");
  await clear.run();
  assert.deepEqual(overlay, []);
  assert.match(runtime.drainToasts().at(-1) ?? "", /cleared/i);
});

test("env-panel view lists masked overlay entries and drives setEnvironment", async () => {
  const manifest = JSON.parse(await readFile(join(exampleDir, "manifest.json"), "utf8"));
  const view = manifest.contributes.views.find((entry) => entry.id === "env-panel");
  assert.ok(view, "env-panel view should be declared");
  const htmlPath = join(exampleDir, view.entry);
  const html = await readFile(htmlPath, "utf8");
  assert.match(html, /stateResources\.getEnvironment/);
  assert.match(html, /stateResources\.setEnvironment/);
  assert.match(html, /const MASK = "••••••"/);
  assert.match(html, /dataset\.masked/);
  assert.match(html, /revealed = new Set\(\)/);
  assert.match(html, /id="clear"/);
  assert.match(html, /id="refresh"/);
  assert.match(html, /t\("remove"\)/);
  assert.match(html, /providerId/);
  assert.match(html, /unset|set/);
  assert.match(html, /appearance:changed/);
  assert.doesNotMatch(html, /console\.(log|info|debug|warn|error)/);
});
