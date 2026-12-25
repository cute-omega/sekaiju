use super::{create_migration_backup, Connection, Context, Path, Result};

/// v28 adds the per-session, per-provider environment overlay applied to Bash
/// children. NULL `value` means explicitly remove that variable.
pub(crate) const ENV_OVERLAY_V28_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS session_state_env_overlays (
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider_key TEXT NOT NULL,
  name         TEXT NOT NULL,
  value        TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, provider_key, name)
);
"#;

pub(crate) fn migrate_v27_to_v28(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 27)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(ENV_OVERLAY_V28_DDL)?;
    tx.pragma_update(None, "user_version", 28i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v27 to v28 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
