# 27. Replayable runtime: append-only session event log

- Status: implemented (schema v33)
- Scope: host-core session event log, hash chain, replay RPC, crash recovery,
  retention settings, model/tool/permission/state hooks, and the read-only
  event log viewer.
- Related: [04-data-storage.md](04-data-storage.md),
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md),
  [23-session-state-tree.md](23-session-state-tree.md),
  [26-shared-sandbox.md](26-shared-sandbox.md).

## 1. Event model

Every key session event is appended to `session_events` in a synchronous
single-writer transaction. Projection changes (turn status, transcript rows,
message revision pointers, checklist, state head) and the event describing
them share the mutation transaction where the write path already owns one;
external events (model request/response, tool calls, permission decisions) use
their own synchronous write transaction. A failed append fails the operation or
is reported as `EVENT_LOG_DEGRADED`; it is never silently dropped while the
turn continues.

Schema v33 adds:

| Column | Type | Meaning |
|---|---|---|
| `seq` | INTEGER PK AUTOINCREMENT | monotonically increasing database-wide event sequence |
| `session_id` | TEXT | owning session, cascade-deleted with the session |
| `ts` | INTEGER | event time (epoch ms) |
| `kind` | TEXT | event kind, 1..64 characters |
| `turn_id` | TEXT NULL | owning turn when known |
| `payload` | TEXT | JSON object specific to the kind |
| `prev_hash` | TEXT NULL | previous event hash in the same session, NULL for genesis |
| `hash` | TEXT | SHA-256 chain hash for this row |

The log is additive/fork-free: pre-existing sessions keep their projections and
start with no events, and replay reports that state explicitly instead of
treating an empty log as complete.

Event kinds (at least):

| Kind | Writer | Payload summary |
|---|---|---|
| `turn.started` | turn begin | provider/model when supplied |
| `turn.finished` | turn end/recovery | status, error code, usage; `recovered` on boot settlement |
| `model.request` | sidecar model request RPC | provider/model, message count; strings above 4KB become `{truncated,sha256,bytes,chars,preview}` |
| `model.response` | sidecar model response RPC | message id/reference, status, usage, tool-call flag, bounded text summary |
| `tool.call` | tool execution gate | tool name, call id, bounded args summary (browser/computer typed text masked) |
| `tool.result` | tool execution gate | tool name, call id, ok/error code, duration, bounded result summary |
| `permission.requested` | permission prompt | request id, tool call/name, risk, reason, bounded preview |
| `permission.resolved` | permission decision | request id, tool call/name, decision |
| `state.switched` | state capture/restore | operation, previous/current state id, transition kind; snapshot restore may also carry transcript |
| `message.appended` | transcript append/update | canonical UI message projection and transcript sequence |
| `message.revised` | rewrite/truncate/revision stamp | operation, resulting transcript and/or message revision rows |
| `todo.updated` | checklist replace | checklist items, revision, update time |
| `error` | failed tool turn path/host errors | code, bounded message, optional tool identity |
| `recovery` | boot recovery | action, status, last committed sequence/kind, optional tool/message identifiers |
| `log.trimmed` | retention trim | removed count, retention days, per-session cap, first kept sequence |

## 2. Hash chain and validation

`hash = sha256(prev_hash + seq + session_id + kind + payload)` where
`prev_hash` contributes no bytes when NULL and `payload` is the exact stored
JSON text. Each session is its own chain. Chain validation recomputes every row
and checks each row's `prev_hash` against the prior row's `hash`. A tampered
payload or missing middle row is reported at the first affected `seq` as
`CHAIN_BROKEN`; validation never repairs or rewrites a row.

## 3. Replay

`session.replay {sessionId}` reads the session's rows in `seq` order and rebuilds:

- the transcript list from `message.appended`, `message.revised`, and
  `state.switched` restore snapshots;
- message revision rows (slot, active pointer, count, timestamp) from
  `message.revised` payloads;
- the checklist, revision, and update time from `todo.updated`;
- the current state-tree head from `state.switched`.

It then compares the replay result with the live projection read from the
transcript store, `message_revisions`, `session_todo` / `sessions` stamps, and
`session_state_heads`. The response carries per-field consistency flags
(`transcript`, `messageRevisions`, `todos`, `currentState`), a mismatch list,
and the replayed projection.

