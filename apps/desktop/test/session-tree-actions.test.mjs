import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  focusComposerInput,
  sessionTreeForkAnchor,
  sessionTreeMutationAccess,
} = await import("../src/features/session-tree/actions.ts");

const tree = (overrides = {}) => ({
  sessionId: "s1",
  leafId: "a1",
  running: false,
  messages: [],
  compactions: [],
  branches: [],
  truncated: false,
  ...overrides,
});

test("remote sessions keep tree switching and forking disabled", () => {
  const remote = {
    id: "remote:s1",
    source: "remote",
    capabilities: { canPrompt: true, canEditMessages: true },
  };
  const access = sessionTreeMutationAccess("remote:s1", remote, tree());
  assert.equal(access.readOnly, true);
  assert.equal(access.canSwitch, false);
  assert.equal(access.canFork, false);
  assert.equal(
    sessionTreeMutationAccess("remote:s2", undefined, tree()).canSwitch,
    false,
    "a remote id without a loaded summary is still read-only",
  );
});

test("local sessions can switch unless a turn is running or edits are denied", () => {
  const local = { id: "s1", capabilities: { canEditMessages: true } };
  assert.deepEqual(sessionTreeMutationAccess("s1", local, tree()), {
    readOnly: false,
    canSwitch: true,
    canFork: true,
  });
  assert.equal(sessionTreeMutationAccess("s1", local, tree({ running: true })).canSwitch, false);
  assert.equal(
    sessionTreeMutationAccess("s1", local, tree({ running: true })).canFork,
    true,
    "forking a settled prefix stays governed by the normal action path",
  );
  assert.equal(
    sessionTreeMutationAccess("s1", { id: "s1", capabilities: { canEditMessages: false } }, tree())
      .canSwitch,
    false,
  );
  assert.equal(sessionTreeMutationAccess("s1", local, null).canSwitch, false);
});

test("only live transcript message rows can anchor a fork", () => {
  const branchHead = {
    id: "revision:u1:1",
    kind: "branch",
    label: "revision #1",
    detail: "",
    x: 1,
    y: 1,
    branch: { rootUserId: "u1", index: 1, isActive: false, live: false },
  };
  const archivedRow = {
    id: "revision:u1:1:a2",
    kind: "message",
    role: "assistant",
    label: "archived",
    detail: "",
    x: 1,
    y: 2,
    messageId: "a2",
  };
  const liveRow = {
    id: "a1",
    kind: "message",
    role: "assistant",
    label: "answer",
    detail: "",
    x: 0,
    y: 1,
  };
  const compaction = {
    id: "c1",
    kind: "compaction",
    label: "summary",
    detail: "",
    x: 0,
    y: 1.5,
  };

  assert.equal(sessionTreeForkAnchor(branchHead), null);
  assert.equal(sessionTreeForkAnchor(archivedRow), null);
  assert.equal(sessionTreeForkAnchor(compaction), null);
  assert.equal(sessionTreeForkAnchor(null), null);
  assert.equal(sessionTreeForkAnchor(liveRow), "a1");
});

test("Continue from here returns focus to the composer after closing", () => {
  const previousDocument = globalThis.document;
  const previousFrame = globalThis.requestAnimationFrame;
  let selector = null;
  let focusOptions = null;
  let scheduled = null;
  globalThis.requestAnimationFrame = (callback) => {
    scheduled = callback;
    callback();
    return 1;
  };
  globalThis.document = {
    querySelector: (value) => {
      selector = value;
      return {
        focus: (options) => {
          focusOptions = options;
        },
      };
    },
  };
  try {
    focusComposerInput();
    assert.equal(typeof scheduled, "function");
    assert.equal(selector, ".composer-input");
    assert.deepEqual(focusOptions, { preventScroll: true });
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousFrame === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = previousFrame;
  }
});

