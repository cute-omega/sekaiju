import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [html, js, css] = await Promise.all([
  readFile(new URL("../resources/web-access/index.html", import.meta.url), "utf8"),
  readFile(new URL("../resources/web-access/app.js", import.meta.url), "utf8"),
  readFile(new URL("../resources/web-access/app.css", import.meta.url), "utf8"),
]);

test("static web access client files exist and include the session tree controls", () => {
  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/app\.css" \/>/);
  assert.match(html, /id="session-select"/);
  assert.match(html, /id="conflict"/);
  assert.match(html, /id="switch-selected"/);
  assert.match(html, /id="fork-selected"/);
  assert.match(html, /id="guard"/);
  assert.match(html, /id="viewport"/);
  assert.match(html, /id="transport-badge"/);
  assert.match(html, /data-transport="direct"/);
  assert.match(html, /id="pairing"/);
  assert.match(html, /id="pair-form"/);
  assert.match(html, /id="pair-code"/);
  assert.match(html, /id="re-pair"/);
});

test("web client routes use the authenticated state-tree API and conflict retry", () => {
  for (const route of [
    "/api/sessions",
    "/api/states?",
    "/api/states/preview?",
    "/api/states/switch",
    "/api/states/fork",
  ]) {
    assert.ok(js.includes(route), `missing ${route}`);
  }
  assert.match(js, /new URLSearchParams\(window\.location\.search\)\.get\("t"\)/);
  assert.match(js, /headers\.Authorization = `Bearer \$\{urlToken\}`/);
  assert.match(js, /credentials: "same-origin"/);
  assert.match(js, /cache: "no-store"/);
  assert.match(js, /get\("session"\)/);
  assert.match(js, /history\.replaceState/);
  assert.match(js, /addEventListener\("dblclick"/);
  assert.match(js, /event\.key === "Enter"/);
  assert.match(js, /STATE_CONFLICT/);
  assert.match(js, /confirm/);
  assert.match(js, /previewCache/);
  assert.match(js, /providers/);
  assert.match(js, /captureError/);
  assert.match(js, /lastAssistantPreview/);
  assert.match(js, /RELAY_STORAGE_KEY = "pi-web-access-relay"/);
  assert.match(js, /window\.localStorage/);
  assert.doesNotMatch(js, /sessionStorage/);
  assert.doesNotMatch(js, /localStorage\.setItem\([^)]*urlToken/);
  assert.match(js, /TRANSPORT_KINDS[\s\S]*DIRECT: "direct"[\s\S]*RELAY: "relay"[\s\S]*P2P: "p2p"/);
  assert.match(js, /dom\.transportBadge\.textContent = formatted\.label/);
  assert.match(js, /dom\.transportBadge\.dataset\.transport = formatted\.kind/);
  assert.match(js, /dom\.transportBadge\.dataset\.state = formatted\.state/);
  assert.match(js, /function createDirectTransport/);
  assert.match(js, /function createRelayTransport/);
  assert.match(js, /RELAY_FRAME_VERSION = 1/);
  assert.match(js, /type: "req"/);
  assert.match(js, /Authorization = `Bearer \$\{accessToken\}`/);
  assert.match(js, /event === "grant"/);
  assert.doesNotMatch(js, /innerHTML/);
});

test("web client reproduces layout rules, localization, and responsive theme", () => {
  assert.match(js, /COLUMN_WIDTH = 232/);
  assert.match(js, /ROW_HEIGHT = 112/);
  assert.match(js, /STAGE_PADDING = 32/);
  assert.match(js, /Math\.round\(Number\(state\.resourceDepth\)/);
  assert.match(js, /state\.edgeKind === "root"/);
  assert.match(js, /state\.edgeKind === "resources"/);
  assert.match(js, /startsWith\("zh"\)/);
  assert.match(js, /归元千树/);
  assert.match(js, /会话状态树/);
  assert.match(js, /\ben: \{/);
  assert.match(js, /\bzh: \{/);

  assert.match(css, /prefers-color-scheme/);
  assert.match(css, /border-radius/);
  assert.match(css, /\.preview\s*\{[\s\S]*position: absolute/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(css, /position: fixed/);
});
