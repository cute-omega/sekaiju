import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionLaunchRuntime } = await import("../electron/main/runtime/session-launch.ts");

const root = mkdtempSync(join(tmpdir(), "sekaiju-csp-"));
const dataDir = join(root, "data");
const projectWithPi = join(root, "project-with-pi");
const projectWithoutPi = join(root, "project-without-pi");
mkdirSync(join(dataDir, "imported", "pi", "agent"), { recursive: true });
mkdirSync(join(projectWithPi, ".pi"), { recursive: true });
mkdirSync(projectWithoutPi, { recursive: true });
writeFileSync(join(dataDir, "imported", "pi", "agent", "SYSTEM.md"), "GLOBAL-PERSONA");
writeFileSync(join(dataDir, "imported", "pi", "agent", "APPEND_SYSTEM.md"), "GLOBAL-APPEND");
writeFileSync(join(projectWithPi, ".pi", "SYSTEM.md"), "PROJECT-PERSONA");
writeFileSync(join(projectWithPi, ".pi", "APPEND_SYSTEM.md"), "PROJECT-APPEND");

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
const provider = {
  id: "fixture-provider", vendorKey: "fixture", name: "Fixture", enabled: true,
  authKind: "none", baseUrl: "http://127.0.0.1:1/v1", apiStyle: "openai-chat",
  models: [{ id: "parent", thinkingLevels: ["off"] }],
};

function launchRuntime(projectPath) {
  return createSessionLaunchRuntime({
    runtimeState: { host: {
      isAvailable: () => true,
      call: async (method) => {
        if (method === "commandShells.list") return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return {};
        if (method === "agents.active") return { subagents: [] };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "project.memory.get") return {};
        throw new Error(`Unexpected host call ${method}`);
      },
    } },
    logger: { app() {} }, userMcp: { setRecords() {}, toolsForProject: async () => [] },
    plugins: { listLoaded: () => [], getSkills: () => [], getTools: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir, vendorOAuth: {},
    modelsDevCatalog: { configureAccount: () => {}, ensureLoaded: async () => {}, findModel: () => undefined },
    getWorkspacePath: () => projectPath, pluginActiveInProject: () => true,
    bindingForModel: (row, id) => row.models.find((m) => m.id === id),
    effectiveSubagentModelConfig: () => ({}),
    normalizeThinkingLevel: () => "off",
  });
}

async function launchParams(runtime, projectPath) {
  const launch = await runtime.resolveAgentRuntimeLaunch("session", {
    providerId: provider.id, modelId: "parent", projectPath,
  }, {});
  return launch.sidecarParams;
}

test("launch imports project .pi once into the data directory and never re-reads it", async (t) => {
  const runtime = launchRuntime(projectWithPi);
  const first = await launchParams(runtime, projectWithPi);
  assert.equal(first.customSystemPrompt?.replace, "PROJECT-PERSONA");
  assert.equal(first.customSystemPrompt?.append, "PROJECT-APPEND");

  // The source stays untouched, and later edits to it are not observed:
  // each workspace .pi is imported once on first open.
  assert.equal(readFileSync(join(projectWithPi, ".pi", "SYSTEM.md"), "utf8"), "PROJECT-PERSONA");
  writeFileSync(join(projectWithPi, ".pi", "SYSTEM.md"), "LATER-EDIT");
  rmSync(join(projectWithPi, ".pi", "APPEND_SYSTEM.md"));
  const second = await launchParams(runtime, projectWithPi);
  assert.equal(second.customSystemPrompt?.replace, "PROJECT-PERSONA");
  assert.equal(second.customSystemPrompt?.append, "PROJECT-APPEND");
});

test("launch falls back to the imported global prompt when the workspace has no .pi", async () => {
  const runtime = launchRuntime(projectWithoutPi);
  const launch = await launchParams(runtime, projectWithoutPi);
  assert.equal(launch.customSystemPrompt?.replace, "GLOBAL-PERSONA");
  assert.equal(launch.customSystemPrompt?.append, "GLOBAL-APPEND");
});
