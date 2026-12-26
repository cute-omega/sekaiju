# 25. Resident background agents

- Status: implemented (schema v31)
- Scope: host-owned resident background agents bound to one conversation,
  the `BackgroundAgent` tool, scheduled/due runs, report delivery into the
  owning conversation, the Electron runner and IPC, and the desktop UI.
- Related: [03-tools-and-permissions.md](03-tools-and-permissions.md),
  [04-data-storage.md](04-data-storage.md),
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md),
  [19-remote-agent-control-protocol.md](19-remote-agent-control-protocol.md).

A resident background agent belongs to one main conversation, keeps its own
internal session across wakes, and reports conclusions back into that main
conversation. It is distinct from a scheduled task: a scheduled task opens a
one-shot conversation per run, while a background agent persists with
`idle`/`running`/`paused`/`finished` state, accumulates run history in one
internal session, and can be paused, resumed, stopped, or triggered manually.

## 1. Storage (schema v30 → v31)

Schema v31 adds `background_agents` and rebuilds `turn_queue` so its `kind`
CHECK admits `background_report` and a nullable `source_json` provenance column
is available. The migration backs up the v30 database, creates the table,
copies every existing queue row with all columns intact, recreates the queue
indexes, and advances `PRAGMA user_version` to 31 in one transaction. Re-running
the migration after v31 is a no-op; existing rows are preserved.

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | `bga_` plus 12 hex characters |
| `session_id` | TEXT | owning main conversation (`sessions.id`) |
| `title` | TEXT | 1..80 characters, no NUL |
| `instructions` | TEXT | 1..4000 characters, no NUL |
| `trigger_kind` | TEXT | `manual`, `interval`, or `cron` |
| `trigger_spec` | TEXT | NULL for manual; seconds for interval; expression/schedule JSON for cron |
| `status` | TEXT | `idle`, `running`, `paused`, or `finished` |
| `created_at` | INTEGER | creation time (ms) |
| `updated_at` | INTEGER | last edit or lifecycle change (ms) |
| `last_run_at` | INTEGER | start time of the latest run (ms), nullable |
| `next_run_at` | INTEGER | next due time (ms), nullable |
| `last_error` | TEXT | latest failure code or interrupted marker |
| `last_report` | TEXT | latest delivered report (bounded to 2000 characters) |
| `run_count` | INTEGER | number of started runs, default 0 |
| `active_run` | INTEGER | 0/1 in-flight guard independent of paused/finished state |

Indexes cover `(session_id, created_at, id)` and due scans over
`(status, next_run_at) WHERE status = 'idle' AND next_run_at IS NOT NULL`.
At most 8 background agents may exist per owning conversation.

