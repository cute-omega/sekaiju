/// `session_todo` table and its partial unique index in one place, so the
/// fresh schema and the v20 -> v21 migration cannot drift. `IF NOT EXISTS`
/// keeps the migration idempotent for a database that was downgraded in
/// place (a test fixture) while still being a no-op on an empty schema.
macro_rules! session_todo_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS session_todo (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL CHECK (position >= 0 AND position < 50),
  content    TEXT NOT NULL CHECK (
               length(content) > 0 AND length(content) <= 500
               AND instr(content, char(0)) = 0
             ),
  status     TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  priority   TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_todo_active
  ON session_todo(session_id) WHERE status = 'in_progress';
"#
    };
}

/// Same DDL as the fresh schema, exposed for the v20 -> v21 migration.
pub(crate) const SESSION_TODO_DDL: &str = session_todo_ddl!();

/// Long-term memory entries (schema v30). Kept in one macro so the fresh
/// schema and the v29 -> v30 migration cannot drift; `IF NOT EXISTS` keeps the
/// migration idempotent for a database that was downgraded in place.
macro_rules! memory_entries_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS memory_entries (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session')),
  project_key TEXT,
  session_id  TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'convention')),
  text        TEXT NOT NULL CHECK (
                length(text) > 0 AND length(text) <= 2000
                AND instr(text, char(0)) = 0
              ),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  last_used_at INTEGER,
  source      TEXT CHECK (source IS NULL OR source IN ('agent', 'user')),
  pinned      INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  CHECK (
    (scope = 'global' AND project_key IS NULL AND session_id IS NULL)
    OR (scope = 'project' AND project_key IS NOT NULL AND length(project_key) > 0 AND session_id IS NULL)
    OR (scope = 'session' AND session_id IS NOT NULL AND length(session_id) > 0 AND project_key IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_memory_scope_updated
  ON memory_entries(scope, pinned DESC, updated_at DESC, created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_memory_project
  ON memory_entries(project_key, pinned DESC, updated_at DESC, created_at DESC, id ASC)
  WHERE scope = 'project';
CREATE INDEX IF NOT EXISTS idx_memory_session
  ON memory_entries(session_id, pinned DESC, updated_at DESC, created_at DESC, id ASC)
  WHERE scope = 'session';
"#
    };
}

/// Same DDL as the fresh schema, exposed for the v29 -> v30 migration.
pub(crate) const MEMORY_ENTRIES_DDL: &str = memory_entries_ddl!();

/// Persistent background agents bound to one owning conversation (schema v31).
/// One additive table plus its session/due indexes; deterministic internal
/// session ids `bg-<id>` are derived, not stored twice.
macro_rules! background_agents_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS background_agents (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title        TEXT NOT NULL CHECK (
                 length(title) > 0 AND length(title) <= 80
                 AND instr(title, char(0)) = 0
               ),
  instructions TEXT NOT NULL CHECK (
                 length(instructions) > 0 AND length(instructions) <= 4000
                 AND instr(instructions, char(0)) = 0
               ),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'interval', 'cron')),
  trigger_spec TEXT,
  status       TEXT NOT NULL DEFAULT 'idle'
               CHECK (status IN ('idle', 'running', 'paused', 'finished')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_run_at  INTEGER,
  next_run_at  INTEGER,
  last_error   TEXT,
  last_report  TEXT,
  run_count    INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
  active_run   INTEGER NOT NULL DEFAULT 0 CHECK (active_run IN (0, 1)),
  CHECK (
    (trigger_kind = 'manual' AND trigger_spec IS NULL)
    OR (trigger_kind IN ('interval', 'cron') AND trigger_spec IS NOT NULL AND length(trigger_spec) > 0)
  )
);
CREATE INDEX IF NOT EXISTS idx_background_agents_session
  ON background_agents(session_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_background_agents_due
  ON background_agents(status, next_run_at)
  WHERE status = 'idle' AND next_run_at IS NOT NULL;
"#
    };
}

pub(crate) const BACKGROUND_AGENTS_DDL: &str = background_agents_ddl!();

