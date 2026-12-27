import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const model = await import(
  "../src/features/session-share/share-dialog-model.ts"
);

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const localeNames = ["en", "zh-CN", "zh-TW", "tr", "de", "es", "fr", "ko", "pt-BR"];

const share = (overrides = {}) => ({
  id: "sh1",
  sessionId: "s1",
  scope: "transcript",
  createdAt: "2026-12-27T00:00:00.000Z",
  expiresAt: null,
  revokedAt: null,
  viewCount: 0,
  active: true,
  ...overrides,
});

test("share dialog model classifies share rows and maps TTL choices", () => {
  assert.equal(model.shareState(share()), "active");
  assert.equal(model.shareState(share({ active: false })), "expired");
  assert.equal(
    model.shareState(share({ active: false, revokedAt: "2026-12-27T01:00:00.000Z" })),
    "revoked",
  );
  assert.equal(model.SHARE_TTL_SECONDS.hour, 3600);
  assert.equal(model.SHARE_TTL_SECONDS.day, 86_400);
  assert.equal(model.SHARE_TTL_SECONDS.never, null);
});

test("share dialog wires share RPCs and export RPCs", async () => {
  const dialog = await read("../src/features/session-share/ShareDialog.tsx");
  for (const call of [
    "api.createShare",
    "api.listShares",
    "api.revokeShare",
    "api.exportSession",
    "api.exportStateTree",
  ]) {
    assert.ok(dialog.includes(call), `missing ${call}`);
  }
  assert.ok(dialog.includes("share.views"), "view count is shown");
  assert.ok(dialog.includes("share.createdHint"), "one-time link hint is shown");

  const api = await read("../src/lib/api.ts");
  for (const channel of [
    "IPC.invoke.shareCreate",
    "IPC.invoke.shareList",
    "IPC.invoke.shareRevoke",
    "IPC.invoke.sessionExport",
    "IPC.invoke.stateTreeExport",
  ]) {
    assert.ok(api.includes(channel), `missing ${channel}`);
  }

  const ipc = await read("../electron/main/ipc/session-ipc.ts");
  for (const rpc of [
    "share.create",
    "share.list",
    "share.revoke",
    "session.export",
    "stateTree.export",
  ]) {
    assert.ok(ipc.includes(`host.call("${rpc}"`), `missing host rpc ${rpc}`);
  }

  const topbar = await read("../src/components/ConversationTopbar.tsx");
  assert.ok(topbar.includes("ShareDialog"));
  assert.ok(topbar.includes('data-action="open-share"'));

  const sidebar = await read("../src/components/Sidebar.tsx");
  assert.ok(sidebar.includes('data-action="share-session"'));
  assert.ok(sidebar.includes("<ShareDialog"));
  assert.ok(dialog.includes('data-action="revoke-share"'));
  assert.ok(dialog.includes('data-action="copy-share-link"'));
});

test("all nine locales provide complete share dialog copy", async () => {
  const required = [
    "open",
    "title",
    "close",
    "scopeLabel",
    "scopeTranscript",
    "scopeStateTree",
    "scopeArtifact",
    "ttlLabel",
    "ttlHour",
    "ttlDay",
    "ttlNever",
    "create",
    "localOnly",
    "created",
    "createdHint",
    "copy",
    "copied",
    "listTitle",
    "loading",
    "loadError",
    "retry",
    "empty",
    "views",
    "active",
    "expired",
    "revoked",
    "createdLabel",
    "expiresLabel",
    "revoke",
    "exportTitle",
    "exportMarkdown",
    "exportJson",
    "exportStateTree",
    "actionError",
  ];
  for (const locale of localeNames) {
    const source = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    assert.ok(source.includes("\n  share: {"), `${locale}: missing share section`);
    for (const key of required) {
      assert.ok(
        new RegExp(`\\n\\s+${key}:`).test(source),
        `${locale}: missing share.${key}`,
      );
    }
  }
});