function loadTranscriptSlice(api) {
  const file = new URL("../src/stores/slices/transcript-slice.ts", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: file.pathname,
  });
  const imports = {
    i18next: { __esModule: true, default: { t: (key) => key } },
    "../../lib/remote-session-safety": {
      isRemoteSession: (session) => session?.source === "remote",
      sessionAllows: (session, capability) =>
        capability === "canEditMessages" && session?.capabilities?.canEditMessages !== false,
    },
    "@pi-desktop/shared": { isRenderableAttachment: () => false },
    "../../lib/api": { api },
    "../../lib/composer-smart-stop": { resolveComposerSmartStop: () => null },
    "../../lib/pending-permissions": {
      clearSessionPermissions: () => {},
      sessionPermissions: () => [],
    },
    "../../lib/session-transcript": {
      mergeLiveSessionMessages: () => [],
      optimisticUserMessage: () => null,
    },
    "../../lib/workspace-review": { withReviewChangeState: () => ({}) },
    "../../lib/context-usage": { settleStoppedAssistantMetrics: () => {} },
    "../runtime/transcript-action": { prepareTranscriptAction: async () => null },
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unmocked transcript dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports.createTranscriptSlice;
}

function workingState(overrides = {}) {
  return {
    sessions: [{ id: "s1", capabilities: { canEditMessages: true } }],
    activeSessionId: "s1",
    isRunning: false,
    messages: [
      { id: "u1", role: "user", content: "question" },
      { id: "a1", role: "assistant", content: "answer" },
    ],
    sessionHistory: { s1: { messageStart: 0, hasMoreBefore: false } },
    error: null,
    errorCode: null,
    ...overrides,
  };
}

function createSlice(initial, api) {
  const createSlice = loadTranscriptSlice(api);
  let state = initial;
  const slice = createSlice({
    get: () => state,
    set: (update) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
    runtime: { loadFullSessionMessages: async () => null },
    promptAttachmentsFromMessage: () => undefined,
    viewingSessionIdForPrompt: () => null,
    flushPendingSessionConfiguration: async () => {},
  });
  return { slice, state: () => state };
}

test("a failed branch switch reaches the caller and keeps the store error", async () => {
  const failure = Object.assign(new Error("switch failed"), { code: "SWITCH_FAILED" });
  const { slice, state } = createSlice(workingState(), {
    activateSessionRevision: async () => {
      throw failure;
    },
  });

  await assert.rejects(slice.activateMessageRevision("u1", 1), (error) => error === failure);
  assert.equal(state().error, "switch failed");
  assert.equal(state().errorCode, "SWITCH_FAILED");
  assert.deepEqual(
    state().messages.map((message) => message.id),
    ["u1", "a1"],
    "the transcript stays on the previous branch when activation fails",
  );
});

test("a successful branch switch reports true and replaces the transcript", async () => {
  const calls = [];
  const { slice, state } = createSlice(workingState(), {
    activateSessionRevision: async (request) => {
      calls.push(request);
      return { messages: [{ id: "a2", role: "assistant", content: "alternative" }] };
    },
  });

  assert.equal(await slice.activateMessageRevision("u1", 1), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, "s1");
  assert.equal(calls[0].rootUserId, "u1");
  assert.equal(calls[0].revisionIndex, 1);
  assert.deepEqual(state().messages.map((message) => message.id), ["a2"]);
});

test("guarded branch switches report false without calling the host", async () => {
  let calls = 0;
  const api = {
    activateSessionRevision: async () => {
      calls += 1;
      return { messages: [] };
    },
  };
  const running = createSlice(workingState({ isRunning: true }), api);
  assert.equal(await running.slice.activateMessageRevision("u1", 1), false);

  const missingRoot = createSlice(workingState(), api);
  assert.equal(await missingRoot.slice.activateMessageRevision("missing", 1), false);

  const readOnly = createSlice(
    workingState({
      sessions: [{ id: "s1", capabilities: { canEditMessages: false } }],
    }),
    api,
  );
  assert.equal(await readOnly.slice.activateMessageRevision("u1", 1), false);
  assert.equal(calls, 0);
});
