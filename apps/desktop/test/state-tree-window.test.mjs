import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  isAllowedStateTreeNavigation,
  normalizeStateTreeSessionId,
  stateTreeWindowUrl,
} = await import("../electron/shared/state-tree-window-policy.ts");

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const [
  main,
  registerSource,
  sessionIpc,
  windowManager,
  stateTreeIpc,
  preload,
  viteConfig,
  stateTreeHtml,
  stateTreeEntry,
  stateTreeWindow,
  topbar,
  appRuntime,
  appMenu,
  protocol,
  apiSource,
  hostRuntime,
  transcriptSlice,
  stateTreeBridgeSource,
] = await Promise.all([
  read("../electron/main/index.ts"),
  read("../electron/main/ipc/register.ts"),
  read("../electron/main/ipc/session-ipc.ts"),
  read("../electron/main/state-tree-window.ts"),
  read("../electron/main/ipc/state-tree-ipc.ts"),
  read("../electron/preload/state-tree.ts"),
  read("../electron.vite.config.ts"),
  read("../state-tree.html"),
  read("../src/state-tree.tsx"),
  read("../src/features/state-tree/StateTreeWindow.tsx"),
  read("../src/components/ConversationTopbar.tsx"),
  read("../src/features/app/useAppShellRuntime.tsx"),
  read("../electron/main/application-menu.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  read("../electron/main/runtime/host.ts"),
  read("../src/stores/slices/transcript-slice.ts"),
  read("../src/lib/state-tree-bridge.ts"),
]);

test("state tree session ids and navigation targets are validated", () => {
  assert.equal(normalizeStateTreeSessionId(" session-1 "), "session-1");
  assert.equal(normalizeStateTreeSessionId(""), null);
  assert.equal(normalizeStateTreeSessionId("a\nb"), null);
  assert.equal(normalizeStateTreeSessionId("x".repeat(513)), null);
  assert.equal(normalizeStateTreeSessionId(12), null);

  const dev = { devOrigin: "http://localhost:5173" };
  assert.equal(
    isAllowedStateTreeNavigation("http://localhost:5173/state-tree.html", dev),
    true,
  );
  assert.equal(
    isAllowedStateTreeNavigation("https://evil.example/state-tree.html", dev),
    false,
  );
  const file = {
    rendererFileUrl: "file:///app/out/renderer/state-tree.html",
  };
  assert.equal(
    isAllowedStateTreeNavigation(
      "file:///app/out/renderer/state-tree.html?sessionId=s1",
      file,
    ),
    true,
  );
  assert.equal(
    isAllowedStateTreeNavigation("file:///app/out/renderer/index.html", file),
    false,
  );
  assert.equal(isAllowedStateTreeNavigation("javascript:alert(1)", file), false);

  const route = new URL(
    stateTreeWindowUrl("http://localhost:5173/", "session-1"),
  );
  assert.equal(route.pathname, "/state-tree.html");
  assert.equal(route.searchParams.get("sessionId"), "session-1");
  assert.equal(route.searchParams.get("surface"), "state-tree");
});

test("state tree is a separate sandboxed window with navigation denied", () => {
  assert.match(windowManager, /new BrowserWindow\(\{/);
  assert.match(windowManager, /preload:[\s\S]*state-tree\.cjs/);
  assert.match(windowManager, /contextIsolation:\s*true/);
  assert.match(windowManager, /nodeIntegration:\s*false/);
  assert.match(windowManager, /sandbox:\s*true/);
  assert.match(windowManager, /webviewTag:\s*false/);
  assert.match(windowManager, /setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/);
  assert.match(windowManager, /will-navigate/);
  assert.match(windowManager, /isAllowedStateTreeNavigation/);
  assert.match(windowManager, /window\.on\("closed"/);
  assert.match(windowManager, /this\.windows\.delete\(sessionId\)/);
  assert.match(windowManager, /this\.sessionBySender\.delete\(senderId\)/);
  assert.match(windowManager, /closeSession\(/);
  assert.match(windowManager, /closeAll\(/);
  assert.match(windowManager, /stateTreeWindowUrl/);
  assert.match(windowManager, /loadFile\(rendererFile/);
  assert.match(windowManager, /title: "归元千树"/);

  assert.match(viteConfig, /"state-tree": resolve\(__dirname, "electron\/preload\/state-tree\.ts"\)/);
  assert.match(viteConfig, /"state-tree": resolve\(__dirname, "state-tree\.html"\)/);
  assert.match(stateTreeHtml, /\/src\/state-tree\.tsx/);
  assert.match(stateTreeHtml, /default-src 'self'/);
  assert.match(stateTreeEntry, /new URLSearchParams\(window\.location\.search\)/);
  assert.match(stateTreeEntry, /sessionId/);
});

test("state tree IPC is restricted to the main opener and the bound state-tree window", () => {
  assert.match(stateTreeIpc, /IPC\.invoke\.stateTreeOpen/);
  assert.match(stateTreeIpc, /registrar\.assertMainWindowSender\(event\)/);
  assert.match(stateTreeIpc, /windows\.sessionForSender\(event\.sender\.id\)/);
  assert.match(stateTreeIpc, /normalized !== bound/);
  assert.match(stateTreeIpc, /state tree window cannot read another session/);
  assert.match(stateTreeIpc, /IPC\.invoke\.sessionStatesList/);
  assert.match(stateTreeIpc, /IPC\.invoke\.sessionStatesPreview/);
  assert.match(stateTreeIpc, /IPC\.invoke\.sessionStatesSwitch/);
  assert.match(stateTreeIpc, /IPC\.invoke\.sessionStatesFork/);
  assert.match(stateTreeIpc, /session\.states\.fork/);
  assert.match(stateTreeIpc, /expectedCurrentStateId/);
  assert.match(stateTreeIpc, /confirmResourceRestore/);
  assert.match(stateTreeIpc, /stateTreeWindows\.closeSession\(sessionId\)/);

  assert.match(preload, /contextBridge\.exposeInMainWorld\("piStateTree"/);
  assert.doesNotMatch(preload, /exposeInMainWorld\("piDesktop"/);
  assert.doesNotMatch(preload, /contextBridge\.exposeInMainWorld\([^)]*invoke/);
  assert.doesNotMatch(preload, /IPC\.invoke\.sessionDelete|IPC\.invoke\.settingsSet/);
  // A sandboxed preload cannot require local chunks, so this entry must not
  // share runtime code with the main preload; its channels are literals that
  // are pinned to the shared protocol values here.
  assert.doesNotMatch(preload, /\bIPC\./);
  assert.doesNotMatch(preload, /"@pi-desktop\/shared\/protocol"/);
  const preloadChannels = [...preload.matchAll(/"pi-desktop\/[^"]+"/g)].map((match) => match[0]);
  for (const literal of [
    '"pi-desktop/session/states/list"',
    '"pi-desktop/session/states/preview"',
    '"pi-desktop/session/states/switch"',
    '"pi-desktop/session/states/fork"',
    '"pi-desktop/state-tree/getLanguage"',
    '"pi-desktop/session/event/changed"',
  ]) {
    assert.ok(preloadChannels.includes(literal), "preload channel missing: " + literal);
    assert.ok(protocol.includes(literal), "preload channel is not a shared protocol value: " + literal);
  }
  // Errors thrown across the context bridge lose `code`/`details`, so the
  // preload returns the Result envelope and the renderer unwraps it.
  assert.doesNotMatch(preload, /details: error\?\.details/);
  assert.match(preload, /Promise<Result<SessionStateList>>/);
  assert.match(preload, /Promise<Result<SessionStateForkResult>>/);
  assert.match(preload, /CHANNELS\.fork/);
  assert.match(stateTreeBridgeSource, /unwrapStateTreeResult/);
  assert.match(stateTreeBridgeSource, /details: error\?\.details/);
  assert.match(stateTreeBridgeSource, /fork: \(sessionId, stateId, confirmResourceRestore\)/);
  assert.doesNotMatch(preload, /channels:\s*IPC/);
});

test("window lifecycle closes on session deletion, project switch, and quit", () => {
  assert.match(main, /new StateTreeWindowManager/);
  assert.match(main, /stateTreeWindows\?\.closeAll\(\)/);
  assert.match(main, /stateTreeWindows\?\.broadcastSessionsChanged\(payload\)/);
  assert.match(main, /will-quit[\s\S]*stateTreeWindows\?\.closeAll\(\)/);
  assert.match(registerSource, /registerStateTreeIpc\(/);
  assert.match(registerSource, /stateTreeWindows/);
  assert.match(sessionIpc, /onSessionDeleted\?:/);
  assert.match(sessionIpc, /onSessionDeleted\?\.\(id\)/);
});

test("main window topbar and app menu open the separate state tree window", () => {
  assert.match(protocol, /stateTreeOpen: "pi-desktop\/state-tree\/open"/);
  assert.match(protocol, /sessionStatesList: "pi-desktop\/session\/states\/list"/);
  assert.match(protocol, /sessionStatesPreview: "pi-desktop\/session\/states\/preview"/);
  assert.match(protocol, /sessionStatesSwitch: "pi-desktop\/session\/states\/switch"/);
  assert.match(protocol, /sessionStatesFork: "pi-desktop\/session\/states\/fork"/);
  assert.match(protocol, /"openStateTree"/);
  assert.match(apiSource, /openStateTree:[\s\S]*IPC\.invoke\.stateTreeOpen/);
  assert.match(topbar, /t\("stateTree\.openWindow"\)/);
  assert.match(topbar, /api\.openStateTree\(activeSessionId\)/);
  assert.match(topbar, /<SessionTreeDialog/);
  assert.match(appMenu, /labels\.menu\.openStateTree[\s\S]*"openStateTree"/);
  assert.match(appRuntime, /case "openStateTree":/);
  assert.match(appRuntime, /api\.openStateTree\(store\.activeSessionId\)/);
  assert.match(hostRuntime, /method === "session\.statesChanged"/);
  assert.match(hostRuntime, /reason: "session\.states\.switch"/);
  assert.match(hostRuntime, /method === "session\.statesForked"/);
  assert.match(hostRuntime, /reason: "session\.states\.fork"/);
  assert.match(hostRuntime, /selectSessionId: payload\.sessionId/);
  assert.match(appRuntime, /refreshSessionTranscript\(event\.sessionId\)/);
  assert.match(appRuntime, /selectSession\(event\.selectSessionId\)/);
  assert.match(transcriptSlice, /refreshSessionTranscript: async/);
});

test("state tree UI previews on hover/focus and switches with guards and confirmation", () => {
  assert.match(stateTreeWindow, /onMouseEnter=/);
  assert.match(stateTreeWindow, /onFocus=/);
  assert.match(stateTreeWindow, /role="tooltip"/);
  assert.match(stateTreeWindow, /aria-describedby=/);
  assert.match(stateTreeWindow, /cache\.ensure\(activePreviewId\)/);
  assert.match(stateTreeWindow, /cache\.retry\(id\)/);
  assert.match(stateTreeWindow, /data-can-switch=\{nodeSwitchable \? "true" : "false"\}/);
  assert.match(stateTreeWindow, /onDoubleClick=/);
  assert.match(stateTreeWindow, /event\.key === "Enter"/);
  assert.match(stateTreeWindow, /\.switch\(sid, stateId, expected, confirm\)/);
  assert.match(stateTreeWindow, /confirmResourceRestore|options\?\.confirm === true/);
  assert.match(stateTreeWindow, /createStateSwitchRunner/);
  assert.match(stateTreeWindow, /stateSwitchGuardMessageKey/);
  assert.match(stateTreeWindow, /createStateForkRunner/);
  assert.match(stateTreeWindow, /isStateForkable/);
  assert.match(stateTreeWindow, /data-fork-action="true"/);
  assert.match(stateTreeWindow, /t\("stateTree\.forkFromSelected"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.forking"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.forked"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.forkError"\)/);
  assert.match(stateTreeWindow, /conflict\.action === "fork"/);
  assert.match(stateTreeWindow, /\.fork\(sid, stateId, confirm\)/);
  assert.match(stateTreeWindow, /data-state-conflict/);
  assert.match(stateTreeWindow, /conflict\.details\.paths\.map/);
  assert.match(stateTreeWindow, /data-provider-resources="true"/);
  assert.match(stateTreeWindow, /resource\.providers\.map/);
  assert.match(stateTreeWindow, /provider\.delta\.modified/);
  assert.match(stateTreeWindow, /provider\.unmanaged\.entries/);
  assert.match(stateTreeWindow, /provider\.error/);
  assert.match(stateTreeWindow, /t\("stateTree\.providerResourcesTitle"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.providerManaged"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.providerUnmanaged"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.providerIncomplete"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.confirmRestore"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.cancel"\)/);
  assert.match(stateTreeWindow, /t\("stateTree\.incompleteTarget"\)/);
  assert.match(stateTreeWindow, /data-switch-action="true"/);
  assert.doesNotMatch(stateTreeWindow, /t\("stateTree\.readOnly"\)/);
  assert.match(stateTreeWindow, /onSessionsChanged\(\(\) => void refresh\(\)\)/);
  assert.match(stateTreeWindow, /zoomStateTreeViewport/);
  assert.match(stateTreeWindow, /stateTreeNodeDetail\(viewport\.zoom, simplified\)/);
  assert.match(stateTreeWindow, /data-simplify-toggle="true"/);
  assert.match(stateTreeWindow, /t\("stateTree\.simplify"\)/);
  assert.match(stateTreeWindow, /aria-pressed=\{simplified\}/);
  assert.match(stateTreeWindow, /panStateTreeViewport/);
  assert.match(stateTreeWindow, /buildStateTreeLayout/);
  assert.match(stateTreeWindow, /t\("stateTree\.openWindow"\)|t\("stateTree\.title"\)/);
});

test("host fork notification refreshes sessions and selects the new session in the main window", async () => {
  const { IPC } = await import("@pi-desktop/shared");
  const { createHostRuntime } = await import("../electron/main/runtime/host.ts");
  const sent = [];
  let notification = null;
  const host = {
    onNotification(handler) {
      notification = handler;
    },
    onExit() {},
    async call() {
      return {};
    },
  };
  const runtimeState = { host, sidecar: null, agentHostBridge: null };
  const runtime = createHostRuntime({
    runtimeState,
    dataDir: "/tmp/pi-desktop-state-tree-fork-test",
    logger: { app() {}, child: () => ({ app() {} }), flushChild() {} },
    persistenceOutbox: { size: () => 0, flush: async () => undefined },
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    sessionProjects: new Map(),
    plugins: { getTools: () => [], drainToasts: () => [] },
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
  assert.ok(notification, "host runtime must subscribe to host notifications");

  notification("session.statesForked", {
    sourceSessionId: "source-session",
    sessionId: "forked-session",
    stateId: "forked-root",
    backupStateId: "backup-1",
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, IPC.event.sessionsChanged);
  assert.deepEqual(sent[0].payload, {
    sourceSessionId: "source-session",
    sessionId: "forked-session",
    stateId: "forked-root",
    backupStateId: "backup-1",
    reason: "session.states.fork",
    selectSessionId: "forked-session",
  });
  assert.match(appRuntime, /selectSession\(event\.selectSessionId\)/);

  // A notification from a superseded host generation must not select a session.
  runtimeState.host = {};
  notification("session.statesForked", {
    sourceSessionId: "source-session",
    sessionId: "stale-session",
    stateId: "stale-root",
  });
  assert.equal(sent.length, 1);
});
