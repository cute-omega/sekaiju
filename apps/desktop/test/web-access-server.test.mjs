import assert from "node:assert/strict";
import { register } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  WebAccessServer,
  WebAccessRequestHandler,
  WEB_ACCESS_COOKIE_NAME,
  WEB_ACCESS_DEFAULT_HOST,
  MAX_WEB_ACCESS_BODY_BYTES,
} = await import("../electron/main/web-access/server.ts");
const { WebAccessManager } = await import(
  "../electron/main/web-access/manager.ts"
);
const { isValidWebAccessToken, WEB_ACCESS_TOKEN_FILE } = await import(
  "../electron/main/web-access/token-store.ts"
);

const EMPTY_DELTA = {
  added: [],
  modified: [],
  deleted: [],
  addedCount: 0,
  modifiedCount: 0,
  deletedCount: 0,
  truncated: false,
};

async function makeDataDir() {
  return mkdtemp(join(tmpdir(), "pi-desktop-web-access-"));
}

async function startServer(options = {}) {
  const dataDir = options.dataDir ?? (await makeDataDir());
  const calls = [];
  const handlers = options.handlers ?? {};
  const logs = [];
  const call = async (method, params) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (typeof handler === "function") return handler(params);
    if (handler !== undefined) return handler;
    return {};
  };
  const server = new WebAccessServer({
    dataDir,
    call,
    host: options.host,
    port: options.port ?? 0,
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  await server.start();
  const info = server.getInfo();
  const base = `http://127.0.0.1:${info.port}`;
  const token = JSON.parse(
    await readFile(join(dataDir, WEB_ACCESS_TOKEN_FILE), "utf8"),
  ).token;
  return {
    server,
    dataDir,
    calls,
    handlers,
    logs,
    base,
    token,
    tokenPath: join(dataDir, WEB_ACCESS_TOKEN_FILE),
    cleanup: async () => {
      await server.stop();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function readJson(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function listResult(sessionId, currentStateId) {
  return {
    sessionId,
    currentStateId,
    states: [],
    truncated: false,
    switchGuard: { canSwitch: true, running: false, remote: false },
  };
}

test("default listener binds loopback and requires the persisted token", async (t) => {
  const ctx = await startServer({
    handlers: {
      "session.list": () => ({ sessions: [] }),
      "session.states.list": ({ sessionId }) =>
        listResult(sessionId, "st-current"),
    },
  });
  t.after(ctx.cleanup);

  assert.equal(ctx.server.getInfo().host, "127.0.0.1");
  assert.equal(ctx.server.getInfo().host, WEB_ACCESS_DEFAULT_HOST);
  assert.ok(Number(new URL(ctx.base).port) > 0);

  assert.match(ctx.token, /^[A-Za-z0-9_-]{43,}$/);
  assert.ok(Buffer.from(ctx.token, "base64url").length >= 32);
  assert.equal(isValidWebAccessToken(ctx.token), true);
  if (process.platform !== "win32") {
    assert.equal((await stat(ctx.tokenPath)).mode & 0o777, 0o600);
  }

  const noAuthPage = await fetch(`${ctx.base}/`);
  assert.equal(noAuthPage.status, 401);
  assert.equal(noAuthPage.headers.get("cache-control"), "no-store");
  assert.deepEqual(await readJson(noAuthPage), {
    error: "unauthorized",
    code: "UNAUTHORIZED",
  });

  const wrongPage = await fetch(`${ctx.base}/?t=wrong-token`);
  assert.equal(wrongPage.status, 401);
  assert.deepEqual(await readJson(wrongPage), {
    error: "unauthorized",
    code: "UNAUTHORIZED",
  });

  const page = await fetch(`${ctx.base}/?t=${encodeURIComponent(ctx.token)}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  const setCookie = page.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.match(setCookie, new RegExp(`^${WEB_ACCESS_COOKIE_NAME}=`));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0];
  const html = await page.text();
  assert.match(html, /\/app\.js/);
  assert.match(html, /\/app\.css/);

  const staticNoAuth = await fetch(`${ctx.base}/app.js`);
  assert.equal(staticNoAuth.status, 401);
  const staticWithCookie = await fetch(`${ctx.base}/app.js`, {
    headers: { cookie },
  });
  assert.equal(staticWithCookie.status, 200);
  assert.match(staticWithCookie.headers.get("content-type"), /javascript/);
  assert.match(await staticWithCookie.text(), /\/api\/states\/switch/);
  const pageWithCookie = await fetch(`${ctx.base}/`, { headers: { cookie } });
  assert.equal(pageWithCookie.status, 200);

  const apiNoAuth = await fetch(`${ctx.base}/api/sessions`);
  assert.equal(apiNoAuth.status, 401);
  assert.deepEqual(await readJson(apiNoAuth), {
    error: "unauthorized",
    code: "UNAUTHORIZED",
  });
  const apiWrong = await fetch(`${ctx.base}/api/sessions`, {
    headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(apiWrong.status, 401);

  const apiBearer = await fetch(`${ctx.base}/api/states?sessionId=s1`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  assert.equal(apiBearer.status, 200);
  assert.equal(apiBearer.headers.get("cache-control"), "no-store");
  assert.deepEqual(await readJson(apiBearer), listResult("s1", "st-current"));

  const apiQuery = await fetch(
    `${ctx.base}/api/states?sessionId=s1&t=${encodeURIComponent(ctx.token)}`,
  );
  assert.equal(apiQuery.status, 200);
  const apiCookie = await fetch(`${ctx.base}/api/states?sessionId=s1`, {
    headers: { cookie },
  });
  assert.equal(apiCookie.status, 200);

  for (const entry of ctx.logs) {
    assert.ok(!JSON.stringify(entry).includes(ctx.token));
  }

  await ctx.server.stop();
  const restarted = new WebAccessServer({
    dataDir: ctx.dataDir,
    call: async () => ({}),
    port: 0,
  });
  await restarted.start();
  const persisted = JSON.parse(await readFile(ctx.tokenPath, "utf8")).token;
  assert.equal(persisted, ctx.token);
  await restarted.stop();
});

test("token rotation invalidates old credentials and logs no token", async (t) => {
  const ctx = await startServer({
    handlers: {
      "session.states.list": ({ sessionId }) =>
        listResult(sessionId, "st-current"),
    },
  });
  t.after(ctx.cleanup);

  const before = ctx.token;
  await ctx.server.rotateToken();
  const after = JSON.parse(await readFile(ctx.tokenPath, "utf8")).token;
  assert.notEqual(after, before);
  assert.equal(isValidWebAccessToken(after), true);
  if (process.platform !== "win32") {
    assert.equal((await stat(ctx.tokenPath)).mode & 0o777, 0o600);
  }

  const oldBearer = await fetch(`${ctx.base}/api/states?sessionId=s1`, {
    headers: { authorization: `Bearer ${before}` },
  });
  assert.equal(oldBearer.status, 401);
  const newBearer = await fetch(`${ctx.base}/api/states?sessionId=s1`, {
    headers: { authorization: `Bearer ${after}` },
  });
  assert.equal(newBearer.status, 200);

  assert.equal((await fetch(`${ctx.base}/?t=${before}`)).status, 401);
  assert.equal((await fetch(`${ctx.base}/?t=${after}`)).status, 200);

  for (const entry of ctx.logs) {
    const serialized = JSON.stringify(entry);
    assert.ok(!serialized.includes(before));
    assert.ok(!serialized.includes(after));
  }
});

test("API routes proxy existing host-core RPCs with exact parameters", async (t) => {
  const ctx = await startServer({
    handlers: {
      "session.list": {
        sessions: [
          { id: "s1", title: "One", projectPath: "C:/project", secret: "hide" },
          { id: "s2", title: "Two" },
          { title: "No id" },
        ],
      },
      "session.states.list": ({ sessionId }) =>
        listResult(sessionId, "st-current"),
      "session.states.preview": ({ sessionId, stateId }) => ({
        sessionId,
        stateId,
        edgeKind: "root",
        resourceDepth: 0,
        captureStatus: "complete",
        createdAt: "2026-01-01T00:00:00Z",
        transitionKind: "user",
      }),
      "session.states.switch": (params) => ({
        sessionId: params.sessionId,
        previousStateId: "st-current",
        currentStateId: params.stateId,
        stateId: params.stateId,
        restoredPaths: EMPTY_DELTA,
      }),
      "session.states.fork": (params) => ({
        sessionId: "forked-session",
        stateId: params.stateId,
      }),
      "session.rename": () => ({ ok: true }),
    },
  });
  t.after(ctx.cleanup);
  const auth = { authorization: `Bearer ${ctx.token}` };
  const postJson = (path, body) =>
    fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const sessionsResponse = await fetch(`${ctx.base}/api/sessions`, {
    headers: auth,
  });
  assert.equal(sessionsResponse.status, 200);
  assert.deepEqual(await readJson(sessionsResponse), {
    sessions: [
      { id: "s1", title: "One", projectPath: "C:/project" },
      { id: "s2", title: "Two", projectPath: null },
    ],
  });
  assert.deepEqual(ctx.calls.at(-1), { method: "session.list", params: {} });

  const statesResponse = await fetch(
    `${ctx.base}/api/states?sessionId=s1`,
    { headers: auth },
  );
  assert.deepEqual(await readJson(statesResponse), listResult("s1", "st-current"));
  assert.deepEqual(ctx.calls.at(-1), {
    method: "session.states.list",
    params: { sessionId: "s1" },
  });

  const previewResponse = await fetch(
    `${ctx.base}/api/states/preview?sessionId=s1&stateId=st-one`,
    { headers: auth },
  );
  assert.equal(previewResponse.status, 200);
  assert.deepEqual(ctx.calls.at(-1), {
    method: "session.states.preview",
    params: { sessionId: "s1", stateId: "st-one" },
  });

  ctx.calls.length = 0;
  const switchResponse = await postJson("/api/states/switch", {
    sessionId: "s1",
    stateId: "st-next",
  });
  assert.equal(switchResponse.status, 200);
  assert.deepEqual(ctx.calls, [
    {
      method: "session.states.list",
      params: { sessionId: "s1" },
    },
    {
      method: "session.states.switch",
      params: {
        sessionId: "s1",
        stateId: "st-next",
        expectedCurrentStateId: "st-current",
        confirmResourceRestore: false,
      },
    },
  ]);

  ctx.calls.length = 0;
  const confirmedSwitch = await postJson("/api/states/switch", {
    sessionId: "s1",
    stateId: "st-next",
    confirm: true,
    expectedCurrentStateId: "st-current",
  });
  assert.equal(confirmedSwitch.status, 200);
  assert.deepEqual(ctx.calls, [
    {
      method: "session.states.switch",
      params: {
        sessionId: "s1",
        stateId: "st-next",
        expectedCurrentStateId: "st-current",
        confirmResourceRestore: true,
      },
    },
  ]);

  ctx.calls.length = 0;
  const forkResponse = await postJson("/api/states/fork", {
    sessionId: "s1",
    stateId: "st-next",
    title: "My fork",
  });
  assert.equal(forkResponse.status, 200);
  assert.deepEqual(await readJson(forkResponse), {
    sessionId: "forked-session",
    stateId: "st-next",
  });
  assert.deepEqual(ctx.calls, [
    {
      method: "session.states.fork",
      params: {
        sessionId: "s1",
        stateId: "st-next",
        confirmResourceRestore: false,
      },
    },
    {
      method: "session.rename",
      params: { id: "forked-session", title: "My fork" },
    },
  ]);

  ctx.calls.length = 0;
  const confirmedFork = await postJson("/api/states/fork", {
    sessionId: "s1",
    stateId: "st-next",
    confirm: true,
  });
  assert.equal(confirmedFork.status, 200);
  assert.deepEqual(ctx.calls, [
    {
      method: "session.states.fork",
      params: {
        sessionId: "s1",
        stateId: "st-next",
        confirmResourceRestore: true,
      },
    },
  ]);
});

test("STATE_CONFLICT is returned unchanged and retry passes confirmResourceRestore", async (t) => {
  const conflict = {
    kind: "resource_drift",
    paths: ["notes.md", "plugin:demo:notes"],
    changedPaths: {
      added: ["notes.md"],
      modified: [],
      deleted: [],
      addedCount: 1,
      modifiedCount: 0,
      deletedCount: 0,
      truncated: false,
    },
    treeHash: "tree-new",
    expectedTreeHash: "tree-old",
  };
  let attempts = 0;
  const ctx = await startServer({
    handlers: {
      "session.states.list": ({ sessionId }) =>
        listResult(sessionId, "st-current"),
      "session.states.switch": (params) => {
        attempts += 1;
        if (!params.confirmResourceRestore) {
          throw Object.assign(new Error("managed directory drifted; confirmResourceRestore is required"), {
            code: 1008,
            errorCode: "STATE_CONFLICT",
            data: { errorCode: "STATE_CONFLICT", conflict },
          });
        }
        return {
          sessionId: "s1",
          previousStateId: "st-current",
          currentStateId: params.stateId,
          stateId: params.stateId,
          restoredPaths: EMPTY_DELTA,
          backupStateId: "st-backup",
        };
      },
    },
  });
  t.after(ctx.cleanup);
  const headers = {
    authorization: `Bearer ${ctx.token}`,
    "content-type": "application/json",
  };

  const first = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ sessionId: "s1", stateId: "st-target" }),
  });
  assert.equal(first.status, 409);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const firstBody = await readJson(first);
  assert.equal(firstBody.code, "STATE_CONFLICT");
  assert.match(firstBody.error, /drifted/);
  assert.deepEqual(firstBody.conflict, conflict);

  const retry = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      sessionId: "s1",
      stateId: "st-target",
      confirm: true,
      expectedCurrentStateId: "st-current",
    }),
  });
  assert.equal(retry.status, 200);
  assert.equal((await readJson(retry)).backupStateId, "st-backup");
  assert.equal(attempts, 2);
});

test("JSON endpoints validate content type, size limit, and body shape", async (t) => {
  const ctx = await startServer({
    handlers: {
      "session.states.list": ({ sessionId }) =>
        listResult(sessionId, "st-current"),
    },
  });
  t.after(ctx.cleanup);
  const auth = { authorization: `Bearer ${ctx.token}` };

  const unauth = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "x",
  });
  assert.equal(unauth.status, 401);

  const wrongType = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers: { ...auth, "content-type": "text/plain" },
    body: JSON.stringify({ sessionId: "s1", stateId: "st-one" }),
  });
  assert.equal(wrongType.status, 415);
  assert.equal((await readJson(wrongType)).code, "UNSUPPORTED_MEDIA_TYPE");

  const badJson = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json; charset=utf-8" },
    body: "{",
  });
  assert.equal(badJson.status, 400);
  assert.equal((await readJson(badJson)).code, "INVALID_PARAMS");

  const missing = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "s1" }),
  });
  assert.equal(missing.status, 400);
  assert.equal((await readJson(missing)).code, "INVALID_PARAMS");

  const invalidConfirm = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "s1",
      stateId: "st-one",
      confirm: "yes",
    }),
  });
  assert.equal(invalidConfirm.status, 400);

  const oversizedBody = JSON.stringify({
    sessionId: "s1",
    stateId: "st-one",
    padding: "x".repeat(MAX_WEB_ACCESS_BODY_BYTES + 1024),
  });
  assert.ok(Buffer.byteLength(oversizedBody) > MAX_WEB_ACCESS_BODY_BYTES);
  const oversized = await fetch(`${ctx.base}/api/states/switch`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: oversizedBody,
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get("cache-control"), "no-store");
  assert.equal((await readJson(oversized)).code, "PAYLOAD_TOO_LARGE");

  const tooLongTitle = await fetch(`${ctx.base}/api/states/fork`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "s1",
      stateId: "st-one",
      title: "x".repeat(81),
    }),
  });
  assert.equal(tooLongTitle.status, 400);
  assert.equal((await readJson(tooLongTitle)).code, "INVALID_PARAMS");

  const wrongMethod = await fetch(`${ctx.base}/api/states/switch`, {
    headers: auth,
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
});

async function findFreePort() {
  const probe = createNetServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("manager stays off by default, reports occupied ports, and starts/stops on demand", async (t) => {
  const dataDir = await makeDataDir();
  const blocker = createNetServer((_request, response) => response.end());
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolve);
  });
  const blockerAddress = blocker.address();
  const occupiedPort =
    typeof blockerAddress === "object" && blockerAddress
      ? blockerAddress.port
      : 0;
  const logs = [];
  const manager = new WebAccessManager({
    dataDir,
    call: async () => ({}),
    log: (level, message, data) =>
      logs.push({ level, message, data }),
  });
  t.after(async () => {
    await manager.stop();
    await new Promise((resolve) => blocker.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  const disabled = await manager.applySettings({});
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.running, false);
  assert.equal(disabled.error, null);
  assert.equal(existsSync(join(dataDir, WEB_ACCESS_TOKEN_FILE)), false);

  const lanDisabled = await manager.applySettings({
    webAccess: { enabled: false, port: 9000, lan: true },
  });
  assert.equal(lanDisabled.enabled, false);
  assert.equal(lanDisabled.host, "0.0.0.0");
  assert.equal(lanDisabled.running, false);

  const failed = await manager.applySettings({
    webAccess: { enabled: true, port: occupiedPort, lan: false },
  });
  assert.equal(failed.enabled, true);
  assert.equal(failed.running, false);
  assert.match(failed.error, new RegExp(`Port ${occupiedPort} is already in use`));
  assert.equal(manager.getStatus().enabled, true);
  assert.equal(manager.getAccessLink(), null);

  const freePort = await findFreePort();
  const running = await manager.applySettings({
    webAccess: { enabled: true, port: freePort, lan: false },
  });
  assert.equal(running.enabled, true);
  assert.equal(running.running, true);
  assert.equal(running.host, "127.0.0.1");
  assert.equal(running.url, `http://127.0.0.1:${freePort}/`);
  assert.equal(running.urls[0], running.url);
  assert.equal(running.error, null);

  const token = JSON.parse(
    await readFile(join(dataDir, WEB_ACCESS_TOKEN_FILE), "utf8"),
  ).token;
  assert.equal(
    manager.getAccessLink(),
    `http://127.0.0.1:${freePort}/?t=${encodeURIComponent(token)}`,
  );
  const response = await fetch(`${running.url}?t=${encodeURIComponent(token)}`);
  assert.equal(response.status, 200);

  const rotated = await manager.rotateToken();
  assert.equal(rotated.running, true);
  const nextToken = JSON.parse(
    await readFile(join(dataDir, WEB_ACCESS_TOKEN_FILE), "utf8"),
  ).token;
  assert.notEqual(nextToken, token);
  assert.equal(
    manager.getAccessLink(),
    `http://127.0.0.1:${freePort}/?t=${encodeURIComponent(nextToken)}`,
  );
  for (const entry of logs) {
    const serialized = JSON.stringify(entry);
    assert.ok(!serialized.includes(token));
    assert.ok(!serialized.includes(nextToken));
  }

  const stopped = await manager.applySettings({
    webAccess: { enabled: false, port: freePort, lan: false },
  });
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.running, false);
  assert.equal(stopped.url, null);
  assert.deepEqual(stopped.urls, []);
  assert.equal(manager.getAccessLink(), null);
});

test("share pages are public read-only GET routes with no web-access credential", async (t) => {
  const shareToken = "A".repeat(43);
  const html = "<!doctype html><html><body><h1>Shared</h1></body></html>";
  const ctx = await startServer({
    handlers: {
      "share.page": ({ token }) => {
        if (token !== shareToken) throw new Error("NOT_FOUND");
        return {
          share: { id: "sh1", scope: "transcript" },
          title: "Shared",
          scope: "transcript",
          html,
        };
      },
    },
  });
  t.after(ctx.cleanup);

  const page = await fetch(`${ctx.base}/share/${shareToken}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(page.headers.get("content-security-policy"), /style-src 'unsafe-inline'/);
  assert.equal(await page.text(), html);
  assert.deepEqual(ctx.calls.at(-1), {
    method: "share.page",
    params: { token: shareToken },
  });

  const missingToken = "B".repeat(43);
  const expiredToken = "E".repeat(43);
  const revokedToken = "R".repeat(43);
  for (const token of [missingToken, expiredToken, revokedToken]) {
    const missing = await fetch(`${ctx.base}/share/${token}`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await readJson(missing), {
      error: "share not found or expired",
      code: "NOT_FOUND",
    });
  }

  const post = await fetch(`${ctx.base}/share/${shareToken}`, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");

  const bad = await fetch(`${ctx.base}/share/not%20a%20token`);
  assert.equal(bad.status, 404);

  const before = ctx.calls.length;
  const traversal = await fetch(`${ctx.base}/share/..%2Fapi%2Fsessions`);
  assert.equal(traversal.status, 404);
  assert.equal(ctx.calls.length, before);

  const handler = new WebAccessRequestHandler({
    dataDir: ctx.dataDir,
    call: async () => ({ html }),
  });
  const relayed = await handler.handle({
    method: "GET",
    url: `/share/${shareToken}`,
    headers: {},
    transport: "relay",
  });
  assert.equal(relayed.status, 404);
});

test("share API routes expose only the matching read-only scope data", async (t) => {
  const token = "C".repeat(43);
  const transcript = {
    sessionId: "s1",
    title: "Shared transcript",
    messages: [{ id: "m1", role: "user", content: "hi", createdAt: "2026-12-27T00:00:00.000Z" }],
  };
  const view = {
    share: { id: "sh1", sessionId: "s1", scope: "transcript", viewCount: 0 },
    title: "Shared transcript",
    scope: "transcript",
    data: transcript,
  };
  const ctx = await startServer({
    handlers: {
      "share.page": () => {
        throw new Error("api must not count a page view");
      },
      "share.view": ({ token: supplied }) => {
        if (supplied !== token) throw new Error("NOT_FOUND");
        return view;
      },
    },
  });
  t.after(ctx.cleanup);

  const api = await fetch(`${ctx.base}/share/${token}/api/transcript`);
  assert.equal(api.status, 200);
  assert.match(api.headers.get("content-type"), /application\/json/);
  assert.equal(api.headers.get("cache-control"), "no-store");
  assert.deepEqual(await readJson(api), transcript);
  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(ctx.calls[0], { method: "share.view", params: { token } });

  const share = await fetch(`${ctx.base}/share/${token}/api/share`);
  assert.equal(share.status, 200);
  assert.deepEqual(await readJson(share), view);

  const wrongScope = await fetch(`${ctx.base}/share/${token}/api/stateTree`);
  assert.equal(wrongScope.status, 404);
  const unknown = await fetch(`${ctx.base}/share/${token}/api/unknown`);
  assert.equal(unknown.status, 404);
  const post = await fetch(`${ctx.base}/share/${token}/api/transcript`, {
    method: "POST",
  });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");
  assert.equal(ctx.calls.length, 3);

  const missing = await fetch(`${ctx.base}/share/${"D".repeat(43)}/api/transcript`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await readJson(missing), {
    error: "share not found or expired",
    code: "NOT_FOUND",
  });

  const handler = new WebAccessRequestHandler({
    dataDir: ctx.dataDir,
    call: async () => view,
  });
  const relayed = await handler.handle({
    method: "GET",
    url: `/share/${token}/api/transcript`,
    headers: {},
    transport: "relay",
  });
  assert.equal(relayed.status, 404);
});
