import assert from "node:assert/strict";
import test from "node:test";

import {
  createStateForkRunner,
  createStateSwitchRunner,
  isStateForkable,
  isStateSwitchable,
  stateSwitchGuardMessageKey,
} from "../src/features/state-tree/state-tree-switch.ts";

const emptyDelta = {
  added: [],
  modified: [],
  deleted: [],
  addedCount: 0,
  modifiedCount: 0,
  deletedCount: 0,
  truncated: false,
};

function node(id, parentId, edgeKind, resourceDepth, captureStatus = "complete") {
  return {
    id,
    parentId,
    edgeKind,
    resourceDepth,
    captureStatus,
    createdAt: "2026-12-25T00:00:00.000Z",
    summary: {
      transitionKind: "tool",
      context: { messageCount: 1, compactionCount: 0, messageDelta: 1, compactionDelta: 0 },
      resource: {
        changed: edgeKind === "resources",
        delta: emptyDelta,
        unmanaged: {
          ignored: [],
          ignoredCount: 0,
          ignoredTruncated: false,
          submodules: [],
          lfsPointers: [],
          gitMetadata: false,
        },
      },
    },
  };
}

function list(currentStateId = "s2", guard = { canSwitch: true, running: false, remote: false }) {
  return {
    sessionId: "session-1",
    currentStateId,
    states: [
      node("root", null, "root", 0),
      node("s1", "root", "context", 0),
      node("s2", "s1", "resources", 1),
      node("bad", "s2", "context", 1, "incomplete"),
    ],
    truncated: false,
    switchGuard: guard,
  };
}

function switchedResult(sessionId, from, to, backupStateId) {
  return {
    sessionId,
    previousStateId: from,
    currentStateId: to,
    stateId: to,
    restoredPaths: emptyDelta,
    ...(backupStateId ? { backupStateId } : {}),
  };
}

function conflictError(paths = ["README.md"]) {
  return Object.assign(new Error("managed directory drifted"), {
    code: "STATE_CONFLICT",
    details: {
      errorCode: "STATE_CONFLICT",
      conflict: {
        kind: "resource_drift",
        paths,
        treeHash: "actual-tree",
        expectedTreeHash: "head-tree",
        changedPaths: { ...emptyDelta, modified: paths, modifiedCount: paths.length },
      },
    },
  });
}

test("guard keys follow running, remote, and read-only states", () => {
  assert.equal(stateSwitchGuardMessageKey(undefined), null);
  assert.equal(
    stateSwitchGuardMessageKey({ canSwitch: true, running: false, remote: false }),
    null,
  );
  assert.equal(
    stateSwitchGuardMessageKey({
      canSwitch: false,
      running: true,
      remote: false,
      readOnlyReason: "running",
    }),
    "stateTree.guardRunning",
  );
  assert.equal(
    stateSwitchGuardMessageKey({
      canSwitch: false,
      running: false,
      remote: true,
      readOnlyReason: "remote",
    }),
    "stateTree.guardRemote",
  );
  assert.equal(
    stateSwitchGuardMessageKey({ canSwitch: false, running: false, remote: false }),
    "stateTree.guardReadOnly",
  );
  const guard = { canSwitch: true, running: false, remote: false };
  assert.equal(isStateSwitchable(node("s1", "root", "context", 0), "s2", guard, false), true);
  assert.equal(isStateSwitchable(node("s2", "s1", "resources", 1), "s2", guard, false), false);
  assert.equal(isStateSwitchable(node("bad", "s2", "context", 1, "incomplete"), "s2", guard, false), false);
  assert.equal(isStateSwitchable(node("s1", "root", "context", 0), "s2", guard, true), false);
  assert.equal(
    isStateSwitchable(node("s1", "root", "context", 0), "s2", { ...guard, canSwitch: false }, false),
    false,
  );
});

test("double-click, Enter, and explicit action share the guarded switch payload and refresh", async () => {
  let state = list();
  const calls = [];
  let refreshes = 0;
  const runner = createStateSwitchRunner({
    getList: () => state,
    perform: async (sessionId, stateId, expected, confirm) => {
      calls.push({ sessionId, stateId, expected, confirm });
      const previous = state.currentStateId;
      state = { ...state, currentStateId: stateId };
      return switchedResult(sessionId, previous, stateId);
    },
    onRefresh: async () => {
      refreshes += 1;
      state = { ...list(state.currentStateId) };
    },
  });

  const first = await runner.attempt("s1");
  assert.equal(first.kind, "switched");
  assert.equal(first.result.currentStateId, "s1");
  assert.deepEqual(calls[0], {
    sessionId: "session-1",
    stateId: "s1",
    expected: "s2",
    confirm: false,
  });
  assert.equal(refreshes, 1);

  const second = await runner.attempt("s2");
  assert.equal(second.kind, "switched");
  assert.deepEqual(calls[1], {
    sessionId: "session-1",
    stateId: "s2",
    expected: "s1",
    confirm: false,
  });
  assert.equal(refreshes, 2);

  const third = await runner.attempt("s1");
  assert.equal(third.kind, "switched");
  assert.equal(calls[2].expected, "s2");
  assert.equal(calls[2].confirm, false);
  assert.equal(refreshes, 3);
});

