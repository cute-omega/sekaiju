use super::*;
use crate::db::{ms_to_ts, now_ms, Database};
use crate::sessions::{self, UiMessage};
use crate::todos;
use serde_json::json;
use std::path::Path;

fn open_db(dir: &Path) -> Database {
    Database::open(&dir.join("pi.sqlite")).unwrap()
}

fn new_session(db: &Database, name: &str) -> sessions::SessionSummary {
    sessions::create_session(
        db,
        Some(name.to_string()),
        Some("agent".into()),
        Some("provider".into()),
        Some("model".into()),
        None,
    )
    .unwrap()
}

fn message(id: &str, role: &str, content: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id,
        "role": role,
        "content": content,
        "createdAt": "2026-01-01T00:00:00.000Z",
    }))
    .unwrap()
}

fn user_message(id: &str, content: &str) -> UiMessage {
    message(id, "user", content)
}

fn assistant_message(id: &str, content: &str, status: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id,
        "role": "assistant",
        "content": content,
        "createdAt": "2026-01-01T00:00:01.000Z",
        "status": status,
    }))
    .unwrap()
}

fn insert_state_head(db: &Database, session_id: &str, state_id: &str) {
    let summary = serde_json::to_string(&crate::session_states::StateSummary {
        transition_kind: "root".into(),
        context: Default::default(),
        resource: Default::default(),
        capture_error: None,
        origin: None,
    })
    .unwrap();
    db.conn()
        .execute(
            "INSERT INTO session_states
                (id, session_id, parent_state_id, edge_kind, resource_depth,
                 context_snapshot_id, resource_snapshot_id, resource_tree_hash,
                 capture_status, transition_kind, summary_json, created_at)
             VALUES (?1, ?2, NULL, 'root', 0, '', '', '', 'complete', 'root', ?3, 1)",
            params![state_id, session_id, summary],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO session_state_heads (session_id, current_state_id, updated_at)
             VALUES (?1, ?2, 1)",
            params![session_id, state_id],
        )
        .unwrap();
}

#[test]
fn append_is_transactional_and_chain_hashes_cover_every_row() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    let session = new_session(&db, "Events");
    let first = append(
        &db,
        &session.id,
        KIND_TURN_STARTED,
        Some("turn-1"),
        json!({"providerId": "p", "modelId": "m"}),
    )
    .unwrap()
    .unwrap();
    let second = append(
        &db,
        &session.id,
        KIND_MESSAGE_APPENDED,
        Some("turn-1"),
        json!({"message": {"id": "u1", "role": "user", "content": "hello"}}),
    )
    .unwrap()
    .unwrap();
    assert!(second.seq > first.seq);
    assert_eq!(second.prev_hash.as_deref(), Some(first.hash.as_str()));

    let raw = raw_events(&db, &session.id).unwrap();
    let stored = raw.iter().find(|event| event.seq == second.seq).unwrap();
    assert_eq!(
        stored.hash,
        event_hash(
            Some(&first.hash),
            second.seq,
            &session.id,
            KIND_MESSAGE_APPENDED,
            &stored.payload_text
        )
    );
    let status = chain_status(&db, &session.id).unwrap();
    assert!(status.ok, "{status:?}");
    assert_eq!(status.event_count, 2);
    assert!(!status.truncated);

    // A failed insert is rolled back and leaves the chain untouched.
    db.conn()
        .execute_batch(
            "CREATE TRIGGER reject_event_error BEFORE INSERT ON session_events
             WHEN NEW.kind = 'error'
             BEGIN SELECT RAISE(ABORT, 'forced event failure'); END;",
        )
        .unwrap();
    let error = append(
        &db,
        &session.id,
        KIND_ERROR,
        Some("turn-1"),
        json!({"code": "TEST", "message": "boom"}),
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("forced event failure"),
        "{error}"
    );
    let after_failure = raw_events(&db, &session.id).unwrap();
    assert_eq!(after_failure.len(), 2);
    assert!(chain_status(&db, &session.id).unwrap().ok);

    // An uncommitted append inside a caller transaction is invisible.
    let tx = db.conn().unchecked_transaction().unwrap();
    append_in_tx(
        &tx,
        &session.id,
        KIND_TODO_UPDATED,
        Some("turn-1"),
        json!({"todos": [], "revision": 1, "updatedAt": 2}),
    )
    .unwrap();
    drop(tx);
    assert_eq!(raw_events(&db, &session.id).unwrap().len(), 2);
}

