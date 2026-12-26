import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { CuaHelperClient, CuaHelperError } = await import(
  "../electron/main/computer-use/helper-client.ts"
);
const { ComputerUseManager } = await import(
  "../electron/main/computer-use/manager.ts"
);

const echoHelperSource = `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.request.action === "fail") {
    process.stdout.write(JSON.stringify({ id: message.id, ok: false, errorCode: "SCREEN_LOCKED", error: "locked" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: message.id, ok: true, result: { echoed: message.request.action } }) + "\\n");
  }
});
`;

test("helper client speaks NDJSON with a persistent helper process", async () => {
  const client = new CuaHelperClient({
    command: process.execPath,
    args: ["-e", echoHelperSource],
  });
  try {
    assert.deepEqual(await client.request({ action: "move", x: 1, y: 2 }), {
      echoed: "move",
    });
    assert.equal(client.isRunning(), true);
    await assert.rejects(
      client.request({ action: "fail" }),
      (error) =>
        error instanceof CuaHelperError &&
        error.code === "SCREEN_LOCKED" &&
        /locked/.test(error.message),
    );
  } finally {
    client.stop();
  }
  assert.equal(client.isRunning(), false);
});

function hangingHelper() {
  let stopped = 0;
  const requests = [];
  let releaseStart;
  const firstStarted = new Promise((resolve) => {
    releaseStart = resolve;
  });
  return {
    get stopped() {
      return stopped;
    },
    requests,
    firstStarted,
    isRunning: () => stopped === 0,
    stop() {
      stopped += 1;
    },
    request(request) {
      requests.push(request);
      if (request.action === "move") {
        releaseStart();
        return new Promise(() => undefined);
      }
      return Promise.resolve({ helperResult: request.action });
    },
  };
}

test("disabled computer use rejects before touching the helper", async () => {
  const helper = hangingHelper();
  const manager = new ComputerUseManager({
    platform: "win32",
    createHelper: () => helper,
  });
  manager.applySettings({ enabled: false, emergencyStopShortcut: true });
  await assert.rejects(
    manager.execute({ action: "move", x: 1, y: 2 }),
    (error) => error.code === "CAPABILITY_UNAVAILABLE",
  );
  assert.equal(helper.requests.length, 0);
  assert.equal(manager.getSettings().enabled, false);
  manager.dispose();
});

test("emergency stop cancels active and queued actions, disables use, and notifies host", async () => {
  const helper = hangingHelper();
  const registered = new Map();
  const unregistered = [];
  const hostCalls = [];
  const disabledPatches = [];
  const notices = [];
  const manager = new ComputerUseManager({
    platform: "win32",
    createHelper: () => helper,
    registerShortcut: (accelerator, handler) => {
      registered.set(accelerator, handler);
      return true;
    },
    unregisterShortcut: (accelerator) => unregistered.push(accelerator),
    callHost: async (method, params) => {
      hostCalls.push({ method, params });
      return { ok: true, disabled: true, messages: [] };
    },
    onSettingsDisabled: (settings) => disabledPatches.push(settings),
    onSystemMessages: (messages) => notices.push(...messages),
  });
  manager.applySettings({ enabled: true, emergencyStopShortcut: true });
  assert.equal(registered.has("CommandOrControl+Alt+Escape"), true);

  const active = manager.execute(
    { action: "move", x: 10, y: 20 },
    { sessionId: "s1", toolCallId: "c1", requestId: "r1" },
  );
  const queued = manager.execute(
    { action: "click", x: 10, y: 20 },
    { sessionId: "s1", toolCallId: "c2", requestId: "r2" },
  );
  await helper.firstStarted;
  const stopping = manager.emergencyStop();
  await assert.rejects(active, (error) => error.code === "TOOL_ABORTED");
  await assert.rejects(queued, (error) => error.code === "TOOL_ABORTED");
  await stopping;

  assert.equal(helper.stopped >= 1, true);
  assert.equal(manager.getSettings().enabled, false);
  assert.deepEqual(disabledPatches, [
    {
      enabled: false,
      emergencyStopShortcut: true,
      liveView: false,
      overlay: true,
    },
  ]);
  assert.deepEqual(hostCalls, [
    { method: "computer.emergencyStop", params: { sessionIds: ["s1"] } },
  ]);
  assert.deepEqual(notices, []);
  assert.equal(manager.getStatus().helperRunning, false);
  await assert.rejects(
    manager.execute({ action: "list_windows" }),
    (error) => error.code === "CAPABILITY_UNAVAILABLE",
  );
  assert.equal(manager.getStatus().emergencyStopRegistered, true);
  manager.dispose();
  assert.equal(unregistered.includes("CommandOrControl+Alt+Escape"), true);
});

test("host request bridge resolves success and stable error codes", async () => {
  const helper = hangingHelper();
  const manager = new ComputerUseManager({
    platform: "win32",
    createHelper: () => helper,
  });
  const resolved = [];
  manager.applySettings({ enabled: true, emergencyStopShortcut: true });
  await manager.handleHostRequest(
    {
      requestId: "r1",
      sessionId: "s1",
      toolCallId: "c1",
      request: { action: "list_windows" },
    },
    async (payload) => {
      resolved.push(payload);
    },
  );
  assert.deepEqual(resolved.at(-1), {
    ok: true,
    result: { helperResult: "list_windows" },
  });
  manager.applySettings({ enabled: false, emergencyStopShortcut: true });
  await manager.handleHostRequest(
    {
      requestId: "r2",
      sessionId: "s1",
      toolCallId: "c2",
      request: { action: "list_windows" },
    },
    async (payload) => {
      resolved.push(payload);
    },
  );
  assert.deepEqual(resolved.at(-1), {
    ok: false,
    errorCode: "CAPABILITY_UNAVAILABLE",
    error: "Computer use is disabled in Settings",
  });
  manager.dispose();
});