A log that is empty (`EMPTY`), disabled with no records (`DISABLED`), trimmed by
the retention policy (`TRIMMED`), begins after legacy history (`INCOMPLETE`),
or fails the hash chain (`CHAIN_BROKEN`) returns `replayable: false` with an
explicit `reason` and `detail`; replay is never silently reported as consistent.
The read-only `session.events` RPC returns the event rows with `seq`, `ts`,
`kind`, `turnId`, one-line `summary`, chain status (`ok`, `brokenAtSeq`,
`truncated`, `trimmedAtSeq`, `eventCount`), the effective settings, and the same
replay availability fields.

## 4. Crash recovery

`Database::open` runs event-aware recovery before any RPC is served. For every
turn left in `status = 'running'`:

1. If the session has no recorded events for the turn (legacy turn), it keeps
   the legacy `aborted` / `TURN_ABORTED` settlement. If event logging is
   enabled, recovery writes `recovery` and `turn.finished` events; replay
   reports the log as `INCOMPLETE`.
2. If the last committed event is before a matching `tool.result` (the last
   event is `tool.call`, a pending permission event, or a tool error while a
   tool call is unmatched), the tool is marked `interrupted` (any persisted tool
   row gets `toolStatus: "interrupted"`), the turn is closed as `interrupted`
   with `TURN_INTERRUPTED`, and the tool is never re-executed. The recovery
   event records the tool call id/name.
3. If the last event is `model.response`, its in-flight transcript checkpoint
   is promoted into a `message.appended` row with the response status, and the
   turn closes as `completed` when the response was complete without tool calls,
   otherwise `interrupted` (or `error` for an error response). A missing or
   mismatched checkpoint closes the turn as `interrupted` and records the
   action in the recovery event rather than inventing a message.
4. Any other last event (`turn.started`, `model.request`, `message.appended`,
   `message.revised`, `todo.updated`, `state.switched`, `tool.result`, `error`)
   settles the turn as `interrupted` without replaying a tool or model call.

Every recovery path writes a `recovery` event and `turn.finished` event in the
same transaction as the turn status update. Recovery is idempotent: reopening a
recovered database finds no running turn and adds no further recovery event or
duplicate message. Tests inject a crash cut after every event kind by copying
the database/transcript state at each point, truncating at that prefix, and
reopening twice.

## 5. Retention and privacy

Settings key `sessionEvents` in the app settings blob controls the log:

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | append events; disabling stops new writes while keeping existing rows readable |
| `retentionDays` | `30` | integer 1..3650; events older than this window are trimmed |

Appending also enforces a hard per-session ceiling of 10,000 events. Trimming
deletes only an oldest prefix, leaves the newest suffix and writes a
`log.trimmed` marker carrying the removed count and kept-from sequence; it
never deletes a middle row. After a trim the surviving chain still verifies,
but replay reports `TRIMMED`.

Payload privacy rules:

- `model.request` / `model.response` store only usage, bounded summary, message
  reference/id, status, and tool-call flag. Any string above 4KB is replaced by
  `{truncated: true, sha256, bytes, chars, preview}` (preview at most 512 UTF-8
  bytes); keys matching API key, authorization, cookie, secret, or token names
  are redacted.
- Tool call/result and permission args are bounded summaries; `Browser` and
  `Computer` `type` text keeps only length and the 3+3 mask already used by
  their audit records, never raw typed text.
- `message.appended` / `message.revised` retain the canonical transcript
  projection because replay must reconstruct it exactly; they are local
  session data and are cascade-deleted with the session.

## 6. RPC, desktop IPC, and viewer

Host RPC:

| Method | Input | Result |
|---|---|---|
| `session.events` | `sessionId` | read-only event rows, chain status, settings, replayability |
| `session.replay` | `sessionId` | replay projection, per-field diff, explicit unavailability reason |
| `session.recordModelEvent` | `sessionId`, `turnId?`, `kind` (`model.request`/`model.response`), `payload` | host-validated synchronous append; sidecar-only proxy allowlist entry |
| `settings.get` / `settings.set` | settings object | normalized `sessionEvents` defaults and validation |

Electron IPC adds `sessionEvents` and `sessionReplay` channels backed by those
RPCs. The session context menu adds Event log, opening a read-only dialog that
shows chain state (`Hash chain intact` or `Hash chain broken at event #N`),
trim/disable/corruption notices, a kind filter select, rows with `seq`, local
time, `kind`, and `summary`, and an explicit Check replay action. Settings →
General adds Session event log controls for `enabled` and `retentionDays` in
all nine shipped locales. Unavailable replay (disabled, empty, trimmed,
incomplete, or damaged chain) is always shown as a warning and never as a
successful empty result.