#[test]
fn chain_validation_reports_the_first_tampered_or_unlinked_row() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    let session = new_session(&db, "Tamper");
    let first = append(&db, &session.id, KIND_TURN_STARTED, None, json!({"n": 1}))
        .unwrap()
        .unwrap();
    let second = append(&db, &session.id, KIND_ERROR, None, json!({"n": 2}))
        .unwrap()
        .unwrap();
    append(&db, &session.id, KIND_TURN_FINISHED, None, json!({"n": 3}))
        .unwrap()
        .unwrap();
    assert!(chain_status(&db, &session.id).unwrap().ok);

    db.conn()
        .execute(
            "UPDATE session_events SET payload = ?1 WHERE seq = ?2",
            params![json!({"n": 99}).to_string(), second.seq],
        )
        .unwrap();
    let broken = chain_status(&db, &session.id).unwrap();
    assert!(!broken.ok);
    assert_eq!(broken.broken_at_seq, Some(second.seq));
    assert_eq!(broken.reason.as_deref(), Some("hash mismatch"));

    // Restoring the payload clears the hash mismatch, and deleting the middle
    // row is caught at the next row's previous-hash link.
    db.conn()
        .execute(
            "UPDATE session_events SET payload = ?1 WHERE seq = ?2",
            params![json!({"n": 2}).to_string(), second.seq],
        )
        .unwrap();
    assert!(chain_status(&db, &session.id).unwrap().ok);
    db.conn()
        .execute(
            "DELETE FROM session_events WHERE seq = ?1",
            params![second.seq],
        )
        .unwrap();
    let unlinked = chain_status(&db, &session.id).unwrap();
    assert!(!unlinked.ok);
    assert_eq!(
        unlinked.broken_at_seq,
        Some(raw_events(&db, &session.id).unwrap()[1].seq)
    );
    let _ = first;
}

#[test]
fn retention_trims_only_a_prefix_and_writes_a_trim_marker() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    db.set_setting(
        "app",
        &json!({"sessionEvents": {"enabled": true, "retentionDays": 1}}),
    )
    .unwrap();
    let session = new_session(&db, "Retention");
    let mut seqs = Vec::new();
    let mut owner = Vec::new();
    for index in 0..3 {
        let event = append(
            &db,
            &session.id,
            KIND_MESSAGE_APPENDED,
            None,
            json!({"message": {"id": format!("u{index}"), "role": "user", "content": "x"}}),
        )
        .unwrap()
        .unwrap();
        seqs.push(event.seq);
    }
    let old = now_ms() - 2 * 24 * 60 * 60 * 1000;
    for seq in &seqs[..2] {
        db.conn()
            .execute(
                "UPDATE session_events SET ts = ?1 WHERE seq = ?2",
                params![old, seq],
            )
            .unwrap();
    }
    let fresh = append(
        &db,
        &session.id,
        KIND_TURN_FINISHED,
        None,
        json!({"status": "completed"}),
    )
    .unwrap()
    .unwrap();
    let remaining = raw_events(&db, &session.id).unwrap();
    owner.extend(remaining.iter().map(|event| event.seq));
    assert!(!owner.contains(&seqs[0]));
    assert!(!owner.contains(&seqs[1]));
    assert!(owner.contains(&seqs[2]));
    assert!(owner.contains(&fresh.seq));
    let marker = remaining
        .iter()
        .find(|event| event.kind == KIND_LOG_TRIMMED)
        .expect("scratch marker present");
    assert_eq!(marker.payload["removed"], 2);
    assert_eq!(marker.payload["retentionDays"], 1);
    assert_eq!(fresh.seq, seqs[2] + 1);
    let chain = chain_status(&db, &session.id).unwrap();
    assert!(chain.ok, "{chain:?}");
    assert!(chain.truncated);
    assert_eq!(chain.trimmed_at_seq, Some(marker.seq));
    let view = events_view(&db, &session.id).unwrap();
    assert!(!view.replayable);
    assert_eq!(view.reason.as_deref(), Some("TRIMMED"));
    let replayed = replay(&db, &session.id).unwrap();
    assert!(!replayed.replayable);
    assert_eq!(replayed.reason.as_deref(), Some("TRIMMED"));

    // The hard per-session cap keeps a bounded suffix plus one trim marker.
    let tx = db.conn().unchecked_transaction().unwrap();
    let settings = EventSettings {
        enabled: true,
        retention_days: 30,
    };
    trim_prefix(&tx, &session.id, now_ms(), settings, 3).unwrap();
    tx.commit().unwrap();
    let capped = raw_events(&db, &session.id).unwrap();
    assert!(capped.len() <= 3, "{}", capped.len());
    assert_eq!(capped.last().unwrap().kind, KIND_LOG_TRIMMED);
}

