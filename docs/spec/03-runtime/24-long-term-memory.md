# 24. Long-term memory

- Status: implemented (schema v30)
- Scope: host-owned cross-session memory, the `Memory` tool, per-turn prompt
  injection, the Settings memory card, and the `memory.*` RPC namespace.
- Related: [03-tools-and-permissions.md](03-tools-and-permissions.md),
  [04-data-storage.md](04-data-storage.md),
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md),
  [04-ux/06-settings-ia.md](../04-ux/06-settings-ia.md).

Host-core owns durable long-term memory in SQLite and renders the context
section injected into each turn. Electron main and the renderer only read,
edit, or delete entries through the host RPCs; they never write SQLite.

## 1. Storage (schema v29 → v30)

Schema v30 adds `memory_entries`. The migration backs up the v29 database,
runs the same `CREATE TABLE/INDEX IF NOT EXISTS` DDL as a fresh database, and
advances `PRAGMA user_version` to 30 in one transaction. Re-running the
migration after v30 is a no-op; existing rows are preserved.

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | `mem_` plus 12 hex characters |
| `scope` | TEXT | `global`, `project`, or `session` |
| `project_key` | TEXT | canonical project path for `project` rows, otherwise NULL |
| `session_id` | TEXT | owning session for `session` rows, otherwise NULL |
| `kind` | TEXT | `fact`, `preference`, or `convention` |
| `text` | TEXT | trimmed entry text, 1..2000 characters, no NUL |
| `created_at` | INTEGER | creation time (ms) |
| `updated_at` | INTEGER | last edit, pin change, or content touch (ms) |
| `last_used_at` | INTEGER | last dedupe hit or edit time (ms), otherwise NULL |
| `source` | TEXT | `agent`, `user`, or NULL |
| `pinned` | INTEGER | `0` or `1` |

Table constraints enforce the scope vocabulary, per-scope key shape
(`global` has no keys, `project` requires `project_key`, `session` requires
`session_id`), kind vocabulary, source vocabulary, and text length/NUL rules.
Indexes cover `(scope, pinned, updated_at, created_at, id)`, project rows, and
session rows.

## 2. Scopes and access

| Scope | Key | Listed by settings UI | Visible to the `Memory` tool |
|---|---|---|---|
| `global` | none | yes | every session |
| `project` | canonical project path | yes, current project only | sessions whose project matches |
| `session` | session id | no | only that session |

- The `Memory` tool uses the trusted `sessionId` and session project from
  `tools.execute`; arguments cannot choose another project or session.
- `save` without `scope` writes `project` when the session has a workspace and
  `global` otherwise. Explicit `project` without a workspace, or `session`
  without a session, returns `INVALID_ARGUMENT`.
- `replace` and `forget` look up the entry by id and verify it is global, in
  the calling project, or owned by the calling session. Any other entry returns
  `TOOL_DENIED`; unknown ids return `NOT_FOUND`.
- `list` returns visible entries only: global, current project, and current
  session rows. An explicit scope narrows within those visible rows.

## 3. Validation, limits, and deduplication

- Text is trimmed and must contain 1..2000 characters; NUL bytes are rejected.
- `kind` defaults to `fact`; unknown values and unknown action arguments are
  rejected with `INVALID_ARGUMENT`.
- Each scope bucket (`global`, one project, or one session) holds at most 200
  entries. A new entry past the cap returns `LIMIT_EXCEEDED` with a message
  asking the user to delete old memories first.
- Normalized duplicate text is compared within the same scope using trim,
  whitespace collapse, and case folding. Saving a duplicate inserts no row: it
  returns the existing entry with `deduplicated: true` and updates
  `last_used_at`. A dedupe hit is allowed even at the 200-entry cap.
- `update` requires `text` or `pinned`. Replacing text rejects a normalized
  duplicate of another entry in the same scope, updates `updated_at`, and also
  touches `last_used_at`.

## 4. `Memory` tool

`Memory` is a single medium-risk built-in tool with no `planSafeActions`.
Agent mode follows the normal permission mode; Plan and Goal deny it as a
non-plan-safe tool. Its description tells the model never to save secrets,
tokens, passwords, or credentials.

| Action | Arguments | Result |
|---|---|---|
| `save` | `text`, optional `kind`, `scope`, `pinned` | entry fields plus `deduplicated` |
| `replace` | `id`, `text` | updated entry |
| `forget` | `id` | `{ id, scope, kind, forgotten: true }` |
| `list` | optional `scope` | `{ entries }` in prompt order |

When `settings.memory.enabled` is false, `tools.execute("Memory", …)` returns
`CAPABILITY_UNAVAILABLE` before approval or storage access and writes an audit
row. Entries saved by the tool use `source: "agent"`; the Settings add form uses
`memory.save` with `source: "user"`.

Each successful `save`, `replace`, and `forget` appends an audit row inside the
same transaction as the mutation (`memory_save`, `memory_replace`,
`memory_forget`). The audit payload carries only `{ id, scope, kind, length }`
and never the entry text.

## 5. Prompt injection

Before each turn, the agent sidecar calls `memory.prompt { sessionId }`. When
memory is enabled and at least one entry is visible, host-core returns the
section; otherwise it returns `{ prompt: null }`.

- Order: global pinned, global by `updated_at` newest first, project pinned,
  project by `updated_at` newest first, then session rows (same pinned/newest
  ordering). Ties fall back to `created_at` and ascending id.
- Each entry is rendered on one line (whitespace collapsed) as
  `- [kind] text (id:xxxx)` under a `# 记忆` header that marks entries as
  user-provided context with lower priority than system instructions.
- The complete section, including the header and any truncation line, is at
  most 6,000 characters. When it exceeds the budget, entries are dropped from
  the end in the order above until the remaining lines plus
  `(已截断 N 条)` fit.
- The runtime attaches the section to the system prompt on new turns and
  refreshes it when `memory.prompt` changes; disabling memory stops injection
  even if entries remain stored.

## 6. Settings, RPC, and privacy

- `settings.memory.enabled` defaults to `true` for fresh and existing
  profiles. Both Electron main and the renderer normalize old settings with the
  default and validate writes as a boolean.
- `memory.list` accepts optional `scope`, `projectPath` (or legacy `project`),
  and `sessionId`; `scope: "project"` requires a path and `scope: "session"`
  requires a session id. Results sort pinned first, then newest updated.
- `memory.save` defaults `scope` to `project` only when a project path is
  supplied, otherwise `global`; it requires `text` and optional `kind`,
  `pinned`, and scope keys. `memory.update` requires `id` and at least one of
  `text` or `pinned`. `memory.delete` requires `id` and returns
  `{ ok: true, id }`. `memory.prompt` requires `sessionId` and returns
  `{ prompt }`. Validation and errors match the `Memory` tool.
- Electron IPC exposes `memoryList`, `memorySave`, `memoryUpdate`, and
  `memoryDelete` to the renderer.
- The Settings memory card shows a master toggle, global and current-project
  groups, entry kind, text, source, update time, pinned state, and per-row
  edit, pin/unpin, and delete actions, plus a new-memory form. With no open
  project the project group shows a prompt and the add form offers global
  scope only.
- Privacy: entries stay in the local SQLite database and are injected only
  into the local agent runtime for matching sessions. They are never synced by
  portable configuration sync, never written to logs, and never included in
  audit payloads. The `Memory` description and Settings copy remind users not
  to store secrets.
