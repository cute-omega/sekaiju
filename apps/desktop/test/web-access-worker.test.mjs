import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import worker, {
  RelayDurableObject,
} from "../../../workers/web-access-relay/src/index.js";
import {
  APP_CSS,
  APP_JS,
  INDEX_HTML,
} from "../../../workers/web-access-relay/src/generated/static.js";

const execFileAsync = promisify(execFile);

const [sourceHtml, sourceJs, sourceCss, workerSource, coreSource] =
  await Promise.all([
    readFile(new URL("../resources/web-access/index.html", import.meta.url), "utf8"),
    readFile(new URL("../resources/web-access/app.js", import.meta.url), "utf8"),
    readFile(new URL("../resources/web-access/app.css", import.meta.url), "utf8"),
    readFile(
      new URL("../../../workers/web-access-relay/src/index.js", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../../../workers/web-access-relay/src/core.ts", import.meta.url),
      "utf8",
    ),
  ]);

function fakeEnv() {
  const forwarded = [];
  const names = [];
  const env = {
    RELAY: {
      idFromName(name) {
        names.push(name);
        return "relay-id";
      },
      get(id) {
        return {
          async fetch(request) {
            forwarded.push({ id, url: request.url, method: request.method });
            return new Response("durable-object", {
              status: 200,
              headers: { "x-relay-do": "true" },
            });
          },
        };
      },
    },
  };
  return { env, forwarded, names };
}

test("worker static bundle matches apps/desktop/resources/web-access", async () => {
  assert.equal(INDEX_HTML, sourceHtml);
  assert.equal(APP_JS, sourceJs);
  assert.equal(APP_CSS, sourceCss);
  const { stdout } = await execFileAsync(
    process.execPath,
    ["scripts/sync-static.mjs", "--check"],
    {
      cwd: fileURLToPath(
        new URL("../../../workers/web-access-relay/", import.meta.url),
      ),
    },
  );
  assert.match(stdout, /synchronized/);
});

test("worker serves health, the static state-tree page, and routes WS/pair to the Durable Object", async () => {
  const { env, forwarded, names } = fakeEnv();

  const health = await worker.fetch(
    new Request("https://relay.example.test/health"),
    env,
  );
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.deepEqual(await health.json(), {
    ok: true,
    service: "web-access-relay",
    version: 1,
  });

  for (const [path, expected, contentType] of [
    ["/", sourceHtml, /text\/html/],
    ["/index.html", sourceHtml, /text\/html/],
    ["/app.js", sourceJs, /javascript/],
    ["/app.css", sourceCss, /text\/css/],
  ]) {
    const response = await worker.fetch(
      new Request(`https://relay.example.test${path}`),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected);
    assert.match(response.headers.get("content-type"), contentType);
    assert.equal(response.headers.get("cache-control"), "no-store");
    if (path === "/" || path === "/index.html") {
      const csp = response.headers.get("content-security-policy") ?? "";
      assert.match(csp, /connect-src 'self' ws: wss:/);
      assert.match(csp, /script-src 'self'/);
    }
  }

  const wrongStaticMethod = await worker.fetch(
    new Request("https://relay.example.test/", { method: "POST" }),
    env,
  );
  assert.equal(wrongStaticMethod.status, 405);
  assert.equal(wrongStaticMethod.headers.get("allow"), "GET");

  const pair = await worker.fetch(
    new Request("https://relay.example.test/pair", {
      method: "POST",
      body: "{}",
    }),
    env,
  );
  assert.equal(pair.status, 200);
  assert.equal(await pair.text(), "durable-object");
  assert.equal(pair.headers.get("x-relay-do"), "true");
  assert.deepEqual(forwarded.at(-1), {
    id: "relay-id",
    url: "https://relay.example.test/pair",
    method: "POST",
  });
  assert.deepEqual(names, ["web-access-relay"]);

  const wrongPairMethod = await worker.fetch(
    new Request("https://relay.example.test/pair"),
    env,
  );
  assert.equal(wrongPairMethod.status, 405);
  assert.equal(wrongPairMethod.headers.get("allow"), "POST");

  const wsWithoutUpgrade = await worker.fetch(
    new Request("https://relay.example.test/ws?role=host&room=r&token=t"),
    env,
  );
  assert.equal(wsWithoutUpgrade.status, 426);
  assert.equal((await wsWithoutUpgrade.json()).code, "UPGRADE_REQUIRED");

  const wsUpgrade = await worker.fetch(
    new Request("https://relay.example.test/ws?role=host&room=r&token=t", {
      headers: { Upgrade: "websocket" },
    }),
    env,
  );
  assert.equal(wsUpgrade.status, 200);
  assert.equal(forwarded.at(-1).url, "https://relay.example.test/ws?role=host&room=r&token=t");

  const missing = await worker.fetch(
    new Request("https://relay.example.test/nope"),
    env,
  );
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "NOT_FOUND");

  assert.doesNotMatch(workerSource, /console\./);
  assert.doesNotMatch(coreSource, /console\./);
});