#[test]
fn schema_v32_migrates_to_event_log_without_touching_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let session_id = {
        let db = Database::open(&path).unwrap();
        db.set_setting(
            "app",
            &json!({"sessionEvents": {"enabled": true, "retentionDays": 7}}),
        )
        .unwrap();
        let session = new_session(&db, "Migrating v32");
        db.conn()
            .execute_batch(
                "DROP TABLE session_events;
                 PRAGMA user_version = 32;",
            )
            .unwrap();
        assert!(!crate::db::migration_backup_path(&path, 32).exists());
        session.id
    };
    let db = Database::open(&path).unwrap();
    assert_eq!(crate::db::SCHEMA_VERSION, 35);
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        34
    );
    assert!(crate::db::migration_backup_path(&path, 32).exists());
    let has_table: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_events')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(has_table);
    assert!(sessions::session_summary(&db, &session_id)
        .unwrap()
        .is_some());
    assert_eq!(settings(&db).retention_days, 7);
    let event = append(
        &db,
        &session_id,
        KIND_TURN_STARTED,
        Some("turn-after-migration"),
        json!({}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(event.seq, 1);
    assert!(event.prev_hash.is_none());
    assert!(chain_status(&db, &session_id).unwrap().ok);
    drop(db);
    // Reopening the already-migrated database is idempotent.
    let reopened = Database::open(&path).unwrap();
    assert_eq!(chain_status(&reopened, &session_id).unwrap().event_count, 1);
}

#[test]
fn disabled_logging_records_nothing_and_replay_is_explicit() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    db.set_setting(
        "app",
        &json!({"sessionEvents": {"enabled": false, "retentionDays": 30}}),
    )
    .unwrap();
    let session = new_session(&db, "Disabled");
    let turn = sessions::begin_turn(&db, &session.id, None, None).unwrap();
    assert!(raw_events(&db, &session.id).unwrap().is_empty());
    sessions::append_message(&db, &session.id, &user_message("u1", "hi"), Some(&turn)).unwrap();
    assert!(raw_events(&db, &session.id).unwrap().is_empty());
    let view = events_view(&db, &session.id).unwrap();
    assert!(!view.enabled);
    assert!(!view.replayable);
    assert_eq!(view.reason.as_deref(), Some("DISABLED"));
    let replayed = replay(&db, &session.id).unwrap();
    assert!(!replayed.replayable);
    assert_eq!(replayed.reason.as_deref(), Some("DISABLED"));
}

