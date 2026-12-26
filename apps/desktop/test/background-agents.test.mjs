import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const model = await import("../src/components/background-agents-model.ts");

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const localeNames = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"];

function agent(overrides = {}) {
  return {
    id: "bga_demo",
    sessionId: "main-session",
    internalSessionId: "bg-bga_demo",
    title: "Watcher",
    instructions: "Check the build",
    triggerKind: "manual",
    triggerSpec: null,
    status: "idle",
    createdAt: "2026-09-21T09:00:00.000Z",
    updatedAt: "2026-09-21T09:00:00.000Z",
    lastRunAt: null,
    nextRunAt: null,
    lastError: null,
    lastReport: null,
    runCount: 0,
    ...overrides,
  };
}

test("background agent model validates drafts and computes trigger inputs", () => {
  assert.deepEqual(model.backgroundAgentActionState(agent({ status: "idle" })), {
    runNow: true,
    pause: true,
    resume: false,
    stop: true,
    delete: true,
  });
  assert.deepEqual(model.backgroundAgentActionState(agent({ status: "running" })), {
    runNow: false,
    pause: true,
    resume: false,
    stop: true,
    delete: false,
  });
  assert.deepEqual(model.backgroundAgentActionState(agent({ status: "paused" })), {
    runNow: true,
    pause: false,
    resume: true,
    stop: true,
    delete: true,
  });
  assert.deepEqual(model.backgroundAgentActionState(agent({ status: "finished" })), {
    runNow: false,
    pause: false,
    resume: false,
    stop: false,
    delete: true,
  });

  assert.equal(model.validateBackgroundAgentDraft(model.EMPTY_BACKGROUND_AGENT_DRAFT), "backgroundAgent.titleRequired");
  assert.equal(
    model.validateBackgroundAgentDraft({
      title: "Title",
      instructions: "",
      triggerKind: "manual",
      spec: "",
    }),
    "backgroundAgent.instructionsRequired",
  );
  assert.equal(
    model.validateBackgroundAgentDraft({
      title: "Title",
      instructions: "Work",
      triggerKind: "interval",
      spec: "59",
    }),
    "backgroundAgent.intervalInvalid",
  );
  assert.equal(
    model.validateBackgroundAgentDraft({
      title: "Title",
      instructions: "Work",
      triggerKind: "cron",
      spec: " ",
    }),
    "backgroundAgent.cronRequired",
  );
  assert.equal(
    model.validateBackgroundAgentDraft({
      title: "Title",
      instructions: "Work",
      triggerKind: "cron",
      spec: "*/5 * * * *",
    }),
    null,
  );

  assert.deepEqual(
    model.buildBackgroundAgentCreateInput("main", {
      title: "  Watcher  ",
      instructions: "  Check  ",
      triggerKind: "interval",
      spec: " 90 ",
    }),
    {
      sessionId: "main",
      title: "Watcher",
      instructions: "Check",
      trigger: { kind: "interval", spec: 90 },
    },
  );
  assert.deepEqual(
    model.buildBackgroundAgentCreateInput("main", {
      title: "Watcher",
      instructions: "Check",
      triggerKind: "cron",
      spec: "{invalid",
    }).trigger,
    { kind: "cron", spec: "{invalid" },
  );
  assert.deepEqual(
    model.buildBackgroundAgentCreateInput("main", {
      title: "Watcher",
      instructions: "Check",
      triggerKind: "cron",
      spec: '{"hour":9,"minute":0}',
    }).trigger,
    { kind: "cron", spec: { hour: 9, minute: 0 } },
  );
});

