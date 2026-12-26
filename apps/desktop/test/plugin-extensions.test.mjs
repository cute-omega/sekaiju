import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

const hostEntry = join(here, "../electron/main/plugin-host-process.mjs");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

async function writePlugin(root, id, requiresExtensions, main) {
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.1.0",
      main: "main.js",
      requiresExtensions,
    }),
    "utf8",
  );
  await writeFile(join(root, "main.js"), main, "utf8");
}

test("plugin host exposes implemented extension capabilities", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-plugin-extensions-"));
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess: forkPluginProcess,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    await rm(temp, { recursive: true, force: true });
  });
  const dir = join(temp, "supported");
  await writePlugin(
    dir,
    "acme.supported",
    ["sekaiju.stateResources/1"],
    `module.exports = {
      async onLoad() {
        const capabilities = await pi.plugin.getCapabilities();
        await pi.ui.showToast(JSON.stringify(capabilities));
      },
    };`,
  );
  const manifest = await runtime.loadFromPath(dir);
  assert.deepEqual(manifest.requiresExtensions, ["sekaiju.stateResources/1"]);
  const reported = runtime.drainToasts().map((message) => JSON.parse(message));
  assert.deepEqual(reported, [{ extensions: ["sekaiju.stateResources/1"] }]);
});

test("unknown requiresExtensions is refused with EXTENSION_UNSUPPORTED", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-plugin-extensions-unsupported-"));
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess: forkPluginProcess,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    await rm(temp, { recursive: true, force: true });
  });
  const dir = join(temp, "unsupported");
  await writePlugin(
    dir,
    "acme.unsupported",
    ["acme.futureThing/1"],
    "module.exports = { async onLoad() {} };",
  );
  await assert.rejects(
    runtime.loadFromPath(dir),
    (error) => {
      assert.equal(error.code, "EXTENSION_UNSUPPORTED");
      assert.match(error.message, /acme\.futureThing\/1/);
      return true;
    },
  );
  assert.equal(runtime.listLoaded().length, 0);
});