#[test]
fn replay_rebuilds_transcript_revisions_todo_and_state_and_matches_projection() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    let session = new_session(&db, "Replay");
    let turn = sessions::begin_turn(&db, &session.id, Some("provider"), Some("model")).unwrap();
    let user = user_message("u1", "hello");
    let reply = assistant_message("a1", "world", "complete");
    sessions::append_message(&db, &session.id, &user, Some(&turn)).unwrap();
    sessions::append_message(&db, &session.id, &reply, Some(&turn)).unwrap();
    let normalized = todos::normalize_input(&json!({
        "todos": [
            {"content": "first", "status": "in_progress", "priority": "high"},
            {"content": "second", "status": "pending"}
        ]
    }))
    .unwrap();
    todos::replace_for_turn(&db, &session.id, Some(&turn), &normalized).unwrap();
    sessions::save_message_revision(&db, &session.id, "u1", &[user.clone(), reply.clone()], true)
        .unwrap();
    insert_state_head(&db, &session.id, "state-replay-1");
    append(
        &db,
        &session.id,
        KIND_STATE_SWITCHED,
        None,
        json!({"op": "capture", "currentStateId": "state-replay-1"}),
    )
    .unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();

    let replayed = replay(&db, &session.id).unwrap();
    assert!(replayed.replayable, "{replayed:?}");
    let diff = replayed.diff.as_ref().unwrap();
    assert!(diff.consistent, "{diff:?}");
    let projection = replayed.replay.as_ref().unwrap();
    let current = sessions::get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&projection.transcript).unwrap(),
        serde_json::to_value(&current.messages).unwrap()
    );
    assert_eq!(
        projection.current_state_id.as_deref(),
        Some("state-replay-1")
    );
    assert_eq!(projection.todos.revision, 1);
    assert_eq!(projection.todos.todos.len(), 2);
    assert_eq!(projection.message_revisions.len(), 1);
    assert!(projection.message_revisions[0].is_active);

    // A projection change that was never logged is reported field-by-field.
    db.conn()
        .execute(
            "UPDATE sessions SET todo_revision = todo_revision + 1 WHERE id = ?1",
            params![session.id],
        )
        .unwrap();
    let drifted = replay(&db, &session.id).unwrap();
    let diff = drifted.diff.as_ref().unwrap();
    assert!(!diff.consistent);
    assert!(diff.mismatched.contains(&"todos".to_string()));
    assert!(!diff.fields.todos.consistent);
    assert!(diff.fields.transcript.consistent);
}

#[test]
fn replay_of_tampered_log_is_unavailable_not_silent() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    let session = new_session(&db, "Broken replay");
    append(&db, &session.id, KIND_TURN_STARTED, None, json!({})).unwrap();
    let second = append(&db, &session.id, KIND_ERROR, None, json!({"message": "x"}))
        .unwrap()
        .unwrap();
    db.conn()
        .execute(
            "UPDATE session_events SET payload = '{\"tampered\":true}' WHERE seq = ?1",
            params![second.seq],
        )
        .unwrap();
    let replayed = replay(&db, &session.id).unwrap();
    assert!(!replayed.replayable);
    assert_eq!(replayed.reason.as_deref(), Some("CHAIN_BROKEN"));
    assert_eq!(replayed.chain.broken_at_seq, Some(second.seq));
}

fn copy_dir(source: &Path, target: &Path) {
    std::fs::create_dir_all(target).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let destination = target.join(entry.file_name());
        if path.is_dir() {
            copy_dir(&path, &destination);
        } else {
            std::fs::copy(&path, &destination).unwrap();
        }
    }
}

fn sqlite_message_count(path: &Path) -> i64 {
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .unwrap()
}

fn snapshot(db: &Database, target: &Path) {
    db.conn()
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
    copy_dir(db.data_dir(), target);
}

