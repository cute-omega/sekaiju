use super::*;

/// v34 adds the immutable per-model-operation usage ledger. Existing turn
/// usage snapshots stay in `turns.usage_json`; new usage reports are mirrored
/// here with provider/model prices applied at record time.
pub(crate) fn migrate_v33_to_v34(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 34 {
        return Ok(());
    }
    if version != 33 {
        return Err(anyhow!(
            "expected schema version 33 before v33 -> v34 migration, found {version}"
        ));
    }
    let backup = create_migration_backup(conn, path, 33)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(super::schema::USAGE_EVENTS_DDL)?;
    tx.pragma_update(None, "user_version", 34i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v33 to v34 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
