use super::{create_migration_backup, Connection, Context, Path, Result};

/// v26 lets sessions share immutable message identities: state-tree forks
/// reuse the source context snapshot records verbatim, so `messages.id` is
/// unique per session instead of globally. Existing rows keep their `mid` so
/// the FTS index stays aligned.
const MESSAGES_V26_DDL: &str = r#"
CREATE TABLE messages_v26 (
  mid          INTEGER PRIMARY KEY,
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
"#;

const RESOURCES_V26_DDL: &str = r#"
CREATE TABLE session_state_resources_v26 (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  provider        TEXT NOT NULL,
  root_key        TEXT NOT NULL,
  commit_hash     TEXT NOT NULL,
  tree_hash       TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);
"#;

const MESSAGES_TRIGGERS_DDL: &str = r#"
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
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session_created
  ON messages(session_id, created_at DESC, seq DESC, id ASC);
"#;

pub(crate) fn migrate_v25_to_v26(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 25)?;
    let has_streaming: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages')
                       WHERE name = 'streaming')",
        [],
        |row| row.get(0),
    )?;
    let resources_have_fk: bool = conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM pragma_foreign_key_list('session_state_resources')
           WHERE \"table\" = 'sessions'
         )",
        [],
        |row| row.get(0),
    )?;
    let tx = conn.unchecked_transaction()?;
    if resources_have_fk {
        // Shared fork resources must survive deletion of the session that
        // captured them; cleanup now removes unreferenced resource rows.
        tx.execute_batch(
            "ALTER TABLE session_state_resources RENAME TO session_state_resources_v25;",
        )?;
        tx.execute_batch(RESOURCES_V26_DDL)?;
        tx.execute_batch(
            "INSERT INTO session_state_resources_v26
                (id, session_id, provider, root_key, commit_hash, tree_hash, created_at)
             SELECT id, session_id, provider, root_key, commit_hash, tree_hash, created_at
             FROM session_state_resources_v25;
             DROP TABLE session_state_resources_v25;
             ALTER TABLE session_state_resources_v26 RENAME TO session_state_resources;
             CREATE INDEX IF NOT EXISTS idx_session_state_resources_session
               ON session_state_resources(session_id);",
        )?;
    }
    tx.execute_batch(
        "DROP TRIGGER IF EXISTS messages_ai;
         DROP TRIGGER IF EXISTS messages_ad;
         DROP TRIGGER IF EXISTS messages_au;",
    )?;
    tx.execute_batch(MESSAGES_V26_DDL)?;
    let streaming = if has_streaming { "streaming" } else { "NULL" };
    tx.execute_batch(&format!(
        "INSERT INTO messages_v26
            (mid, id, session_id, turn_id, seq, role, tool_name, is_error, text,
             created_at, streaming)
         SELECT mid, id, session_id, turn_id, seq, role, tool_name, is_error, text,
                created_at, {streaming}
         FROM messages;"
    ))?;
    tx.execute_batch(
        "DROP TABLE messages;
         ALTER TABLE messages_v26 RENAME TO messages;",
    )?;
    tx.execute_batch(MESSAGES_TRIGGERS_DDL)?;
    tx.execute_batch("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');")?;
    tx.pragma_update(None, "user_version", 26i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v25 to v26 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
