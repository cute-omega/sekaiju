use super::*;

/// v33 adds the append-only session event log. The table is additive and has
/// no backfill: pre-existing sessions simply have no recorded events, which
/// replay reports explicitly instead of pretending an empty log is complete.
pub(crate) fn migrate_v32_to_v33(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 33 {
        return Ok(());
    }
    if version != 32 {
        return Err(anyhow!(
            "expected schema version 32 before v32 -> v33 migration, found {version}"
        ));
    }
    let backup = create_migration_backup(conn, path, 32)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(super::schema::SESSION_EVENTS_DDL)?;
    tx.pragma_update(None, "user_version", 33i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v32 to v33 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
