import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createHostRuntime } = await import("../electron/main/runtime/host.ts");

const hostProcessEntry = join(here, "../electron/main/plugin-host-process.mjs");

/** Real plugin host process, forked instead of Electron's utilityProcess. */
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

async function writeProviderPlugin(root, { capabilities = ["capture", "diff", "restore"], register } = {}) {
  await mkdir(root, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    id: "demo.provider",
    name: "Provider Demo",
    version: "0.1.0",
    main: "main.js",
    permissions: ["state.resourceProvider"],
    contributes: {
      stateResourceProviders: [
        { id: "notes", title: "Notes store", capabilities },
      ],
    },
  };
  const main =
    register ??
    `const { writeFileSync } = require("node:fs");
     const { join } = require("node:path");
     module.exports = {
       async onLoad() {
         await pi.stateResources.registerProvider({
           id: "notes",
           capture: async (input) => {
             writeFileSync(join(input.storageDir, "capture.json"), JSON.stringify(input), "utf8");
             return {
               managed: true,
               changed: true,
               snapshotRef: "notes-ref-1",
               delta: { modified: ["notes:key"] },
               unmanaged: { entries: ["notes.log"], truncated: false },
             };
           },
           diff: async () => ({ managed: true, changed: false, snapshotRef: "notes-ref-1" }),
           restore: async () => ({ managed: true, changed: false, snapshotRef: "notes-ref-1" }),
         });
       },
     };`;
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest), "utf8");
  await writeFile(join(root, "main.js"), main, "utf8");
}

test("plugin runtime registers state resource providers and proxies bounded callbacks", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-state-resource-provider-"));
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    await rm(temp, { recursive: true, force: true });
  });
  await writeProviderPlugin(join(temp, "plugin"));
  await runtime.loadFromPath(join(temp, "plugin"));
  assert.deepEqual(runtime.getStateResourceProviders(), [
    {
      pluginId: "demo.provider",
      providerId: "notes",
      title: "Notes store",
      capabilities: ["capture", "diff", "restore"],
    },
  ]);

  const storageDir = join(temp, "provider-store");
  await mkdir(storageDir, { recursive: true });
  const result = await runtime.invokeStateResourceProvider({
    pluginId: "demo.provider",
    providerId: "notes",
    operation: "capture",
    timeoutMs: 2_000,
    input: {
      operation: "capture",
      sessionId: "session-1",
      pluginId: "demo.provider",
      providerId: "notes",
      rootKey: "C:/work/app",
      workspacePath: "C:/work/app",
      storageDir,
      targetStateId: "state-1",
      environment: [{ name: "APP_MODE", value: "dev" }, { name: "OLD_VAR", value: null }],
    },
  });
  assert.deepEqual(result, {
    managed: true,
    changed: true,
    snapshotRef: "notes-ref-1",
    delta: { modified: ["notes:key"] },
    unmanaged: { entries: ["notes.log"], truncated: false },
  });
  const captured = JSON.parse(await readFile(join(storageDir, "capture.json"), "utf8"));
  assert.equal(captured.sessionId, "session-1");
  assert.equal(captured.rootKey, "C:/work/app");
  assert.equal(captured.targetStateId, "state-1");
  assert.equal(captured.storageDir, storageDir);
  assert.deepEqual(captured.environment, [
    { name: "APP_MODE", value: "dev" },
    { name: "OLD_VAR", value: null },
  ]);

  await assert.rejects(
    runtime.invokeStateResourceProvider({
      pluginId: "demo.provider",
      providerId: "notes",
      operation: "classify",
      input: {},
    }),
    /does not declare classify/,
  );
});

test("provider registration must match the manifest's declared capability callbacks", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-state-resource-mismatch-"));
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    await rm(temp, { recursive: true, force: true });
  });
  await writeProviderPlugin(join(temp, "plugin"), {
    capabilities: ["capture"],
    register: `module.exports = {
      async onLoad() {
        await pi.stateResources.registerProvider({
          id: "notes",
          capture: async () => ({ managed: true, changed: false, snapshotRef: "a" }),
          diff: async () => ({ managed: true, changed: false, snapshotRef: "a" }),
        });
      },
    };`,
  });
  await assert.rejects(runtime.loadFromPath(join(temp, "plugin")), /callbacks must match declared capabilities/);
});