test("background agent model lists, creates, updates, and deletes through IPC", async () => {
  const calls = [];
  const agents = [agent()];
  const previousWindow = globalThis.window;
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      async invoke(channel, ...args) {
        const input = args[0] ?? {};
        calls.push({ channel, input });
        switch (channel) {
          case "pi-desktop/backgroundAgent/list":
            return { ok: true, data: { agents: agents.filter((item) => item.sessionId === input.sessionId) } };
          case "pi-desktop/backgroundAgent/create": {
            const created = agent({
              id: "bga_created",
              title: input.title,
              instructions: input.instructions,
              triggerKind: input.trigger.kind,
              triggerSpec: input.trigger.kind === "interval" ? String(input.trigger.spec) : null,
            });
            agents.push(created);
            return { ok: true, data: { agent: created } };
          }
          case "pi-desktop/backgroundAgent/runNow":
          case "pi-desktop/backgroundAgent/pause":
          case "pi-desktop/backgroundAgent/resume":
          case "pi-desktop/backgroundAgent/stop": {
            const target = agents.find((item) => item.id === input.id);
            const nextStatus =
              channel.endsWith("/runNow") || channel.endsWith("/resume")
                ? "idle"
                : channel.endsWith("/pause")
                  ? "paused"
                  : "finished";
            const updated = { ...target, status: nextStatus, runCount: target.runCount + (nextStatus === "idle" ? 1 : 0) };
            agents[agents.indexOf(target)] = updated;
            return { ok: true, data: { agent: updated } };
          }
          case "pi-desktop/backgroundAgent/delete": {
            const index = agents.findIndex((item) => item.id === input.id);
            if (index >= 0) agents.splice(index, 1);
            return { ok: true, data: { ok: true } };
          }
          default:
            throw new Error(`Unexpected fixture IPC: ${channel}`);
        }
      },
    },
  };
  try {
    const listed = await model.loadBackgroundAgents("main-session");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "bga_demo");
    assert.deepEqual(calls.at(-1), {
      channel: "pi-desktop/backgroundAgent/list",
      input: { sessionId: "main-session" },
    });

    const created = await model.createBackgroundAgentFromDraft("main-session", {
      title: " New watcher ",
      instructions: " Watch things ",
      triggerKind: "interval",
      spec: "60",
    });
    assert.equal(created.id, "bga_created");
    assert.deepEqual(calls.at(-1), {
      channel: "pi-desktop/backgroundAgent/create",
      input: {
        sessionId: "main-session",
        title: "New watcher",
        instructions: "Watch things",
        trigger: { kind: "interval", spec: 60 },
      },
    });

    for (const [action, status] of [
      ["runNow", "idle"],
      ["pause", "paused"],
      ["resume", "idle"],
      ["stop", "finished"],
    ]) {
      const updated = await model.performBackgroundAgentAction("bga_demo", action);
      assert.equal(updated.status, status, action);
    }
    assert.deepEqual(calls.slice(-4).map((call) => call.channel), [
      "pi-desktop/backgroundAgent/runNow",
      "pi-desktop/backgroundAgent/pause",
      "pi-desktop/backgroundAgent/resume",
      "pi-desktop/backgroundAgent/stop",
    ]);
    assert.equal(await model.performBackgroundAgentAction("bga_demo", "delete"), null);
    assert.deepEqual(calls.at(-1), {
      channel: "pi-desktop/backgroundAgent/delete",
      input: { id: "bga_demo" },
    });
    const afterDelete = await model.loadBackgroundAgents("main-session");
    assert.equal(afterDelete.some((entry) => entry.id === "bga_demo"), false);
    assert.equal(afterDelete.some((entry) => entry.id === "bga_created"), true);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("background agents dialog and report origin render through SSR", async () => {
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
    const { BackgroundAgentsDialog } = await server.ssrLoadModule(
      "/src/components/BackgroundAgentsDialog.tsx",
    );
    const { BackgroundReportOrigin } = await server.ssrLoadModule(
      "/src/features/chat/transcript/BackgroundReportOrigin.tsx",
    );
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const dialogHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(BackgroundAgentsDialog, {
          sessionId: "main-session",
          sessionTitle: "Main",
          onClose: () => {},
        }),
      ),
    );
    assert.match(dialogHtml, /role="dialog"/);
    assert.match(dialogHtml, /Background agents/);
    assert.match(dialogHtml, /New background agent/);
    assert.match(dialogHtml, /Create background agent/);
    assert.match(dialogHtml, /Loading background agents/);
    assert.match(dialogHtml, /aria-pressed="true"/);

    const originHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(BackgroundReportOrigin, {
          source: { agentId: "bga_demo", title: "Watcher" },
        }),
      ),
    );
    assert.match(originHtml, /Background report/);
    assert.match(originHtml, /Background agent Watcher/);
    assert.match(originHtml, /bga_demo/);
    assert.match(originHtml, /data-background-agent-id="bga_demo"/);
  } finally {
    await server.close();
  }
});

