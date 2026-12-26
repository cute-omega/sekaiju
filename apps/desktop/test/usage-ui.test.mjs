import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const usageModel = await import(
  "../src/features/session-usage/usage-panel-model.ts"
);

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const localeNames = ["en", "zh-CN", "zh-TW", "tr", "de", "es", "fr", "ko", "pt-BR"];

const tool = (overrides = {}) => ({
  id: "tool-1",
  role: "tool",
  content: "ok",
  createdAt: "2026-12-27T00:00:00.000Z",
  ...overrides,
});

test("usage panel formats numbers, missing prices as an em dash, and empty values", () => {
  assert.equal(usageModel.formatUsageTokens(0), "0");
  assert.equal(usageModel.formatUsageTokens(1_500), "1.5K");
  assert.equal(usageModel.formatUsageTokens(null), "—");
  assert.equal(usageModel.formatUsageTokens(undefined), "—");

  // No configured price stays an em dash, never a fabricated zero.
  assert.equal(usageModel.formatUsageCost(null, "USD"), "—");
  assert.equal(usageModel.formatUsageCost(undefined, null), "—");
  const priced = usageModel.formatUsageCost(0.0254, "USD");
  assert.match(priced, /\$/);
  assert.match(priced, /0\.0254/);
  assert.equal(usageModel.formatUsageCost(0, "USD"), "$0.00");
  assert.match(usageModel.formatUsageCost(1.5, "EUR"), /€/);

  assert.equal(usageModel.formatUsageDuration(null), "—");
  assert.equal(usageModel.formatUsageDuration(450), "450 ms");
  assert.equal(usageModel.formatUsageDuration(12_500), "12.5s");
  assert.equal(usageModel.formatUsageDuration(125_000), "2m 5s");
  assert.equal(usageModel.usageModelLabel("openai", "gpt-test"), "openai/gpt-test");
  assert.equal(usageModel.usageModelLabel(null, "gpt-test"), "gpt-test");
  assert.equal(usageModel.usageModelLabel(null, null), "—");
  const range = usageModel.usageRangeLastSevenDays(10_000_000_000);
  assert.equal(range.to, 10_000_000_000);
  assert.equal(range.from, 10_000_000_000 - 7 * 24 * 60 * 60 * 1_000);
});

test("top tool durations aggregate transcript rows and sort slowest first", () => {
  const messages = [
    tool({ id: "t1", toolName: "Read", toolDurationMs: 1_200 }),
    tool({ id: "t2", toolName: "Bash", toolDurationMs: 5_000 }),
    tool({ id: "t3", toolName: "Read", toolDurationMs: 800 }),
    tool({ id: "t4", toolName: "Grep" }),
    { id: "u1", role: "user", content: "hi", createdAt: "2026-12-27T00:00:00.000Z" },
  ];
  const rows = usageModel.topToolDurations(messages, 5);
  assert.deepEqual(rows, [
    { toolName: "Bash", totalDurationMs: 5_000, callCount: 1 },
    { toolName: "Read", totalDurationMs: 2_000, callCount: 2 },
  ]);
  assert.deepEqual(usageModel.topToolDurations(messages, 1), [
    { toolName: "Bash", totalDurationMs: 5_000, callCount: 1 },
  ]);
  assert.deepEqual(usageModel.topToolDurations([]), []);
});

