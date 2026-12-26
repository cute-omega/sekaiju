use super::*;

/// v35 adds read-only share links. Only token hashes are stored; existing
/// sessions simply have no share rows and need no backfill.
pub(crate) fn migrate_v34_to_v35(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 35 {
        return Ok(());
    }
    if version != 34 {
        return Err(anyhow!(
            "expected schema version 34 before v34 -> v35 migration, found {version}"
        ));
    }
    let backup = create_migration_backup(conn, path, 34)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(super::schema::SHARES_DDL)?;
    tx.pragma_update(None, "user_version", 35i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v34 to v35 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
