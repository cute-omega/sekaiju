use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// v25 index DDL. Historically `session_state_resources` cascaded with its
/// creating session; v26 removes that FK because forks share immutable
/// resource snapshots with their source.
const SESSION_STATES_V25_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS session_states (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_state_id       TEXT REFERENCES session_states(id) ON DELETE CASCADE,
  edge_kind             TEXT NOT NULL, -- root | context | resources
  resource_depth        INTEGER NOT NULL,
  context_snapshot_id   TEXT NOT NULL,
  resource_snapshot_id  TEXT NOT NULL,
  resource_tree_hash    TEXT NOT NULL,
  capture_status        TEXT NOT NULL, -- complete | incomplete
  transition_kind       TEXT,
  summary_json          TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_states_session_created
  ON session_states(session_id, created_at, id);

CREATE TABLE IF NOT EXISTS session_state_resources (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL,
  root_key        TEXT NOT NULL,
  commit_hash     TEXT NOT NULL,
  tree_hash       TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_state_heads (
  session_id       TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  current_state_id TEXT NOT NULL REFERENCES session_states(id) ON DELETE CASCADE,
  updated_at       INTEGER NOT NULL
);
"#;

/// Current (v28) state-tree schema shared by fresh databases. Resource rows
/// remember the session that captured them for repository naming, but they are
/// not cascaded on session deletion: a forked session can still reference the
/// source snapshot and startup GC removes rows only once unreachable. Plugin
/// provider rows carry an opaque snapshot_ref and JSON summary, and are linked
/// to states through `session_state_provider_resources`. v28 adds per-session
/// provider environment overlays applied to Bash children.
pub(crate) const SESSION_STATES_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS session_states (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_state_id       TEXT REFERENCES session_states(id) ON DELETE CASCADE,
  edge_kind             TEXT NOT NULL, -- root | context | resources
  resource_depth        INTEGER NOT NULL,
  context_snapshot_id   TEXT NOT NULL,
  resource_snapshot_id  TEXT NOT NULL,
  resource_tree_hash    TEXT NOT NULL,
  capture_status        TEXT NOT NULL, -- complete | incomplete
  transition_kind       TEXT,
  summary_json          TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_states_session_created
  ON session_states(session_id, created_at, id);

CREATE TABLE IF NOT EXISTS session_state_resources (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  provider        TEXT NOT NULL,
  root_key        TEXT NOT NULL,
  commit_hash     TEXT NOT NULL,
  tree_hash       TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  snapshot_ref    TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'complete',
  summary_json    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_session_state_resources_session
  ON session_state_resources(session_id);

CREATE TABLE IF NOT EXISTS session_state_provider_resources (
  state_id             TEXT NOT NULL REFERENCES session_states(id) ON DELETE CASCADE,
  provider             TEXT NOT NULL,
  resource_snapshot_id TEXT NOT NULL REFERENCES session_state_resources(id) ON DELETE CASCADE,
  PRIMARY KEY (state_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_session_state_provider_resources_resource
  ON session_state_provider_resources(resource_snapshot_id);

CREATE TABLE IF NOT EXISTS session_state_env_overlays (
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider_key TEXT NOT NULL,
  name         TEXT NOT NULL,
  value        TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, provider_key, name)
);

CREATE TABLE IF NOT EXISTS session_state_heads (
  session_id       TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  current_state_id TEXT NOT NULL REFERENCES session_states(id) ON DELETE CASCADE,
  updated_at       INTEGER NOT NULL
);
"#;

fn migrate_v24_to_v25_tx(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(SESSION_STATES_V25_DDL)?;
    tx.pragma_update(None, "user_version", 25i64)?;
    Ok(())
}

pub(crate) fn migrate_v24_to_v25(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 24)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v24_to_v25_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v24 to v25 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