test("guards, incomplete targets, and current state never call the host", async () => {
  let calls = 0;
  let refreshes = 0;
  let state = list("s2", { canSwitch: false, running: true, remote: false, readOnlyReason: "running" });
  const runner = createStateSwitchRunner({
    getList: () => state,
    perform: async () => {
      calls += 1;
      throw new Error("should not run");
    },
    onRefresh: () => {
      refreshes += 1;
    },
  });
  const blocked = await runner.attempt("s1");
  assert.deepEqual(blocked, { kind: "blocked", messageKey: "stateTree.guardRunning" });
  state = list("s2", { canSwitch: false, running: false, remote: true, readOnlyReason: "remote" });
  assert.deepEqual(await runner.attempt("s1"), {
    kind: "blocked",
    messageKey: "stateTree.guardRemote",
  });
  assert.deepEqual(await runner.attempt("s1"), {
    kind: "blocked",
    messageKey: "stateTree.guardRemote",
  });
  state = list();
  assert.deepEqual(await runner.attempt("bad"), { kind: "incomplete" });
  assert.deepEqual(await runner.attempt("s2"), { kind: "current" });
  assert.equal(calls, 0);
  assert.equal(refreshes, 0);
});

test("a drift conflict requires a second confirmed attempt with the same target", async () => {
  let state = list("s1");
  const calls = [];
  let refreshes = 0;
  let conflictMode = true;
  const runner = createStateSwitchRunner({
    getList: () => state,
    perform: async (sessionId, stateId, expected, confirm) => {
      calls.push({ sessionId, stateId, expected, confirm });
      if (conflictMode && !confirm) throw conflictError(["README.md", "new.txt"]);
      conflictMode = false;
      const previous = state.currentStateId;
      state = { ...state, currentStateId: stateId };
      return switchedResult(sessionId, previous, stateId, "backup-1");
    },
    onRefresh: async () => {
      refreshes += 1;
      state = { ...list(state.currentStateId) };
    },
  });

  const first = await runner.attempt("s2");
  assert.equal(first.kind, "conflict");
  assert.deepEqual(first.conflict.paths, ["README.md", "new.txt"]);
  assert.equal(first.conflict.changedPaths.modified[0], "README.md");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].confirm, false);
  assert.equal(calls[0].expected, "s1");
  assert.equal(refreshes, 0);
  assert.equal(state.currentStateId, "s1");

  const confirmed = await runner.attempt("s2", true);
  assert.equal(confirmed.kind, "switched");
  assert.equal(confirmed.result.backupStateId, "backup-1");
  assert.deepEqual(calls[1], {
    sessionId: "session-1",
    stateId: "s2",
    expected: "s1",
    confirm: true,
  });
  assert.equal(refreshes, 1);
});

test("stale cursor rejections refresh; generic failures stay observable", async () => {
  let state = list();
  let refreshes = 0;
  let mode = "cursor";
  const runner = createStateSwitchRunner({
    getList: () => state,
    perform: async () => {
      if (mode === "cursor") {
        throw Object.assign(new Error("state cursor changed"), {
          code: "STATE_CURRENT_CHANGED",
          details: { errorCode: "STATE_CURRENT_CHANGED" },
        });
      }
      throw new Error("host unavailable");
    },
    onRefresh: async () => {
      refreshes += 1;
      state = { ...state, currentStateId: "root" };
    },
  });

  const stale = await runner.attempt("s1");
  assert.deepEqual(stale, { kind: "cursor-changed", message: "state cursor changed" });
  assert.equal(refreshes, 1);
  assert.equal(state.currentStateId, "root");

  mode = "error";
  const failed = await runner.attempt("s2");
  assert.deepEqual(failed, { kind: "failed", message: "host unavailable" });
  assert.equal(refreshes, 1);
});

