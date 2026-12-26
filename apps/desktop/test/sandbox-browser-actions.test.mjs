import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const actions = await import("../electron/main/sandbox-browser-actions.ts");

function fakeWebContents() {
  const wc = {
    url: "https://start.test/",
    title: "Start",
    loaded: [],
    reloads: 0,
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => true,
      goBack() {
        wc.url = "https://back.test/";
      },
      goForward() {
        wc.url = "https://forward.test/";
      },
    },
    getURL() {
      return wc.url;
    },
    getTitle() {
      return wc.title;
    },
    reload() {
      wc.reloads += 1;
    },
    async loadURL(url) {
      wc.loaded.push(url);
      wc.url = url;
      wc.title = `Title ${url}`;
    },
  };
  return wc;
}

function fakeCdp(overrides = {}) {
  const calls = [];
  const cdp = {
    calls,
    async screenshot(_wc, input) {
      calls.push({ method: "screenshot", input });
      return { mimeType: "image/jpeg", data: "c2hvdA==" };
    },
    async evaluate(_wc, expression) {
      calls.push({ method: "evaluate", expression });
      if (overrides.evaluate) return overrides.evaluate(expression);
      if (expression.includes("rect.left")) return { x: 40, y: 50 };
      if (expression.includes("isContentEditable")) return { ok: true };
      return "page";
    },
    async send(_wc, method, params) {
      calls.push({ method, params });
      return {};
    },
  };
  return cdp;
}

test("normalizes only http(s) address-bar input", () => {
  assert.equal(actions.normalizeBrowserUrl("example.com/a"), "http://example.com/a");
  assert.equal(actions.normalizeBrowserUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(actions.normalizeBrowserUrl("javascript:alert(1)"), null);
  assert.equal(actions.normalizeBrowserUrl("file:///tmp/x"), null);
  assert.equal(actions.normalizeBrowserUrl("   "), null);
  assert.equal(actions.normalizeBrowserUrl("https://exa mple.com"), null);
});

test("truncates page text to 20KB on UTF-8 boundaries", () => {
  const ascii = "a".repeat(20 * 1024 + 10);
  const cut = actions.truncatePageText(ascii);
  assert.equal(cut.truncated, true);
  assert.ok(new TextEncoder().encode(cut.content).byteLength <= 20 * 1024);
  assert.match(cut.content, /\[truncated\]$/);
  const cjk = "中".repeat(12 * 1024);
  const cutCjk = actions.truncatePageText(cjk);
  assert.equal(cutCjk.truncated, true);
  assert.ok(new TextEncoder().encode(cutCjk.content).byteLength <= 20 * 1024);
  assert.deepEqual(actions.truncatePageText("short"), { content: "short", truncated: false });
});

test("navigate, back, forward, reload, and screenshot dispatch through the shared page", async () => {
  const wc = fakeWebContents();
  const cdp = fakeCdp();
  const nav = await actions.performBrowserAction(cdp, wc, {
    action: "navigate",
    url: "https://example.com/path",
  });
  assert.deepEqual(wc.loaded, ["https://example.com/path"]);
  assert.equal(nav.url, "https://example.com/path");
  await assert.rejects(
    actions.performBrowserAction(cdp, wc, { action: "navigate", url: "javascript:alert(1)" }),
    (error) => error.code === "INVALID_ARGUMENT",
  );

  await actions.performBrowserAction(cdp, wc, { action: "back" });
  assert.equal(wc.getURL(), "https://back.test/");
  await actions.performBrowserAction(cdp, wc, { action: "forward" });
  assert.equal(wc.getURL(), "https://forward.test/");
  await actions.performBrowserAction(cdp, wc, { action: "reload" });
  assert.equal(wc.reloads, 1);

  const shot = await actions.performBrowserAction(cdp, wc, { action: "screenshot" });
  assert.equal(shot.mimeType, "image/jpeg");
  assert.equal(shot.data, "c2hvdA==");
  assert.equal(cdp.calls.filter((call) => call.method === "screenshot").length, 1);
});

test("click, type, and key dispatch input events through CDP", async () => {
  const wc = fakeWebContents();
  const cdp = fakeCdp();
  const clicked = await actions.performBrowserAction(cdp, wc, {
    action: "click",
    selector: "#submit",
  });
  assert.equal(clicked.url, "https://start.test/");
  const evalCall = cdp.calls.find((call) => call.method === "evaluate");
  assert.match(evalCall.expression, /#submit/);
  const mouseCalls = cdp.calls.filter((call) => call.method === "Input.dispatchMouseEvent");
  assert.equal(mouseCalls.length, 2);
  assert.equal(mouseCalls[0].params.x, 40);
  assert.equal(mouseCalls[0].params.y, 50);
  assert.equal(mouseCalls[0].params.type, "mousePressed");

  await actions.performBrowserAction(cdp, wc, {
    action: "click",
    text: "Sign in",
  });
  assert.match(
    cdp.calls.filter((call) => call.method === "evaluate").at(-1).expression,
    /Sign in/,
  );

  await actions.performBrowserAction(cdp, wc, {
    action: "type",
    selector: "#email",
    text: "alice@example.com",
  });
  const insert = cdp.calls.find((call) => call.method === "Input.insertText");
  assert.equal(insert.params.text, "alice@example.com");

  await actions.performBrowserAction(cdp, wc, { action: "key", combo: "ctrl+shift+s" });
  const keys = cdp.calls.filter((call) => call.method === "Input.dispatchKeyEvent");
  assert.equal(keys.length, 2);
  assert.equal(keys[0].params.type, "keyDown");
  assert.equal(keys[0].params.modifiers, 2 | 8);
  assert.equal(keys[0].params.key, "S");
  assert.equal(keys[0].params.code, "KeyS");
  assert.equal(keys[1].params.type, "keyUp");
});

test("missing click targets fail with NOT_FOUND", async () => {
  const wc = fakeWebContents();
  const cdp = fakeCdp({ evaluate: () => ({ error: "NOT_FOUND" }) });
  await assert.rejects(
    actions.performBrowserAction(cdp, wc, { action: "click", selector: "#gone" }),
    (error) => error.code === "NOT_FOUND",
  );
});

test("read_page returns bounded text, links, and dom representations", async () => {
  for (const format of ["text", "links", "dom"]) {
    const wc = fakeWebContents();
    const long = `${format}:${"x".repeat(22_000)}`;
    const cdp = fakeCdp({ evaluate: () => long });
    const result = await actions.performBrowserAction(cdp, wc, {
      action: "read_page",
      format,
    });
    assert.equal(result.truncated, true);
    assert.ok(new TextEncoder().encode(result.content).byteLength <= 20 * 1024);
    assert.equal(result.url, "https://start.test/");
  }
});