test("Durable Object pair endpoint uses the shared room state and persists snapshots", async () => {
  const store = new Map();
  const state = {
    storage: {
      async get(key) {
        return store.get(key);
      },
      async put(key, value) {
        store.set(key, value);
      },
    },
    blockConcurrencyWhile(callback) {
      return callback();
    },
  };
  const first = new RelayDurableObject(state, {});
  await first.ready;
  const hostPeer = { id: "host-1", send() {}, close() {} };
  assert.equal(first.hub.attachHost("room-do", "device-do", hostPeer).ok, true);
  assert.equal(
    first.hub.registerPairingCodeForHost(
      "host-1",
      "ABCD2345",
      Date.now() + 10 * 60 * 1000,
    ).ok,
    true,
  );
  const pair = await first.fetch(
    new Request("https://relay.example.test/pair", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.5",
      },
      body: JSON.stringify({ code: "abcd-2345" }),
    }),
  );
  assert.equal(pair.status, 200);
  assert.equal(pair.headers.get("cache-control"), "no-store");
  const paired = await pair.json();
  assert.equal(paired.room, "room-do");
  assert.match(paired.clientToken, /^[A-Za-z0-9_-]{43,}$/);
  assert.ok(store.has("relay-state"));
  const snapshot = store.get("relay-state");
  assert.equal(snapshot.rooms["room-do"].deviceToken, "device-do");
  assert.equal(
    typeof snapshot.rooms["room-do"].clientTokens[paired.clientToken],
    "string",
  );
  assert.equal(snapshot.rooms["room-do"].pairingCode, null);

  const secondPair = await first.fetch(
    new Request("https://relay.example.test/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "ABCD2345" }),
    }),
  );
  assert.equal(secondPair.status, 400);
  assert.equal((await secondPair.json()).code, "PAIR_CODE_INVALID");

  const invalidJson = await first.fetch(
    new Request("https://relay.example.test/pair", {
      method: "POST",
      body: "{",
    }),
  );
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).code, "INVALID_PARAMS");

  // A new DO instance restores the room and issued token from storage.
  const restored = new RelayDurableObject(state, {});
  await restored.ready;
  assert.equal(restored.hub.preflightHost("room-do", "device-do").ok, true);
  assert.equal(restored.hub.preflightHost("room-do", "wrong-device").ok, false);
  // Host is offline after restart, so a client cannot attach until it reconnects.
  assert.equal(
    restored.hub.preflightClient("room-do", paired.clientToken).ok,
    false,
  );
  restored.hub.attachHost("room-do", "device-do", {
    id: "host-2",
    send() {},
    close() {},
  });
  const preflight = restored.hub.preflightClient("room-do", paired.clientToken);
  assert.equal(preflight.ok, true);
});
