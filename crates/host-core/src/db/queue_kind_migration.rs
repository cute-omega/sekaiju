use super::{create_migration_backup, Connection, Context, Path, Result};

/// v29 records how a queued entry should be delivered: as the next prompt
/// (`prompt`, the previous behavior) or as a steering interjection into the
/// active turn (`steer`).
pub(crate) fn migrate_v28_to_v29(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 28)?;
    let tx = conn.unchecked_transaction()?;
    let has_kind: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turn_queue') WHERE name = 'kind')",
        [],
        |row| row.get(0),
    )?;
    if !has_kind {
        tx.execute_batch(
            "ALTER TABLE turn_queue ADD COLUMN kind TEXT NOT NULL DEFAULT 'prompt'
               CHECK (kind IN ('prompt', 'steer'));",
        )?;
    }
    tx.pragma_update(None, "user_version", 29i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v28 to v29 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