test("background agent UI, IPC, runner, and report wiring is present", async () => {
  const [
    protocolSource,
    apiSource,
    registerSource,
    ipcSource,
    runnerSource,
    startupSource,
    bridgeSource,
    agentIpcSource,
    hostSource,
    topbarSource,
    messageRowSource,
    cssSource,
    dialogSource,
  ] = await Promise.all([
    read("../../../packages/shared/src/protocol.ts"),
    read("../src/lib/api.ts"),
    read("../electron/main/ipc/register.ts"),
    read("../electron/main/ipc/background-agent-ipc.ts"),
    read("../electron/main/runtime/background-agent-runner.ts"),
    read("../electron/main/bootstrap/startup.ts"),
    read("../electron/main/agent-host-bridge.ts"),
    read("../electron/main/ipc/agent-ipc.ts"),
    read("../electron/main/runtime/host.ts"),
    read("../src/components/ConversationTopbar.tsx"),
    read("../src/features/chat/transcript/MessageRow.tsx"),
    read("../src/styles/background-agents.css"),
    read("../src/components/BackgroundAgentsDialog.tsx"),
  ]);
  const channels = [
    ["backgroundAgentList", "listBackgroundAgents"],
    ["backgroundAgentCreate", "createBackgroundAgent"],
    ["backgroundAgentUpdate", "updateBackgroundAgent"],
    ["backgroundAgentPause", "pauseBackgroundAgent"],
    ["backgroundAgentResume", "resumeBackgroundAgent"],
    ["backgroundAgentStop", "stopBackgroundAgent"],
    ["backgroundAgentRunNow", "runBackgroundAgentNow"],
    ["backgroundAgentDelete", "deleteBackgroundAgent"],
  ];
  for (const [channel, method] of channels) {
    assert.match(protocolSource, new RegExp(`${channel}: "pi-desktop/backgroundAgent/`), channel);
    assert.match(apiSource, new RegExp(`${method}:`), method);
  }
  assert.match(registerSource, /registerBackgroundAgentIpc/);
  assert.match(ipcSource, /backgroundAgent\.runNow/);
  assert.match(ipcSource, /wake\?\.\(\)/);
  assert.match(runnerSource, /backgroundAgent\.due/);
  assert.match(runnerSource, /backgroundAgent\.beginRun/);
  assert.match(runnerSource, /backgroundAgent\.finishRun/);
  assert.match(runnerSource, /backgroundAgent\.failRun/);
  assert.match(runnerSource, /agentPrompt/);
  assert.match(runnerSource, /message_end/);
  assert.match(startupSource, /createBackgroundAgentRunner/);
  assert.match(startupSource, /onBackgroundAgentEvent/);
  assert.match(bridgeSource, /refreshQueue/);
  assert.match(bridgeSource, /backgroundSource: request\.source/);
  assert.match(agentIpcSource, /backgroundSource: req\.backgroundSource/);
  assert.match(hostSource, /backgroundAgent\.lookupInternal/);
  assert.match(hostSource, /backgroundAgents\.reportQueued/);
  assert.match(topbarSource, /BackgroundAgentsDialog/);
  assert.match(topbarSource, /backgroundAgent\.open/);
  assert.match(messageRowSource, /BackgroundReportOrigin/);
  assert.match(messageRowSource, /background-report/);
  assert.match(dialogSource, /backgroundAgentActionState/);
  assert.match(dialogSource, /performBackgroundAgentAction/);
  assert.match(cssSource, /\.message-row\.background-report/);
  assert.match(cssSource, /\.background-agents-dialog/);
});

test("background agent copy exists in all nine locales", async () => {
  const keys = [
    "open",
    "dialogTitle",
    "description",
    "close",
    "loading",
    "loadError",
    "empty",
    "create",
    "newTitle",
    "title",
    "titlePlaceholder",
    "instructions",
    "instructionsPlaceholder",
    "trigger",
    "triggerManual",
    "triggerInterval",
    "triggerCron",
    "spec",
    "intervalPlaceholder",
    "cronPlaceholder",
    "statusIdle",
    "statusRunning",
    "statusPaused",
    "statusFinished",
    "runCount",
    "triggerLabel",
    "lastRun",
    "nextRun",
    "never",
    "lastReport",
    "lastError",
    "runNow",
    "pause",
    "resume",
    "stop",
    "delete",
    "actionError",
    "saveError",
    "titleRequired",
    "titleTooLong",
    "instructionsRequired",
    "instructionsTooLong",
    "intervalInvalid",
    "cronRequired",
    "reportBadge",
    "reportFrom",
    "reportMessage",
  ];
  for (const locale of localeNames) {
    const source = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    assert.match(source, /backgroundAgent: \{/, `${locale}: block`);
    for (const key of keys) {
      assert.match(source, new RegExp(`^    ${key}:`, "m"), `${locale}: ${key}`);
    }
    const title = source.match(/backgroundAgent: \{[\s\S]*?dialogTitle: "([^"]+)"/)?.[1];
    assert.ok(title, `${locale}: dialogTitle`);
    if (locale !== "en") assert.notEqual(title, "Background agents", `${locale}: localized title`);
  }
});