/// Shared workspaces ("sandboxes") owned by the host (schema v32). The root
/// path is always `<data_dir>/sandboxes/<id>/`; the initial directory snapshot
/// is recorded in the `sandbox` kv namespace so this table stays the minimal
/// sandbox registry the product spec describes.
macro_rules! sandboxes_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS sandboxes (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL CHECK (
                length(trim(name)) > 0 AND length(name) <= 80
                AND instr(name, char(0)) = 0
              ),
  root_path   TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sandboxes_updated
  ON sandboxes(updated_at DESC, id DESC);
"#
    };
}

pub(crate) const SANDBOXES_DDL: &str = sandboxes_ddl!();

/// Append-only session event log (schema v33). Kept in one macro so the fresh
/// schema and the v32 -> v33 migration cannot drift. `seq` stays monotonic per
/// database (AUTOINCREMENT) and `session_id` cascades with the owning session.
macro_rules! session_events_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS session_events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  kind       TEXT NOT NULL CHECK (length(kind) > 0 AND length(kind) <= 64),
  turn_id    TEXT,
  payload    TEXT NOT NULL,
  prev_hash  TEXT,
  hash       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_events_session
  ON session_events(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_session_events_ts
  ON session_events(session_id, ts);
"#
    };
}

pub(crate) const SESSION_EVENTS_DDL: &str = session_events_ddl!();

/// Per-operation token/cost ledger (schema v34). Token counts stay NULL when
/// the provider did not report usage; no estimate is fabricated in their
/// place. `id` is deterministic (`op:<session>:<turn>:<operation>` or
/// `unavailable:<session>:<turn>`) so an outbox replay stays idempotent.
macro_rules! usage_events_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS usage_events (
  id                TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id           TEXT,
  provider_id       TEXT,
  model_id          TEXT,
  prompt_tokens     INTEGER CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens INTEGER CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  cached_tokens     INTEGER CHECK (cached_tokens IS NULL OR cached_tokens >= 0),
  reasoning_tokens  INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  cost_estimate     REAL CHECK (cost_estimate IS NULL OR cost_estimate >= 0),
  currency          TEXT,
  ts                INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_events_session
  ON usage_events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_ts
  ON usage_events(ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_turn
  ON usage_events(turn_id) WHERE turn_id IS NOT NULL;
"#
    };
}

pub(crate) const USAGE_EVENTS_DDL: &str = usage_events_ddl!();

/// Read-only share links (schema v35). Only the SHA-256 hash of the bearer
/// token is stored; the raw token is shown once at creation. `scope` selects
/// transcript, stateTree, or artifact view; `view_count` counts page views
/// without storing visitor addresses.
macro_rules! shares_ddl {
    () => {
        r#"
CREATE TABLE IF NOT EXISTS shares (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL CHECK (scope IN ('transcript', 'stateTree', 'artifact')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  view_count INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0)
);
CREATE INDEX IF NOT EXISTS idx_shares_session
  ON shares(session_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_shares_token_hash
  ON shares(token_hash);
"#
    };
}

pub(crate) const SHARES_DDL: &str = shares_ddl!();

/// The schema-v31 turn queue carries host-authored background reports beside
/// user prompts/steering, with JSON provenance kept only for those reports.
/// Shared by fresh databases and the v30 -> v31 table rebuild.
pub(crate) const TURN_QUEUE_DDL_V31: &str = r#"
CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  session_message_id TEXT,
  user_message_id  TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  voice_origin_json TEXT,
  kind             TEXT NOT NULL DEFAULT 'prompt'
                   CHECK (kind IN ('prompt', 'steer', 'background_report')),
  source_json      TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
"#;

pub(crate) const SCHEMA_LATEST: &str = concat!(
    r#"
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;

CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL,
  -- Optional command run in every new isolated worktree (schema v24, ADR 0329).
  worktree_setup_command TEXT
);

CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- Owning plugin id for a row a plugin declared in `contributes.providers`
  -- (schema v17, ADR 0259). NULL is a user-owned row: the plugin refreshes its
  -- own fields on every load, while the user path may edit or delete only the
  -- rows it owns.
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;

CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  sandbox_id  TEXT REFERENCES sandboxes(id) ON DELETE SET NULL,
  provider_id TEXT,
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',
  title_source TEXT NOT NULL DEFAULT 'legacy'
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit'
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,
  deleted_at  INTEGER,
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,
  todo_revision INTEGER NOT NULL DEFAULT 0,
  todo_updated_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated_id ON sessions(updated_at DESC, id DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_sandbox ON sessions(sandbox_id) WHERE sandbox_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;

"#,
    session_todo_ddl!(),
    r#"

CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);

CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running',
  provider_id   TEXT,
  model_id      TEXT,
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
CREATE INDEX idx_turns_ended_at ON turns(ended_at DESC);
CREATE UNIQUE INDEX idx_turns_one_running_session
  ON turns(session_id) WHERE status = 'running';

CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  session_message_id TEXT,
  user_message_id TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  voice_origin_json TEXT,
  kind             TEXT NOT NULL DEFAULT 'prompt'
                   CHECK (kind IN ('prompt', 'steer', 'background_report')),
  source_json      TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE notifications (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('task.completed', 'task.failed')),
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_title TEXT NOT NULL,
  turn_id    TEXT NOT NULL UNIQUE,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  read_at    INTEGER
);
CREATE INDEX idx_notifications_created ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;

CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,
  -- Message ids are immutable snapshot identities; a forked session shares
  -- them with its source, so uniqueness is per session rather than global.
  id           TEXT NOT NULL,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,
  role         TEXT NOT NULL,
  tool_name    TEXT,
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,
  created_at   INTEGER NOT NULL,
  streaming    INTEGER,
  UNIQUE (session_id, id),
  UNIQUE (session_id, seq)
);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;

-- The search RPCs rank every result set by `created_at` and cut it with a
-- LIMIT, while the write path's index is UNIQUE (session_id, seq). Without an
-- ordering index each statement materializes and sorts its complete match set
-- before it can emit the first row (`USE TEMP B-TREE FOR ORDER BY`): the
-- uncapped LIKE branch measured 30.2 ms to return 20 of 40k matches. This lets
-- the planner walk the newest rows and stop at the limit instead.
CREATE INDEX idx_messages_created ON messages(created_at DESC);
-- The per-session snippet lookup inside `session_search::search` sorts within
-- one session. `id` is the final term because the reading ORDER BY is
-- `created_at DESC, seq DESC, id ASC`, and the planner only skips the sort when
-- the index covers the whole term list.
CREATE INDEX idx_messages_session_created
  ON messages(session_id, created_at DESC, seq DESC, id ASC);

CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  op         TEXT NOT NULL,
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);

CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,
  revision_index  INTEGER NOT NULL,
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);

CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  status     TEXT NOT NULL DEFAULT 'running',
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);

CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts) WHERE session_id IS NOT NULL;

"#,
    memory_entries_ddl!(),
    background_agents_ddl!(),
    sandboxes_ddl!(),
    session_events_ddl!(),
    usage_events_ddl!(),
    shares_ddl!(),
    r#"
"#,
);

/// Approval storage is kept in one batch so fresh databases and migrations
/// cannot drift in table names, checks, or indexes.
pub(crate) const PLAN_APPROVALS_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS plan_approvals (
  request_id             TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id               TEXT NOT NULL,
  tool_call_id          TEXT NOT NULL UNIQUE,
  kind                  TEXT NOT NULL DEFAULT 'plan' CHECK (kind IN ('plan', 'goal')),
  plan_json             TEXT NOT NULL,
  title                 TEXT NOT NULL DEFAULT '',
  question              TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback              TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  expires_at            INTEGER,
  resolved_at           INTEGER,
  error_code            TEXT,
  artifact_relative_path TEXT,
  artifact_sha256       TEXT,
  artifact_size_bytes   INTEGER,
  version               INTEGER NOT NULL DEFAULT 1,
  execution_id          TEXT UNIQUE,
  execution_state       TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX IF NOT EXISTS idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
"#;
