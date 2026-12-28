import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  importGlobalPiConfig,
  importWorkspacePiConfig,
  importedPiAgentDir,
  importedPiLegacyModelsPath,
  importedWorkspacePiDir,
  workspacePiImportId,
} from "./pi-import.js";

const roots: string[] = [];

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "sekaiju-pi-import-"));
  roots.push(value);
  return value;
}

function write(path: string, content: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

describe("pi configuration import", () => {
  it("copies ~/.pi/agent and the legacy models file once with a manifest", async () => {
    const home = root();
    const dataDir = join(root(), ".sekaiju");
    write(join(home, ".pi", "agent", "models.json"), '{"providers":{}}');
    write(join(home, ".pi", "agent", "prompts", "review.md"), "Review $1");
    write(join(home, ".pi", "models.json"), '{"providers":{"legacy":{}}}');

    const first = await importGlobalPiConfig({
      homeDir: home,
      dataDir,
      now: () => new Date("2026-12-28T01:00:00.000Z"),
    });
    expect(first.status).toBe("imported");
    expect(first.manifest?.importedAt).toBe("2026-12-28T01:00:00.000Z");
    expect(first.manifest?.files.map((item) => item.path).sort()).toEqual([
      "agent/models.json",
      "agent/prompts/review.md",
      "models.json",
    ]);
    expect(readFileSync(join(importedPiAgentDir(dataDir), "models.json"), "utf8")).toBe(
      '{"providers":{}}',
    );
    expect(readFileSync(importedPiLegacyModelsPath(dataDir), "utf8")).toBe(
      '{"providers":{"legacy":{}}}',
    );
    expect(existsSync(join(home, ".pi", "agent", "models.json"))).toBe(true);
    expect(existsSync(join(dataDir, "imported", "pi", "manifest.json"))).toBe(true);

    // Changing the source after the marker exists is never observed again.
    write(join(home, ".pi", "agent", "models.json"), '{"providers":{"changed":{}}}');
    const second = await importGlobalPiConfig({ homeDir: home, dataDir });
    expect(second.status).toBe("already-imported");
    expect(readFileSync(join(importedPiAgentDir(dataDir), "models.json"), "utf8")).toBe(
      '{"providers":{}}',
    );
  });


  it("force re-copies changed source and removes files deleted from the source", async () => {
    const home = root();
    const dataDir = join(root(), ".sekaiju");
    write(join(home, ".pi", "agent", "models.json"), '{"providers":{"old":{}}}');
    write(join(home, ".pi", "agent", "prompts", "old.md"), "old prompt");
    const first = await importGlobalPiConfig({
      homeDir: home,
      dataDir,
      now: () => new Date("2026-12-28T03:00:00.000Z"),
    });
    expect(first.status).toBe("imported");

    write(join(home, ".pi", "agent", "models.json"), '{"providers":{"new":{}}}');
    rmSync(join(home, ".pi", "agent", "prompts", "old.md"));
    write(join(home, ".pi", "agent", "prompts", "new.md"), "new prompt");
    const forced = await importGlobalPiConfig({
      homeDir: home,
      dataDir,
      force: true,
      now: () => new Date("2026-12-28T04:00:00.000Z"),
    });
    expect(forced.status).toBe("imported");
    expect(forced.manifest?.importedAt).toBe("2026-12-28T04:00:00.000Z");
    expect(forced.manifest?.files.map((item) => item.path).sort()).toEqual([
      "agent/models.json",
      "agent/prompts/new.md",
    ]);
    expect(readFileSync(join(importedPiAgentDir(dataDir), "models.json"), "utf8")).toBe(
      '{"providers":{"new":{}}}',
    );
    expect(existsSync(join(importedPiAgentDir(dataDir), "prompts", "old.md"))).toBe(false);
    expect(readFileSync(join(importedPiAgentDir(dataDir), "prompts", "new.md"), "utf8")).toBe(
      "new prompt",
    );
    // The source remains untouched.
    expect(readFileSync(join(home, ".pi", "agent", "prompts", "new.md"), "utf8")).toBe("new prompt");
  });

  it("writes an empty import marker when ~/.pi does not exist", async () => {
    const home = root();
    const dataDir = join(root(), ".sekaiju");
    const result = await importGlobalPiConfig({ homeDir: home, dataDir });
    expect(result.status).toBe("imported");
    expect(result.manifest?.files).toEqual([]);
    expect(existsSync(join(dataDir, "imported", "pi", "manifest.json"))).toBe(true);
  });

  it("imports a workspace .pi once without touching source or plan/goal folders", async () => {
    const workspace = root();
    const dataDir = join(root(), ".sekaiju");
    write(join(workspace, ".pi", "SYSTEM.md"), "Project persona");
    write(join(workspace, ".pi", "prompts", "fix.md"), "Fix $1");
    write(join(workspace, ".pi", "plan", "keep.md"), "host artifact");
    write(join(workspace, ".pi", "goal", "keep.md"), "host artifact");

    const first = await importWorkspacePiConfig(workspace, {
      dataDir,
      now: () => new Date("2026-12-28T02:00:00.000Z"),
    });
    expect(first.status).toBe("imported");
    expect(first.manifest?.kind).toBe("workspace");
    expect(first.manifest?.source).toBe(join(workspace, ".pi"));
    expect(importedWorkspacePiDir(workspace, dataDir)).toContain(workspacePiImportId(workspace));
    expect(readFileSync(join(importedWorkspacePiDir(workspace, dataDir), "SYSTEM.md"), "utf8")).toBe(
      "Project persona",
    );
    expect(readFileSync(join(importedWorkspacePiDir(workspace, dataDir), "prompts", "fix.md"), "utf8")).toBe(
      "Fix $1",
    );
    expect(existsSync(join(importedWorkspacePiDir(workspace, dataDir), "plan"))).toBe(false);
    expect(existsSync(join(importedWorkspacePiDir(workspace, dataDir), "goal"))).toBe(false);
    expect(readFileSync(join(workspace, ".pi", "SYSTEM.md"), "utf8")).toBe("Project persona");

    write(join(workspace, ".pi", "SYSTEM.md"), "Edited in pi CLI later");
    const second = await importWorkspacePiConfig(workspace, { dataDir });
    expect(second.status).toBe("already-imported");
    expect(readFileSync(join(importedWorkspacePiDir(workspace, dataDir), "SYSTEM.md"), "utf8")).toBe(
      "Project persona",
    );
  });
});