Each agent owns a deterministic internal session `bg-<agentId>`. Host-core
creates it lazily on the first run with the owning session's project, `mode:
agent`, `permission_mode: ask`, and title `Background: <title>`. It is a normal
row in `sessions` and addressable by `session.get`, but `session.list` hides
`bg-` sessions by default. Its transcript is the agent's run memory.

## 2. Triggers and scheduling

`trigger` is `{ kind, spec? }`:

- `manual`: no spec; only explicit `run_now` can start a run.
- `interval`: spec is integer seconds `>= 60` (number or decimal string);
  `next_run_at = after + seconds × 1000`.
- `cron`: spec is either a five-field cron expression
  (`minute hour day month weekday`, supporting `*`, lists, ranges, steps and
  weekday `0`/`7` Sunday) or a JSON/object schedule reused from
  `scheduled::timing::Schedule` with `cadence: hourly|daily|weekly` and optional
  `hour`/`minute`/`weekday`/`weekdays`. Local-time scheduling follows the
  shared timing implementation.

`next_run_at` is strictly after the reference time. Invalid expressions,
impossible dates, intervals below 60 seconds, and unknown trigger fields return
`INVALID_ARGUMENT`; an agent with no upcoming occurrence cannot be created or
updated to it.

Lifecycle transitions:

| Action | From | Result |
|---|---|---|
| `pause` | `idle` or `running` | `paused`, `next_run_at = NULL`; an active turn is not killed |
| `resume` | `paused` | `idle` with recomputed `next_run_at`; if a turn is active, returns to `running` |
| `stop` | not `finished` | `finished`, `next_run_at = NULL`, terminal for scheduling |
| `run_now` | `idle` or `paused` | `idle`, `next_run_at = now`, wakes the scheduler |
| `update` | any | edits title/instructions/trigger; recomputes next time only while idle |

Due selection returns only rows with `status = 'idle'`, `active_run = 0`,
`next_run_at IS NOT NULL`, and `next_run_at <= now`, ordered by `next_run_at`
and id. An in-flight run (`active_run = 1`) is never admitted twice. On boot,
`AppState::open` recovers `active_run = 1` rows: idle rows are rescheduled from
the trigger, paused/finished rows keep their status, and the interrupted
marker `BACKGROUND_AGENT_INTERRUPTED` is retained when no other error exists.
Idle due rows continue after restart.

## 3. Run execution and report delivery

Electron main reuses the scheduled-task 30-second tick (`SCHEDULED_POLL_MS`)
with a background-agent runner. On a due id it calls
`backgroundAgent.beginRun`, then starts a turn in the returned internal session
through the existing `agentPrompt` path. The run therefore uses the existing
turn engine, persistence, transcript, and permission model. Because the
internal session has `permission_mode = ask`, tools that require approval are
never auto-approved, even when the main conversation uses `auto`.

The prompt built by host-core contains the agent title and instructions, trigger
summary, the last three non-empty assistant conclusions from the internal
session transcript, and up to twenty unfinished (`pending`/`in_progress`) todos
from that session.

Permission requests from `bg-` sessions keep the existing host-owned request
and notification flow. Electron Main maps the notification's display session to
the owning main conversation with `backgroundAgent.lookupInternal`, so the
normal permission card appears on that conversation (or its desktop
notification) and resolves against the original request id. Existing denial
and timeout behavior is unchanged. Ask requests and tool calls are not
bypassed.

Main captures the final assistant message from the internal session's
`message_end` event and finishes the run on `agent_end` or `error`. The host
RPC `backgroundAgent.finishRun` can also read the last assistant transcript row;
`session.endTurn` applies the same completion as a fallback for abort, crash, or
clients that do not report the final text. Completion is idempotent via
`active_run`: after the first terminal result, duplicate finish calls do not
queue another report.

On completion:

- The final assistant text is trimmed and truncated to the first 2000 Unicode
  characters as the report.
- A failed run sets `last_error` to its error code (or `RUN_FAILED`) and reports
  a failure summary containing that code plus any final text.
- `last_report` stores the delivered report, `run_count` was incremented at run
  start, and `idle` runs recompute `next_run_at` from the trigger after
  completion.
- Host-core enqueues the report into the owning conversation's `turn_queue`
  with `kind = background_report`, `permission_mode = ask`, and
  `source = { agentId, title }`. The main conversation sees it as a user-role
  report on its next turn and can respond naturally. If the queue is full, the
  failure is recorded in `last_error` (`report delivery failed: QUEUE_FULL`).

The queued `background_report` entry projects its source through
`session.queueList`, Agent Host queue restoration/refresh, RuntimeService, and
Electron IPC. When drained, the durable user message carries
`backgroundSource: { agentId, title }`, which persists in transcript metadata
and renders with a distinct background-report origin badge and bubble style.

## 4. Tool, RPC, and desktop UI

`BackgroundAgent` is a medium-risk built-in tool with no `planSafeActions`
(Agent mode uses normal permissions; Plan and Goal deny it). Its description
states that a background agent wakes periodically and reports back into this
conversation. Actions:

| Action | Arguments |
|---|---|
| `create` | `title`, `instructions`, `trigger { kind, spec? }` |
| `update` | `id`, optional `title`, `instructions`, `trigger` |
| `pause` / `resume` / `stop` / `run_now` | `id` |
| `list` | none |

The tool takes the owner session from trusted transport arguments and only
operates on agents owned by that session; unknown arguments are rejected with
`INVALID_ARGUMENT`, and a ninth agent returns `LIMIT_EXCEEDED`.

RPC methods: `backgroundAgent.list`, `backgroundAgent.get`,
`backgroundAgent.create`, `backgroundAgent.update`, `backgroundAgent.pause`,
`backgroundAgent.resume`, `backgroundAgent.stop`, `backgroundAgent.runNow`,
`backgroundAgent.delete`, and the runner-internal `backgroundAgent.due`,
`backgroundAgent.beginRun`, `backgroundAgent.finishRun`,
`backgroundAgent.failRun`, and `backgroundAgent.lookupInternal`. Tracked
mutations also accept an optional `now` timestamp for deterministic callers.
Electron IPC exposes `backgroundAgentList`, `backgroundAgentCreate`,
`backgroundAgentUpdate`, `backgroundAgentPause`, `backgroundAgentResume`,
`backgroundAgentStop`, `backgroundAgentRunNow`, and `backgroundAgentDelete`.
Running agents cannot be deleted until their active turn settles.

The conversation topbar has a background-agents button opening a dialog bound
to the active conversation. The dialog lists title, status, trigger, last/next
run times, run count, latest error and latest report, with per-row Run now,
Pause, Resume, Stop, and Delete actions plus a simple create form for title,
instructions, trigger kind, and trigger spec. Copy is localized across all nine
locales. Transcript rows for background reports show the originating agent
title and id with a badge distinct from ordinary user messages.
