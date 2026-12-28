import { promises as fs } from "node:fs";
import os from "node:os";
import {
  importedPiAgentDir,
  importedPiLegacyModelsPath,
} from "@pi-desktop/agent-runtime";
import path from "node:path";
import {
  draftMatchesExisting,
  parseCcSwitchConfigJson,
  parseCcSwitchProviders,
  parseClaudeCodeModelConfig,
  parseCodexModelConfig,
  parseJsonDocument,
  parseOpenCodeModelConfig,
  parsePiModelConfig,
  type CcSwitchProviderRow,
  type ModelConfigImportDraft,
  type ModelConfigImportEnv,
} from "@pi-desktop/shared";

export type ModelConfigScanOptions = {
  homeDir?: string;
  env?: ModelConfigImportEnv;
  /** Sekaiju data directory holding the one-time imported pi configuration. */
  dataDir?: string;
};

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJson(filePath: string): Promise<unknown | null> {
  const text = await readText(filePath);
  if (text == null) return null;
  return parseJsonDocument(text);
}

export async function scanModelConfigs(
  options: ModelConfigScanOptions = {},
): Promise<ModelConfigImportDraft[]> {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const dataDir =
    options.dataDir?.trim() ||
    process.env.PI_DESKTOP_DATA_DIR?.trim() ||
    path.join(home, ".sekaiju");
  const [ccSwitch, claude, opencode, codex, pi] = await Promise.all([
    scanCcSwitch(home, env),
    scanClaude(home),
    scanOpenCode(home, env),
    scanCodex(home, env),
    scanPi(dataDir, env),
  ]);
  const extra = [...claude, ...opencode, ...codex, ...pi].filter(
    (draft) => !ccSwitch.some((candidate) => draftMatchesExisting(draft, [candidate])),
  );
  return [...ccSwitch, ...extra];
}

async function scanClaude(home: string): Promise<ModelConfigImportDraft[]> {
  const settings = await readJson(path.join(home, ".claude", "settings.json"));
  const local = await readJson(path.join(home, ".claude", "settings.local.json"));
  return parseClaudeCodeModelConfig(settings, local);
}

async function scanOpenCode(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const configDir = path.join(home, ".config", "opencode");
  const config =
    (await readJson(path.join(configDir, "opencode.json"))) ??
    (await readJson(path.join(configDir, "opencode.jsonc")));
  const auth =
    (await readJson(path.join(home, ".local", "share", "opencode", "auth.json"))) ??
    (await readJson(path.join(configDir, "auth.json")));
  return parseOpenCodeModelConfig(config, auth, env);
}

async function scanCodex(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const text = await readText(path.join(home, ".codex", "config.toml"));
  if (text == null) return [];
  return parseCodexModelConfig(text, env);
}

async function scanPi(
  dataDir: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const models =
    (await readJson(path.join(importedPiAgentDir(dataDir), "models.json"))) ??
    (await readJson(importedPiLegacyModelsPath(dataDir)));
  return parsePiModelConfig(models, env);
}

async function scanCcSwitch(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const dir = path.join(home, ".cc-switch");
  const dbRows = await readCcSwitchSqlite(path.join(dir, "cc-switch.db"));
  if (dbRows.length > 0) return parseCcSwitchProviders(dbRows, env);
  const json = await readJson(path.join(dir, "config.json"));
  return parseCcSwitchProviders(parseCcSwitchConfigJson(json), env);
}

async function readCcSwitchSqlite(filePath: string): Promise<CcSwitchProviderRow[]> {
  try {
    await fs.access(filePath);
  } catch {
    return [];
  }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT id, app_type AS appType, name, settings_config AS settingsConfig FROM providers",
        )
        .all() as Array<{
        id: string;
        appType: string;
        name: string;
        settingsConfig: string;
      }>;
      return rows.map((row) => ({
        id: String(row.id ?? ""),
        appType: String(row.appType ?? ""),
        name: String(row.name || row.id || ""),
        settingsConfig: parseJsonDocument(String(row.settingsConfig ?? "{}")),
      }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