test("concurrent switch attempts are deduplicated while one is in flight", async () => {
  let state = list();
  let resolve;
  const pending = new Promise((done) => {
    resolve = done;
  });
  let calls = 0;
  let refreshes = 0;
  const runner = createStateSwitchRunner({
    getList: () => state,
    perform: async (sessionId, stateId, expected) => {
      calls += 1;
      await pending;
      state = { ...state, currentStateId: stateId };
      return switchedResult(sessionId, expected, stateId);
    },
    onRefresh: () => {
      refreshes += 1;
    },
  });
  const first = runner.attempt("s1");
  assert.equal(runner.isSwitching(), true);
  const duplicate = await runner.attempt("s1");
  assert.deepEqual(duplicate, { kind: "duplicate" });
  resolve();
  const done = await first;
  assert.equal(done.kind, "switched");
  assert.equal(calls, 1);
  assert.equal(refreshes, 1);
  assert.equal(runner.isSwitching(), false);
});

function forkResult(sessionId, stateId, backupStateId) {
  return {
    sessionId,
    stateId,
    ...(backupStateId ? { backupStateId } : {}),
  };
}

test("fork action requires a selected complete state and guarded session", () => {
  const guard = { canSwitch: true, running: false, remote: false };
  assert.equal(isStateForkable(node("s1", "root", "context", 0), guard, false), true);
  // The current state can also be forked.
  assert.equal(isStateForkable(node("s2", "s1", "resources", 1), guard, false), true);
  assert.equal(isStateForkable(node("bad", "s2", "context", 1, "incomplete"), guard, false), false);
  assert.equal(isStateForkable(undefined, guard, false), false);
  assert.equal(isStateForkable(node("s1", "root", "context", 0), guard, true), false);
  assert.equal(
    isStateForkable(node("s1", "root", "context", 0), { ...guard, canSwitch: false }, false),
    false,
  );
});

test("fork sends only the selected state and resolves drift by explicit confirmation", async () => {
  let state = list("s2");
  const calls = [];
  let refreshes = 0;
  let conflictMode = true;
  const runner = createStateForkRunner({
    getList: () => state,
    perform: async (sessionId, stateId, confirm) => {
      calls.push({ sessionId, stateId, confirm });
      if (conflictMode && !confirm) throw conflictError(["README.md"]);
      conflictMode = false;
      return forkResult("new-session", "new-root", confirm ? "backup-1" : undefined);
    },
    onRefresh: async () => {
      refreshes += 1;
      state = list("s2");
    },
  });

  const first = await runner.attempt("s2");
  assert.equal(first.kind, "conflict");
  assert.deepEqual(first.conflict.paths, ["README.md"]);
  assert.deepEqual(calls[0], { sessionId: "session-1", stateId: "s2", confirm: false });
  assert.equal(refreshes, 0);

  const confirmed = await runner.attempt("s2", true);
  assert.equal(confirmed.kind, "forked");
  assert.equal(confirmed.result.sessionId, "new-session");
  assert.equal(confirmed.result.stateId, "new-root");
  assert.equal(confirmed.result.backupStateId, "backup-1");
  assert.deepEqual(calls[1], { sessionId: "session-1", stateId: "s2", confirm: true });
  assert.equal(refreshes, 1);

  // A later no-drift fork of the older state needs no backup.
  const plain = await runner.attempt("s1");
  assert.equal(plain.kind, "forked");
  assert.equal(plain.result.backupStateId, undefined);
  assert.deepEqual(calls[2], { sessionId: "session-1", stateId: "s1", confirm: false });
});

test("fork guards, incomplete targets, and duplicate requests never call the host", async () => {
  let state = list("s2", { canSwitch: false, running: true, remote: false, readOnlyReason: "running" });
  let calls = 0;
  const runner = createStateForkRunner({
    getList: () => state,
    perform: async () => {
      calls += 1;
      return forkResult("new-session", "new-root");
    },
  });
  assert.deepEqual(await runner.attempt("s1"), {
    kind: "blocked",
    messageKey: "stateTree.guardRunning",
  });
  state = list("s2", { canSwitch: true, running: false, remote: false });
  assert.deepEqual(await runner.attempt("bad"), { kind: "incomplete" });
  assert.deepEqual(await runner.attempt("missing"), {
    kind: "failed",
    message: "state not found",
  });
  let release;
  const pending = new Promise((done) => {
    release = done;
  });
  const slow = createStateForkRunner({
    getList: () => state,
    perform: async () => {
      calls += 1;
      await pending;
      return forkResult("new-session", "new-root");
    },
  });
  const first = slow.attempt("s1");
  assert.deepEqual(await slow.attempt("s1"), { kind: "duplicate" });
  release();
  assert.equal((await first).kind, "forked");
  assert.equal(calls, 1);
});
