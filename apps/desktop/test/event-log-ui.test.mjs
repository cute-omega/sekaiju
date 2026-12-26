import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const eventLogModel = await import(
  "../src/features/session-events/event-log-model.ts"
);

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const localeNames = ["en", "zh-CN", "zh-TW", "tr", "de", "es", "fr", "ko", "pt-BR"];

const event = (seq, kind, summary = `event ${seq}`) => ({
  seq,
  ts: 1_700_000_000_000 + seq,
  kind,
  summary,
  hash: `hash-${seq}`,
});

test("event log model filters kinds and classifies chain states", () => {
  const events = [
    event(1, "turn.started"),
    event(2, "tool.call"),
    event(3, "turn.finished"),
    event(4, "tool.call"),
  ];
  assert.equal(eventLogModel.filterSessionEvents(events, "all").length, 4);
  assert.equal(eventLogModel.filterSessionEvents(events, "").length, 4);
  assert.deepEqual(
    eventLogModel.filterSessionEvents(events, "tool.call").map((item) => item.seq),
    [2, 4],
  );
  assert.deepEqual(eventLogModel.sessionEventKinds(events), [
    "tool.call",
    "turn.finished",
    "turn.started",
  ]);
  assert.equal(
    eventLogModel.eventLogChainTone({ ok: true, truncated: false, eventCount: 4 }),
    "ok",
  );
  assert.equal(
    eventLogModel.eventLogChainTone({
      ok: true,
      truncated: true,
      trimmedAtSeq: 7,
      eventCount: 4,
    }),
    "trimmed",
  );
  assert.equal(
    eventLogModel.eventLogChainTone({
      ok: false,
      truncated: false,
      brokenAtSeq: 3,
      eventCount: 4,
    }),
    "broken",
  );
  assert.equal(eventLogModel.eventLogReasonKey("DISABLED"), "sessionEvents.reasonDisabled");
  assert.equal(eventLogModel.eventLogReasonKey("TRIMMED"), "sessionEvents.reasonTrimmed");
  assert.equal(
    eventLogModel.eventLogReasonKey("CHAIN_BROKEN"),
    "sessionEvents.reasonCorrupt",
  );
  assert.equal(eventLogModel.eventLogReasonKey("INCOMPLETE"), "sessionEvents.reasonIncomplete");
  assert.equal(eventLogModel.eventLogReasonKey("EMPTY"), "sessionEvents.reasonEmpty");
});

test("host RPC, Electron IPC, preload whitelist, and renderer API expose the log", async () => {
  const [hostRpc, sharedProtocol, sessionIpc, api, sidebar, dialog, settingsPage] =
    await Promise.all([
      read("../../../crates/host-core/src/rpc/mod.rs"),
      read("../../../packages/shared/src/protocol.ts"),
      read("../electron/main/ipc/session-ipc.ts"),
      read("../src/lib/api.ts"),
      read("../src/components/Sidebar.tsx"),
      read("../src/features/session-events/EventLogDialog.tsx"),
      read("../src/features/settings/SettingsPage.tsx"),
    ]);
  assert.match(hostRpc, /"session\.events" =>/);
  assert.match(hostRpc, /"session\.replay" =>/);
  assert.match(hostRpc, /"session\.recordModelEvent" =>/);
  assert.match(sharedProtocol, /sessionEvents: "pi-desktop\/session\/events"/);
  assert.match(sharedProtocol, /sessionReplay: "pi-desktop\/session\/replay"/);
  assert.match(sessionIpc, /IPC\.invoke\.sessionEvents/);
  assert.match(sessionIpc, /host\.call\("session\.events"/);
  assert.match(sessionIpc, /IPC\.invoke\.sessionReplay/);
  assert.match(sessionIpc, /host\.call\("session\.replay"/);
  assert.match(api, /getSessionEvents:/);
  assert.match(api, /replaySession:/);
  assert.match(api, /IPC\.invoke\.sessionEvents/);
  assert.match(api, /IPC\.invoke\.sessionReplay/);
  assert.match(sidebar, /data-action="open-event-log"/);
  assert.match(sidebar, /setEventLogFor\(session\)/);
  assert.match(sidebar, /<EventLogDialog/);
  assert.match(dialog, /api\.getSessionEvents/);
  assert.match(dialog, /api\.replaySession/);
  assert.match(settingsPage, /<SessionEventsSettingsSection/);
});

test("event log viewer is read-only, filters by kind, and surfaces chain failures", async () => {
  const [dialog, css, settings, api] = await Promise.all([
    read("../src/features/session-events/EventLogDialog.tsx"),
    read("../src/features/session-events/event-log.css"),
    read("../src/components/settings/SessionEventsSettingsSection.tsx"),
    read("../src/lib/api.ts"),
  ]);
  for (const marker of [
    "data-chain-state={tone}",
    "eventLogChainTone(chain)",
    "chainLabelKey(data.chain)",
    "data-reason={data.reason}",
    "data-replay-state=",
    "aria-label={t(\"sessionEvents.filter\")}",
    "sessionEventKinds",
    "filterSessionEvents",
    "data-event-seq={event.seq}",
    "data-event-kind={event.kind}",
    "event.summary",
  ]) {
    assert.ok(dialog.includes(marker), `missing ${marker}`);
  }
  // A viewer only reads the log and asks for a replay comparison; it has no
  // mutation call for events.
  assert.doesNotMatch(dialog, /appendEvent|recordModelEvent|deleteEvent/);
  assert.match(dialog, /t\("sessionEvents\.disabled"\)/);
  assert.match(dialog, /t\("sessionEvents\.truncated"\)/);
  assert.match(dialog, /t\("sessionEvents\.unavailable"/);
  assert.match(dialog, /t\("sessionEvents\.replayConsistent"\)/);
  assert.match(dialog, /t\("sessionEvents\.replayMismatch"/);
  assert.match(dialog, /t\("sessionEvents\.replayUnavailable"/);
  assert.match(css, /\.event-log-table/);
  assert.match(css, /\.event-log-notice\.danger/);

  // Settings expose enabled (default true in shared fallback) and retentionDays.
  assert.match(settings, /sessionEvents:\s*\{/);
  assert.match(settings, /retentionDays/);
  assert.match(settings, /DEFAULT_RETENTION_DAYS = 30/);
  assert.match(settings, /saveSettings/);
  assert.match(api, /sessionEvents\.retentionDays is invalid/);
});

test("all nine locales provide complete session event log copy", async () => {
  const required = [
    "settingsTitle",
    "settingsDescription",
    "enable",
    "enableDesc",
    "retentionDays",
    "retentionDaysDesc",
    "retentionDaysInvalid",
    "saveError",
    "open",
    "close",
    "loading",
    "loadError",
    "empty",
    "disabled",
    "truncated",
    "chainOk",
    "chainBroken",
    "unavailable",
    "replayCheck",
    "replayConsistent",
    "replayMismatch",
    "replayUnavailable",
    "reasonDisabled",
    "reasonEmpty",
    "reasonTrimmed",
    "reasonCorrupt",
    "reasonIncomplete",
    "seq",
    "time",
    "kind",
    "summary",
    "filter",
    "allKinds",
  ];
  for (const locale of localeNames) {
    const source = await read(
      `../../../packages/i18n/src/locales/${locale}/index.ts`,
    );
    assert.match(source, /sessionEvents: \{/, locale);
    for (const field of required) {
      assert.match(
        source,
        new RegExp(`\\b${field}:\\s*["'][^"']+["']`),
        `${locale}: sessionEvents.${field}`,
      );
    }
  }
});