test("plugin runtime forwards stateResources.getEnvironment filtered and sorted for the active session", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-state-resource-env-get-"));
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    stateResources: {
      getEnvironment: async (input) => {
        calls.push(input);
        return {
          sessionId: input.sessionId,
          providers: [
            {
              providerKey: "plugin:other.plugin:env",
              pluginId: "other.plugin",
              providerId: "env",
              entries: [{ name: "ZED", value: null }],
            },
            {
              providerKey: "plugin:demo.provider:notes",
              pluginId: "demo.provider",
              providerId: "notes",
              entries: [
                { name: "BETA", value: null },
                { name: "ALPHA", value: "one" },
              ],
            },
            {
              providerKey: "plugin:demo.provider:other",
              pluginId: "demo.provider",
              providerId: "other",
              entries: [{ name: "ALPHA", value: "two" }],
            },
          ],
        };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    await rm(temp, { recursive: true, force: true });
  });
  await writeProviderPlugin(join(temp, "plugin"), {
    register: `module.exports = {
      async onLoad() {
        await pi.stateResources.registerProvider({
          id: "notes",
          capture: async () => {
            const all = await pi.stateResources.getEnvironment();
            const mine = await pi.stateResources.getEnvironment("notes");
            let missingCode = "";
            try {
              await pi.stateResources.getEnvironment("other");
            } catch (error) {
              missingCode = String(error?.code ?? "");
            }
            return {
              managed: true,
              changed: false,
              snapshotRef: "notes-ref-1",
              unmanaged: { note: JSON.stringify({ all, mine, missingCode }) },
            };
          },
          diff: async () => ({ managed: true, changed: false, snapshotRef: "notes-ref-1" }),
          restore: async () => ({ managed: true, changed: false, snapshotRef: "notes-ref-1" }),
        });
      },
    };`,
  });
  await runtime.loadFromPath(join(temp, "plugin"));
  const result = await runtime.invokeStateResourceProvider({
    pluginId: "demo.provider",
    providerId: "notes",
    operation: "capture",
    timeoutMs: 2_000,
    input: {
      operation: "capture",
      sessionId: "session-9",
      pluginId: "demo.provider",
      providerId: "notes",
      rootKey: "C:/work/app",
      workspacePath: "C:/work/app",
      storageDir: join(temp, "provider-store"),
      environment: [],
    },
  });
  const parsed = JSON.parse(result.unmanaged.note);
  assert.equal(parsed.missingCode, "PLUGIN_INVALID");
  assert.deepEqual(parsed.mine, [
    { providerId: "notes", name: "ALPHA", value: "one" },
    { providerId: "notes", name: "BETA", value: null },
  ]);
  assert.deepEqual(parsed.all, [
    { providerId: "env", name: "ZED", value: null },
    { providerId: "notes", name: "ALPHA", value: "one" },
    { providerId: "notes", name: "BETA", value: null },
    { providerId: "other", name: "ALPHA", value: "two" },
  ]);
  assert.deepEqual(calls, [{ sessionId: "session-9" }, { sessionId: "session-9" }]);
});

test("plugin runtime forwards stateResources.setEnvironment with the active callback session", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-state-resource-env-"));
  const calls = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    stateResources: {
      setEnvironment: async (input) => {
        calls.push(input);
        return { ok: true, count: input.entries.length };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    await rm(temp, { recursive: true, force: true });
  });
  await writeProviderPlugin(join(temp, "plugin"), {
    register: `module.exports = {
      async onLoad() {
        await pi.stateResources.registerProvider({
          id: "notes",
          capture: async () => {
            await pi.stateResources.setEnvironment("notes", [
              { name: "APP_MODE", value: "dev" },
              { name: "OLD_VAR", value: null },
            ]);
            let missingCode = "";
            try {
              await pi.stateResources.setEnvironment("missing", []);
            } catch (error) {
              missingCode = String(error?.code ?? "");
            }
            return { managed: true, changed: false, snapshotRef: "notes-ref-1", unmanaged: { note: missingCode } };
          },
          diff: async () => ({ managed: true, changed: false, snapshotRef: "notes-ref-1" }),
          restore: async () => ({ managed: true, changed: false, snapshotRef: "notes-ref-1" }),
        });
      },
    };`,
  });
  await runtime.loadFromPath(join(temp, "plugin"));
  const result = await runtime.invokeStateResourceProvider({
    pluginId: "demo.provider",
    providerId: "notes",
    operation: "capture",
    timeoutMs: 2_000,
    input: {
      operation: "capture",
      sessionId: "session-7",
      pluginId: "demo.provider",
      providerId: "notes",
      rootKey: "C:/work/app",
      workspacePath: "C:/work/app",
      storageDir: join(temp, "provider-store"),
      environment: [],
    },
  });
  assert.equal(result.unmanaged.note, "PLUGIN_INVALID");
  assert.deepEqual(calls, [
    {
      sessionId: "session-7",
      pluginId: "demo.provider",
      providerId: "notes",
      entries: [
        { name: "APP_MODE", value: "dev" },
        { name: "OLD_VAR", value: null },
      ],
    },
  ]);
});