#[test]
fn recovery_is_idempotent_and_deterministic_at_every_event_kind_cut() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(dir.path());
    let session = new_session(&db, "Crash fixture");
    let turn = sessions::begin_turn(&db, &session.id, Some("provider"), Some("model")).unwrap();
    let snapshots = tempfile::tempdir().unwrap();
    let mut cuts: Vec<(String, std::path::PathBuf)> = Vec::new();
    let mut take = |label: &str, db: &Database| {
        let target = snapshots.path().join(label);
        snapshot(db, &target);
        cuts.push((label.to_string(), target));
    };

    take("turn.started", &db);

    sessions::append_message(&db, &session.id, &user_message("u1", "hello"), Some(&turn)).unwrap();
    take("message.appended", &db);

    append(
        &db,
        &session.id,
        KIND_MODEL_REQUEST,
        Some(&turn),
        json!({"providerId": "provider", "modelId": "model", "messageCount": 1}),
    )
    .unwrap();
    take("model.request", &db);

    let pending = assistant_message("a1", "", "streaming");
    let (record, _) = sessions::ui_to_record(&pending);
    crate::transcripts::write_inflight(
        db.data_dir(),
        &session.id,
        &crate::transcripts::InflightRecord {
            schema: crate::transcripts::INFLIGHT_SCHEMA,
            session_id: session.id.clone(),
            turn_id: Some(turn.clone()),
            saved_at: ms_to_ts(now_ms()),
            message: record,
        },
    )
    .unwrap();
    append(
        &db,
        &session.id,
        KIND_MODEL_RESPONSE,
        Some(&turn),
        json!({"messageId": "a1", "status": "complete", "hasToolCalls": false}),
    )
    .unwrap();
    take("model.response", &db);
    let a1 = assistant_message("a1", "answer one", "complete");
    sessions::append_message(&db, &session.id, &a1, Some(&turn)).unwrap();

    append(
        &db,
        &session.id,
        KIND_TOOL_CALL,
        Some(&turn),
        json!({"toolName": "Read", "toolCallId": "tool-1", "args": {"path": "x"}}),
    )
    .unwrap();
    take("tool.call", &db);
    append(
        &db,
        &session.id,
        KIND_PERMISSION_REQUESTED,
        Some(&turn),
        json!({"requestId": "req-1", "toolCallId": "tool-1", "toolName": "Read", "risk": "low"}),
    )
    .unwrap();
    take("permission.requested", &db);
    append(
        &db,
        &session.id,
        KIND_PERMISSION_RESOLVED,
        Some(&turn),
        json!({"requestId": "req-1", "toolCallId": "tool-1", "toolName": "Read", "decision": "allow-once"}),
    )
    .unwrap();
    take("permission.resolved", &db);
    append(
        &db,
        &session.id,
        KIND_TOOL_RESULT,
        Some(&turn),
        json!({"toolName": "Read", "toolCallId": "tool-1", "ok": true, "durationMs": 4}),
    )
    .unwrap();
    take("tool.result", &db);

    let normalized = todos::normalize_input(&json!({
        "todos": [{"content": "keep going", "status": "in_progress"}]
    }))
    .unwrap();
    todos::replace_for_turn(&db, &session.id, Some(&turn), &normalized).unwrap();
    take("todo.updated", &db);

    let current = sessions::get_session(&db, &session.id)
        .unwrap()
        .unwrap()
        .messages;
    sessions::replace_messages(&db, &session.id, &current).unwrap();
    take("message.revised", &db);

    insert_state_head(&db, &session.id, "state-crash-1");
    append(
        &db,
        &session.id,
        KIND_STATE_SWITCHED,
        None,
        json!({"op": "capture", "currentStateId": "state-crash-1"}),
    )
    .unwrap();
    take("state.switched", &db);

    append(
        &db,
        &session.id,
        KIND_ERROR,
        Some(&turn),
        json!({"code": "TEST_ERROR", "message": "non-fatal scripted error"}),
    )
    .unwrap();
    take("error", &db);

    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    take("turn.finished", &db);

    let mut saw_running_recovery = 0usize;
    for (label, source) in &cuts {
        let run_a = tempfile::tempdir().unwrap();
        let run_b = tempfile::tempdir().unwrap();
        copy_dir(source, run_a.path());
        copy_dir(source, run_b.path());
        let db_file = run_a.path().join("pi.sqlite");
        let messages_before = sqlite_message_count(&db_file);
        let last_kind_before: String = {
            let conn = rusqlite::Connection::open(&db_file).unwrap();
            conn.query_row(
                "SELECT kind FROM session_events WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap()
        };
        let status_before: String = {
            let conn = rusqlite::Connection::open(&db_file).unwrap();
            conn.query_row(
                "SELECT status FROM turns WHERE id = ?1",
                params![turn],
                |row| row.get(0),
            )
            .unwrap()
        };

        let recovered_a = Database::open(&run_a.path().join("pi.sqlite")).unwrap();
        let recovered_b = Database::open(&run_b.path().join("pi.sqlite")).unwrap();
        let status_a: String = recovered_a
            .conn()
            .query_row(
                "SELECT status FROM turns WHERE id = ?1",
                params![turn],
                |row| row.get(0),
            )
            .unwrap();
        let status_b: String = recovered_b
            .conn()
            .query_row(
                "SELECT status FROM turns WHERE id = ?1",
                params![turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status_a, status_b, "cut {label}");
        let messages_a: i64 = recovered_a
            .conn()
            .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        let messages_b: i64 = recovered_b
            .conn()
            .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(messages_a, messages_b, "cut {label}");
        assert!(chain_status(&recovered_a, &session.id).unwrap().ok);

        let events_a = raw_events(&recovered_a, &session.id).unwrap();
        if status_before == "running" {
            saw_running_recovery += 1;
            assert_ne!(status_a, "running", "cut {label}");
            let recovery_events: Vec<_> = events_a
                .iter()
                .filter(|event| event.kind == KIND_RECOVERY)
                .collect();
            assert_eq!(recovery_events.len(), 1, "cut {label}");
            let recovered_finish = events_a.last().unwrap();
            assert_eq!(recovered_finish.kind, KIND_TURN_FINISHED, "cut {label}");
            assert_eq!(recovered_finish.payload["recovered"], true);
            if last_kind_before == KIND_MODEL_RESPONSE {
                assert_eq!(status_a, "completed", "cut {label}");
                assert_eq!(messages_a, messages_before + 1, "cut {label}");
                assert_eq!(
                    recovery_events[0].payload["action"],
                    "append_model_response"
                );
            } else {
                assert_eq!(status_a, "interrupted", "cut {label}");
                assert_eq!(messages_a, messages_before, "cut {label}");
                if matches!(
                    last_kind_before.as_str(),
                    KIND_TOOL_CALL | KIND_PERMISSION_REQUESTED | KIND_PERMISSION_RESOLVED
                ) {
                    assert_eq!(recovery_events[0].payload["action"], "tool_interrupted");
                    assert_eq!(
                        recovery_events[0].payload["toolCallId"], "tool-1",
                        "cut {label}"
                    );
                }
            }
        } else {
            assert_eq!(status_before, "completed", "cut {label}");
            assert_eq!(status_a, "completed", "cut {label}");
            assert_eq!(messages_a, messages_before, "cut {label}");
            assert!(events_a.iter().all(|event| event.kind != KIND_RECOVERY));
        }

        // Reopening a recovered database performs no second recover and adds
        // no duplicate side effect.
        let seq_before_reopen: Option<i64> = recovered_a
            .conn()
            .query_row(
                "SELECT MAX(seq) FROM session_events WHERE session_id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        drop(recovered_a);
        let reopened = Database::open(&run_a.path().join("pi.sqlite")).unwrap();
        let status_again: String = reopened
            .conn()
            .query_row(
                "SELECT status FROM turns WHERE id = ?1",
                params![turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status_again, status_a, "cut {label}");
        let messages_again: i64 = reopened
            .conn()
            .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(messages_again, messages_a, "cut {label}");
        let seq_after_reopen: Option<i64> = reopened
            .conn()
            .query_row(
                "SELECT MAX(seq) FROM session_events WHERE session_id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(seq_after_reopen, seq_before_reopen, "cut {label}");
        drop(recovered_b);
    }
    assert!(
        saw_running_recovery >= 10,
        "covered {saw_running_recovery} cuts"
    );
}

#[test]
fn legacy_running_turn_without_events_is_still_aborted_on_open() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let session_id = {
        let db = Database::open(&path).unwrap();
        let session = new_session(&db, "Legacy");
        append(&db, &session.id, KIND_TURN_STARTED, None, json!({})).unwrap();
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, started_at)
                 VALUES ('legacy-running', ?1, 1)",
                params![session.id],
            )
            .unwrap();
        // Remove the evented turn and leave only the legacy turn running.
        db.conn()
            .execute(
                "DELETE FROM session_events WHERE session_id = ?1",
                params![session.id],
            )
            .unwrap();
        session.id
    };
    drop(path);
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let (status, code): (String, Option<String>) = db
        .conn()
        .query_row(
            "SELECT status, error_code FROM turns WHERE id = 'legacy-running'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(status, "aborted");
    assert_eq!(code.as_deref(), Some("TURN_ABORTED"));
    let recovered = replay(&db, &session_id).unwrap();
    assert!(!recovered.replayable);
    assert_eq!(recovered.reason.as_deref(), Some("INCOMPLETE"));
}