test("session usage RPC, IPC, API, topbar panel, and settings section are wired", async () => {
  const [hostRpc, protocol, sessionIpc, api, topbar, dialog, css, settingsPage, settingsSection] =
    await Promise.all([
      read("../../../crates/host-core/src/rpc/mod.rs"),
      read("../../../packages/shared/src/protocol.ts"),
      read("../electron/main/ipc/session-ipc.ts"),
      read("../src/lib/api.ts"),
      read("../src/components/ConversationTopbar.tsx"),
      read("../src/features/session-usage/UsageDialog.tsx"),
      read("../src/features/session-usage/usage.css"),
      read("../src/features/settings/SettingsPage.tsx"),
      read("../src/components/settings/UsageSettingsSection.tsx"),
    ]);
  for (const method of ["usage.sessionSummary", "usage.range", "usage.today"]) {
    assert.match(hostRpc, new RegExp(`"${method.replace(".", "\\.")}" =>`));
  }
  assert.match(protocol, /usageSessionSummary: "pi-desktop\/usage\/sessionSummary"/);
  assert.match(protocol, /usageRange: "pi-desktop\/usage\/range"/);
  assert.match(protocol, /usageToday: "pi-desktop\/usage\/today"/);
  assert.match(sessionIpc, /IPC\.invoke\.usageSessionSummary/);
  assert.match(sessionIpc, /host\.call\("usage\.sessionSummary"/);
  assert.match(sessionIpc, /IPC\.invoke\.usageRange/);
  assert.match(sessionIpc, /host\.call\("usage\.range"/);
  assert.match(sessionIpc, /IPC\.invoke\.usageToday/);
  assert.match(sessionIpc, /host\.call\("usage\.today"/);
  assert.match(api, /getUsageSessionSummary:/);
  assert.match(api, /getUsageRange:/);
  assert.match(api, /getUsageToday:/);
  assert.match(api, /IPC\.invoke\.usageSessionSummary/);
  assert.match(api, /usage\.retentionDays is invalid/);

  assert.match(topbar, /data-action="open-usage"/);
  assert.match(topbar, /<UsageDialog/);
  assert.match(topbar, /messages=\{messages\}/);
  assert.match(dialog, /api\.getUsageSessionSummary/);
  for (const marker of [
    "data-usage-total",
    "data-usage-input",
    "data-usage-cached",
    "data-usage-output",
    "data-usage-cost",
    "data-usage-turn={turn.turnId}",
    "data-usage-tool={tool.toolName}",
    "formatUsageCost(totals.costEstimate, totals.currency)",
    "topToolDurations(messages)",
    "t(\"usage.empty\")",
    "t(\"usage.usageUnavailable\"",
  ]) {
    assert.ok(dialog.includes(marker), `missing ${marker}`);
  }
  assert.match(css, /\.usage-table th\.num/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /font-family:\s*var\(--font-mono\)/);

  assert.match(settingsPage, /<UsageSettingsSection/);
  assert.match(settingsSection, /getUsageToday/);
  assert.match(settingsSection, /getUsageRange/);
  assert.match(settingsSection, /usageRangeLastSevenDays/);
  assert.match(settingsSection, /data-usage-metrics=\{testId\}/);
  assert.match(settingsSection, /testId="today"/);
  assert.match(settingsSection, /testId="week"/);
  assert.match(settingsSection, /data-usage-model=/);
  assert.match(settingsSection, /data-usage-empty/);
  assert.match(settingsSection, /data-usage-pricing/);
  assert.match(settingsSection, /data-usage-prices-empty/);
  assert.match(settingsSection, /formatUsageCost/);
});

test("all nine locales provide complete usage copy", async () => {
  const required = [
    "open",
    "title",
    "close",
    "refresh",
    "loading",
    "loadError",
    "retry",
    "empty",
    "sessionTotal",
    "total",
    "input",
    "cached",
    "output",
    "estimatedCost",
    "usageUnavailable",
    "turns",
    "turn",
    "model",
    "tokens",
    "duration",
    "cost",
    "topTools",
    "noTools",
    "calls",
    "settingsTitle",
    "settingsDescription",
    "today",
    "last7Days",
    "eventsLabel",
    "byModel",
    "noUsage",
    "retentionDays",
    "retentionDaysDesc",
    "retentionDaysInvalid",
    "priceTable",
    "priceTableHint",
    "pricesEmpty",
    "priceFieldRequired",
    "priceInvalid",
    "priceSaveError",
    "addPrice",
    "savePrices",
    "saving",
    "provider",
    "priceInput",
    "priceCached",
    "priceOutput",
    "currency",
    "removePrice",
    "usageUnavailableShort",
  ];
  for (const locale of localeNames) {
    const source = await read(
      `../../../packages/i18n/src/locales/${locale}/index.ts`,
    );
    assert.match(source, /usage: \{/, locale);
    for (const field of required) {
      assert.match(
        source,
        new RegExp(`\\b${field}:\\s*["'][^"']+["']`),
        `${locale}: usage.${field}`,
      );
    }
  }
});
