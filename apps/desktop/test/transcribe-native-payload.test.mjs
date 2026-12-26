import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const windowsX64 = process.platform === "win32" && process.arch === "x64";

test("Windows packaging excludes the Vulkan transcribe DLL and keeps CPU DLLs", () => {
  assert.ok(
    packageJson.build.win.files.includes(
      "!**/node_modules/@transcribe-cpp/**/ggml-vulkan.dll",
    ),
  );
  assert.ok(
    packageJson.build.win.files.every((pattern) => !/ggml-cpu/.test(pattern)),
    "CPU ggml backend DLLs must remain packageable",
  );
});

test(
  "the CPU-only transcribe payload loads only CPU backends and no Vulkan DLL",
  { skip: !windowsX64, timeout: 60_000 },
  async (t) => {
    const entryUrl = import.meta.resolve("transcribe-cpp");
    const requireFromPackage = createRequire(entryUrl);
    const sourceDir = dirname(
      requireFromPackage.resolve("@transcribe-cpp/win32-x64-cpu-vulkan/package.json"),
    );
    const sourceFiles = await readdir(sourceDir);
    assert.ok(sourceFiles.includes("ggml-vulkan.dll"), "expected the prebuilt package to contain Vulkan");
    assert.ok(
      sourceFiles.some((name) => /^ggml-cpu-.*\.dll$/.test(name)),
      "expected CPU ggml DLLs in the prebuilt package",
    );

    const tempDir = await mkdtemp(join(tmpdir(), "sekaiju-transcribe-cpu-only-"));
    t.after(() => rm(tempDir, { recursive: true, force: true }));
    for (const name of sourceFiles) {
      if (name === "ggml-vulkan.dll") continue;
      await cp(join(sourceDir, name), join(tempDir, name), { recursive: true });
    }

    const runner = join(tempDir, "verify-native.mjs");
    await writeFile(
      runner,
      [
        'import { execFileSync } from "node:child_process";',
        'const mod = await import(process.env.TRANSCRIBE_ENTRY);',
        'const backends = mod.getAvailableBackends();',
        'const command = "Get-Process -Id " + process.pid + " | Select-Object -ExpandProperty Modules | ForEach-Object { $_.ModuleName }";',
        'const modules = execFileSync("powershell", ["-NoProfile", "-Command", command], { encoding: "utf8" })',
        '  .split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean)',
        '  .filter((name) => /^(transcribe|ggml).*\\.dll$/i.test(name));',
        'console.log("__REPORT__" + JSON.stringify({',
        '  version: mod.version(),',
        '  backends: backends.map((entry) => ({ kind: entry.kind, deviceType: entry.deviceType, name: entry.name })),',
        '  cpu: mod.backendAvailable("cpu"),',
        '  vulkan: mod.backendAvailable("vulkan"),',
        '  modules,',
        '}));',
        '',
      ].join("\n"),
      "utf8",
    );

    const result = spawnSync(process.execPath, [runner], {
      cwd: dirname(fileURLToPath(entryUrl)),
      env: {
        ...process.env,
        TRANSCRIBE_LIBRARY: join(tempDir, "transcribe.dll"),
        TRANSCRIBE_ENTRY: entryUrl,
      },
      encoding: "utf8",
      timeout: 50_000,
    });
    assert.equal(result.status, 0, `native probe failed:\n${result.stderr}`);
    const reportLine = result.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("__REPORT__"));
    assert.ok(reportLine, `probe emitted no report:\n${result.stdout}`);
    const report = JSON.parse(reportLine.slice("__REPORT__".length));

    assert.equal(report.version.version, "0.2.2");
    assert.deepEqual(
      report.backends.map((entry) => entry.kind),
      ["cpu"],
      "the packaged CPU-only payload must not advertise a removed Vulkan backend",
    );
    assert.ok(report.backends.every((entry) => entry.deviceType === "cpu"));
    assert.equal(report.cpu, true);
    assert.equal(report.vulkan, false);
    assert.ok(report.modules.includes("transcribe.dll"));
    assert.ok(report.modules.includes("ggml.dll"));
    assert.ok(report.modules.includes("ggml-base.dll"));
    assert.ok(report.modules.some((name) => /^ggml-cpu-/i.test(name)));
    assert.equal(
      report.modules.some((name) => /^ggml-vulkan\.dll$/i.test(name)),
      false,
    );
  },
);
