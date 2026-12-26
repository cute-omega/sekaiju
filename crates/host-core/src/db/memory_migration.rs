use super::*;

/// v29 records queued turn delivery kind; v30 adds the host-owned long-term
/// memory store. Additive: existing rows are untouched and a fresh database
/// receives the same DDL from `schema::SCHEMA_LATEST`.
pub(crate) fn migrate_v29_to_v30(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 30 {
        return Ok(());
    }
    if version != 29 {
        return Err(anyhow!(
            "expected schema version 29 before v29 -> v30 migration, found {version}"
        ));
    }
    let backup = create_migration_backup(conn, path, 29)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(super::schema::MEMORY_ENTRIES_DDL)?;
    tx.pragma_update(None, "user_version", 30i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v29 to v30 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
