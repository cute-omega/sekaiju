use super::*;

/// v30 stores long-term memory; v31 adds host-owned background agents and the
/// `background_report` turn-queue kind with JSON provenance. The queue table
/// is rebuilt once so its CHECK constraint can admit the new kind; existing
/// rows keep every column and index.
pub(crate) fn migrate_v30_to_v31(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 31 {
        return Ok(());
    }
    if version != 30 {
        return Err(anyhow!(
            "expected schema version 30 before v30 -> v31 migration, found {version}"
        ));
    }
    let backup = create_migration_backup(conn, path, 30)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(super::schema::BACKGROUND_AGENTS_DDL)?;
    tx.execute_batch(
        "ALTER TABLE turn_queue RENAME TO turn_queue_v30;
         DROP INDEX IF EXISTS idx_turn_queue_session;
         DROP INDEX IF EXISTS idx_turn_queue_idempotency;",
    )?;
    tx.execute_batch(super::schema::TURN_QUEUE_DDL_V31)?;
    tx.execute_batch(
        "INSERT INTO turn_queue (
            id, session_id, principal, idempotency_key, input_hash, content,
            attachments_json, session_message_id, user_message_id, permission_mode,
            position, priority, voice_origin_json, kind, source_json, created_at
         )
         SELECT id, session_id, principal, idempotency_key, input_hash, content,
                attachments_json, session_message_id, user_message_id, permission_mode,
                position, priority, voice_origin_json, kind, NULL, created_at
         FROM turn_queue_v30;
         DROP TABLE turn_queue_v30;",
    )?;
    tx.pragma_update(None, "user_version", 31i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v30 to v31 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