test("non-Windows backends report unsupported and reject actions", async () => {
  const manager = new ComputerUseManager({ platform: "linux" });
  manager.applySettings({ enabled: true, emergencyStopShortcut: true });
  assert.equal(manager.getStatus().supported, false);
  assert.equal(manager.getStatus().backend, "unsupported");
  assert.deepEqual(await manager.execute({ action: "list_windows" }), {
    windows: [],
  });
  await assert.rejects(
    manager.execute({ action: "move", x: 1, y: 2 }),
    (error) => error.code === "NOT_SUPPORTED",
  );
  manager.dispose();
});

test("screenshot helper paths are read into base64 and the temp file is removed", async () => {
  const { mkdtemp, writeFile, access } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "pi-cua-test-"));
  const tempPath = join(directory, "shot.png");
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  await writeFile(tempPath, png);
  const helper = {
    isRunning: () => true,
    stop() {},
    request() {
      return Promise.resolve({
        tempPath,
        width: 10,
        height: 20,
        display: "all",
        displayCount: 2,
      });
    },
  };
  const manager = new ComputerUseManager({
    platform: "win32",
    createHelper: () => helper,
  });
  manager.applySettings({ enabled: true, emergencyStopShortcut: true });
  const result = await manager.execute({ action: "screenshot", display: "all" });
  assert.equal(result.pngBase64, png.toString("base64"));
  assert.equal(result.displayCount, 2);
  await assert.rejects(access(tempPath));
  manager.dispose();
});

test(
  "Windows PowerShell helper DryRun validates input actions and writes a real PNG",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { spawn } = await import("node:child_process");
    const { readFile, unlink } = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    const scriptPath = fileURLToPath(
      new URL("../resources/cua/win-cua.ps1", import.meta.url),
    );
    const child = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-DryRun",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const replies = new Map();
    let buffer = "";
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("helper DryRun timed out")),
        30_000,
      );
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const reply = JSON.parse(line);
          replies.set(String(reply.id), reply);
          if (replies.size === 9) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
      child.on("error", reject);
    });
    try {
      child.stdin.write(
        JSON.stringify({ id: "1", request: { action: "type", text: "hello" } }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({
          id: "2",
          request: { action: "key", keys: ["ctrl", "shift", "s"] },
        }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({ id: "3", request: { action: "click", x: 10, y: 20 } }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({ id: "4", request: { action: "screenshot", display: "all" } }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({ id: "5", request: { action: "list_windows" } }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({ id: "6", request: { action: "move", x: 10, y: 20 } }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({
          id: "7",
          request: { action: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 },
        }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({
          id: "8",
          request: { action: "scroll", x: 1, y: 2, deltaY: -2 },
        }) + "\n",
      );
      child.stdin.write(
        JSON.stringify({ id: "9", request: { action: "wait", ms: 25 } }) + "\n",
      );
      await done;
      assert.equal(replies.get("1").ok, true);
      assert.equal(replies.get("1").result.textLength, 5);
      assert.deepEqual(replies.get("2").result.keys, ["ctrl", "shift", "s"]);
      assert.equal(replies.get("3").result.dryRun, true);
      assert.equal(replies.get("3").result.detail, undefined);
      assert.equal(replies.get("3").result.count, 1);
      assert.equal(replies.get("5").ok, true);
      assert.ok(Array.isArray(replies.get("5").result.windows));
      assert.equal(replies.get("6").result.dryRun, true);
      assert.equal(replies.get("7").result.button, "left");
      assert.equal(replies.get("8").result.deltaY, -2);
      assert.equal(replies.get("9").result.ms, 25);
      const screenshot = replies.get("4");
      // A locked workstation makes CopyFromScreen fail with "句柄无效" — an
      // environment precondition (nobody is at the desktop), not a helper
      // regression; skip so the rest of the suite does not carry a fake red.
      if (
        screenshot.ok !== true &&
        /句柄无效|invalid handle|CopyFromScreen/i.test(JSON.stringify(screenshot))
      ) {
        t.skip("workstation is locked: screenshot cannot reach the desktop (invalid handle)");
        return;
      }
      assert.equal(screenshot.ok, true, JSON.stringify(screenshot));
      assert.ok(screenshot.result.width > 0);
      assert.ok(screenshot.result.height > 0);
      const png = await readFile(screenshot.result.tempPath);
      assert.deepEqual(
        [...png.subarray(0, 8)],
        [137, 80, 78, 71, 13, 10, 26, 10],
      );
      assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
      assert.equal(png.readUInt32BE(16), screenshot.result.width);
      assert.equal(png.readUInt32BE(20), screenshot.result.height);
      await unlink(screenshot.result.tempPath).catch(() => undefined);
    } finally {
      child.stdin.end();
      child.kill();
    }
  },
);
