import assert from "node:assert/strict";
import test from "node:test";

import { createStatePreviewCache } from "../src/features/state-tree/preview-cache.ts";

function preview(stateId) {
  return {
    sessionId: "s1",
    stateId,
    parentId: null,
    edgeKind: "context",
    resourceDepth: 0,
    captureStatus: "complete",
    createdAt: "2026-12-25T00:00:00.000Z",
    transitionKind: "user",
    context: {
      messageCount: 1,
      compactionCount: 0,
      messageDelta: 1,
      compactionDelta: 0,
    },
    resource: {
      changed: false,
      delta: {
        added: [],
        modified: [],
        deleted: [],
        addedCount: 0,
        modifiedCount: 0,
        deletedCount: 0,
        truncated: false,
      },
      unmanaged: {
        ignored: [],
        ignoredCount: 0,
        ignoredTruncated: false,
        submodules: [],
        lfsPointers: [],
        gitMetadata: false,
      },
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("preview is loaded lazily once and cached by state id", async () => {
  const calls = [];
  const cache = createStatePreviewCache(async (stateId) => {
    calls.push(stateId);
    return preview(stateId);
  });
  assert.equal(cache.peek("a"), undefined);
  const first = await cache.ensure("a");
  const second = await cache.ensure("a");
  assert.equal(first.stateId, "a");
  assert.equal(second, first);
  assert.deepEqual(calls, ["a"]);
  assert.equal(cache.peek("a").status, "ready");
  assert.equal(cache.peek("a").preview.stateId, "a");
});

test("concurrent requests for the same state share one load", async () => {
  let calls = 0;
  const pending = deferred();
  const cache = createStatePreviewCache(async (stateId) => {
    calls += 1;
    return pending.promise.then(() => preview(stateId));
  });
  const p1 = cache.ensure("a");
  const p2 = cache.ensure("a");
  assert.equal(cache.peek("a").status, "loading");
  assert.equal(calls, 1);
  pending.resolve();
  assert.deepEqual(await Promise.all([p1, p2]), [preview("a"), preview("a")]);
  assert.equal(calls, 1);
});

test("errors stay observable and retry clears the failed entry", async () => {
  let calls = 0;
  const cache = createStatePreviewCache(async (stateId) => {
    calls += 1;
    if (calls === 1) throw new Error("preview failed");
    return preview(stateId);
  });
  assert.equal(await cache.ensure("a"), null);
  assert.equal(cache.peek("a").status, "error");
  assert.equal(cache.peek("a").message, "preview failed");
  assert.equal(await cache.ensure("a"), null, "an error is not retried implicitly");
  assert.equal(calls, 1);
  const retried = await cache.retry("a");
  assert.equal(retried.stateId, "a");
  assert.equal(cache.peek("a").status, "ready");
  assert.equal(calls, 2);
});

test("an invalidated in-flight response cannot overwrite the newer request", async () => {
  const first = deferred();
  const second = deferred();
  let call = 0;
  const cache = createStatePreviewCache(async (stateId) => {
    call += 1;
    return call === 1 ? first.promise : second.promise.then(() => preview(stateId));
  });
  const oldRequest = cache.ensure("a");
  cache.invalidate("a");
  const newRequest = cache.ensure("a");
  assert.equal(cache.peek("a").status, "loading");
  first.resolve(preview("a"));
  assert.equal(await oldRequest, null);
  assert.equal(cache.peek("a").status, "loading", "old response was discarded");
  second.resolve();
  assert.equal((await newRequest).stateId, "a");
  assert.equal(cache.peek("a").status, "ready");
});

test("reset invalidates all in-flight requests and notifies subscribers", async () => {
  const stale = deferred();
  let notifications = 0;
  const cache = createStatePreviewCache(async (stateId) => {
    return stale.promise.then(() => preview(stateId));
  });
  const unsubscribe = cache.subscribe(() => {
    notifications += 1;
  });
  const request = cache.ensure("a");
  assert.ok(notifications >= 1, "loading transition notified");
  cache.reset();
  assert.equal(cache.peek("a"), undefined);
  stale.resolve();
  assert.equal(await request, null);
  assert.equal(cache.peek("a"), undefined);
  unsubscribe();
  cache.reset();
  assert.ok(notifications >= 2);
});