test("host runtime forwards stateResources.invoke notifications to the plugin provider bridge", async () => {
  const sent = [];
  let notification = null;
  let resolveCalls = [];
  const host = {
    onNotification(handler) {
      notification = handler;
    },
    onExit() {},
    async call(method, params) {
      resolveCalls.push({ method, params });
      return { ok: true };
    },
  };
  const runtimeState = { host, sidecar: null, agentHostBridge: null };
  const received = [];
  const runtime = createHostRuntime({
    runtimeState,
    dataDir: "/tmp/pi-desktop-state-resource-test",
    logger: { app() {}, child: () => ({ app() {} }), flushChild() {} },
    persistenceOutbox: { size: () => 0, flush: async () => undefined },
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    sessionProjects: new Map(),
    plugins: {
      getTools: () => [],
      drainToasts: () => [],
      async invokeStateResourceProvider(input) {
        received.push(input);
        return { managed: true, changed: true, snapshotRef: "notes-ref-1" };
      },
    },
    userMcp: { callTool: async () => null },
    pluginActiveInProject: () => false,
    sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
    emitAgentEvent() {},
    togglePluginLauncher: async () => undefined,
    finishTurn: async () => undefined,
    finishApprovedExecution: async () => undefined,
    isTurnDispatchable: () => false,
    activeTurns: new Map(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    importLegacyScheduled: async () => undefined,
    superviseRestart: async () => undefined,
    isQuitting: () => false,
    ensureSystemProxyRelay: async () => "socks5://127.0.0.1:1",
  });
  runtime.wireHost(host);
  notification("stateResources.invoke", {
    requestId: "request-1",
    operation: "capture",
    pluginId: "demo.provider",
    providerId: "notes",
    sessionId: "session-1",
    rootKey: "C:/work/app",
    workspacePath: "C:/work/app",
    storageDir: "/tmp/provider-store",
    targetStateId: "state-1",
    parentSnapshotRef: "notes-ref-parent",
    environment: [{ name: "APP_MODE", value: "dev" }],
    timeoutMs: 1_000,
  });
  const deadline = Date.now() + 5_000;
  while (!resolveCalls.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].pluginId, "demo.provider");
  assert.equal(received[0].providerId, "notes");
  assert.equal(received[0].operation, "capture");
  assert.equal(received[0].input.sessionId, "session-1");
  assert.equal(received[0].input.storageDir, "/tmp/provider-store");
  assert.equal(received[0].input.targetStateId, "state-1");
  assert.deepEqual(received[0].input.environment, [{ name: "APP_MODE", value: "dev" }]);
  assert.equal("requestId" in received[0].input, false);
  assert.equal(resolveCalls.length, 1);
  assert.equal(resolveCalls[0].method, "stateResources.resolve");
  assert.deepEqual(resolveCalls[0].params, {
    requestId: "request-1",
    ok: true,
    result: { managed: true, changed: true, snapshotRef: "notes-ref-1" },
  });

  // Errors are returned as a structured resolution, never thrown into the host.
  resolveCalls = [];
  const failingRuntime = createHostRuntime({
    runtimeState: { host, sidecar: null, agentHostBridge: null },
    dataDir: "/tmp/pi-desktop-state-resource-test",
    logger: { app() {}, child: () => ({ app() {} }), flushChild() {} },
    persistenceOutbox: { size: () => 0, flush: async () => undefined },
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    sessionProjects: new Map(),
    plugins: {
      getTools: () => [],
      drainToasts: () => [],
      async invokeStateResourceProvider() {
        throw Object.assign(new Error("provider failed"), { code: "PLUGIN_CRASHED" });
      },
    },
    userMcp: { callTool: async () => null },
    pluginActiveInProject: () => false,
    sendToRenderer() {},
    emitAgentEvent() {},
    togglePluginLauncher: async () => undefined,
    finishTurn: async () => undefined,
    finishApprovedExecution: async () => undefined,
    isTurnDispatchable: () => false,
    activeTurns: new Map(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    importLegacyScheduled: async () => undefined,
    superviseRestart: async () => undefined,
    isQuitting: () => false,
    ensureSystemProxyRelay: async () => "socks5://127.0.0.1:1",
  });
  failingRuntime.wireHost(host);
  notification("stateResources.invoke", {
    requestId: "request-2",
    operation: "restore",
    pluginId: "demo.provider",
    providerId: "notes",
    sessionId: "session-1",
    rootKey: "C:/work/app",
    workspacePath: "C:/work/app",
    storageDir: "/tmp/provider-store",
    targetStateId: "state-1",
    targetSnapshotRef: "notes-ref-1",
  });
  const errorDeadline = Date.now() + 5_000;
  while (!resolveCalls.length && Date.now() < errorDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(resolveCalls.length, 1);
  assert.equal(resolveCalls[0].params.ok, false);
  assert.equal(resolveCalls[0].params.error.code, "PLUGIN_CRASHED");
  assert.match(resolveCalls[0].params.error.message, /provider failed/);
});
