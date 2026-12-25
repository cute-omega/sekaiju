use super::{create_migration_backup, Connection, Context, Path, Result};

/// v27 adds per-state plugin resource links and provider metadata columns on
/// `session_state_resources`. Existing directory-git rows keep their meaning:
/// empty snapshot_ref, status "complete", and an empty summary object.
const PROVIDER_LINKS_V27_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS session_state_provider_resources (
  state_id             TEXT NOT NULL REFERENCES session_states(id) ON DELETE CASCADE,
  provider             TEXT NOT NULL,
  resource_snapshot_id TEXT NOT NULL REFERENCES session_state_resources(id) ON DELETE CASCADE,
  PRIMARY KEY (state_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_session_state_provider_resources_resource
  ON session_state_provider_resources(resource_snapshot_id);
"#;

pub(crate) fn migrate_v26_to_v27(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 26)?;
    let has_column = |name: &str| -> Result<bool> {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_state_resources')
                           WHERE name = ?1)",
            [name],
            |row| row.get(0),
        )?)
    };
    let has_snapshot_ref = has_column("snapshot_ref")?;
    let has_status = has_column("status")?;
    let has_summary = has_column("summary_json")?;
    let tx = conn.unchecked_transaction()?;
    if !has_snapshot_ref {
        tx.execute_batch(
            "ALTER TABLE session_state_resources
               ADD COLUMN snapshot_ref TEXT NOT NULL DEFAULT '';",
        )?;
    }
    if !has_status {
        tx.execute_batch(
            "ALTER TABLE session_state_resources
               ADD COLUMN status TEXT NOT NULL DEFAULT 'complete';",
        )?;
    }
    if !has_summary {
        tx.execute_batch(
            "ALTER TABLE session_state_resources
               ADD COLUMN summary_json TEXT NOT NULL DEFAULT '{}';",
        )?;
    }
    tx.execute_batch(PROVIDER_LINKS_V27_DDL)?;
    tx.pragma_update(None, "user_version", 27i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v26 to v27 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
