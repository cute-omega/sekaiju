import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("the plugin-changed subscription refreshes provider rows", () => {
  const shell = read("src/features/app/useAppShellRuntime.tsx");
  assert.match(
    shell,
    /api\.onPluginChanged\(\(\) => \{[\s\S]*?refreshPlugins\(\)[\s\S]*?refreshProviders\(\)[\s\S]*?\}\)/,
  );
});

test("ModelConfigPage refreshes providers on mount", () => {
  const page = read("src/components/settings/ModelConfigPage.tsx");
  assert.match(
    page,
    /useEffect\(\(\) => \{\s*void refreshProviders\(\);\s*\}, \[refreshProviders\]\);/,
  );
});
