use super::*;

/// v32 adds shared sandbox workspaces and binds sessions to them. The sandbox
/// table is additive; `sessions.sandbox_id` is nullable so existing sessions
/// keep their project/scratch workspace behavior unchanged.
pub(crate) fn migrate_v31_to_v32(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 32 {
        return Ok(());
    }
    if version != 31 {
        return Err(anyhow!(
            "expected schema version 31 before v31 -> v32 migration, found {version}"
        ));
    }
    let backup = create_migration_backup(conn, path, 31)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(super::schema::SANDBOXES_DDL)?;
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'sandbox_id'
         )",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        tx.execute_batch(
            "ALTER TABLE sessions
               ADD COLUMN sandbox_id TEXT REFERENCES sandboxes(id) ON DELETE SET NULL;",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_sessions_sandbox
           ON sessions(sandbox_id) WHERE sandbox_id IS NOT NULL;",
    )?;
    tx.pragma_update(None, "user_version", 32i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v31 to v32 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
