use super::*;
use crate::db::{migration_backup_path, SCHEMA_VERSION};
use crate::sessions;
use chrono::Local;
use rusqlite::params;

fn open_db() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (dir, db)
}

fn create_session(db: &Database, title: &str) -> String {
    sessions::create_session(
        db,
        Some(title.into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap()
    .id
}

fn manual_trigger() -> Value {
    json!({ "kind": "manual" })
}

fn create_manual(db: &Database, session_id: &str, title: &str, now: i64) -> BackgroundAgent {
    create(
        db,
        session_id,
        Some(title),
        Some("Report progress."),
        Some(&manual_trigger()),
        now,
    )
    .unwrap()
}

fn append_ui(
    db: &Database,
    session_id: &str,
    id: &str,
    role: &str,
    content: &str,
    turn: Option<&str>,
) {
    let message: sessions::UiMessage = serde_json::from_value(json!({
        "id": id,
        "role": role,
        "content": content,
        "createdAt": "2026-09-21T09:00:00.000Z",
    }))
    .unwrap();
    sessions::append_message(db, session_id, &message, turn).unwrap();
}

fn queue_rows(db: &Database, session_id: &str) -> Vec<crate::turn_queue::QueuedTurn> {
    crate::turn_queue::list(db, Some(session_id)).unwrap()
}

#[test]
fn v30_fixture_migrates_turn_queue_and_creates_background_agents() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let session_id;
    {
        let db = Database::open(&path).unwrap();
        let id = create_session(&db, "Migration parent");
        session_id = id;
        db.kv_set("test", "keep", &json!({ "value": 9 })).unwrap();
        db.conn()
            .execute_batch(&format!(
                "DROP TABLE background_agents;
                 DROP TABLE turn_queue;
                 CREATE TABLE turn_queue (
                   id               TEXT PRIMARY KEY,
                   session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                   principal        TEXT NOT NULL,
                   idempotency_key  TEXT,
                   input_hash       TEXT NOT NULL,
                   content          TEXT NOT NULL,
                   attachments_json TEXT,
                   session_message_id TEXT,
                   user_message_id  TEXT,
                   permission_mode  TEXT NOT NULL,
                   position         INTEGER NOT NULL,
                   priority         INTEGER,
                   voice_origin_json TEXT,
                   kind             TEXT NOT NULL DEFAULT 'prompt'
                                    CHECK (kind IN ('prompt', 'steer')),
                   created_at       INTEGER NOT NULL
                 );
                 INSERT INTO turn_queue (
                   id, session_id, principal, idempotency_key, input_hash, content,
                   attachments_json, session_message_id, user_message_id, permission_mode,
                   position, priority, voice_origin_json, kind, created_at
                 ) VALUES (
                   'queue-old', '{session_id}', 'desktop', NULL, 'hash',
                   'queued before v31', NULL, 'sm1', 'um1', 'ask', 1, 2, NULL, 'steer', 1000
                 );
                 PRAGMA user_version = 30;"
            ))
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(SCHEMA_VERSION, 35);
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        35
    );
    assert!(migration_backup_path(&path, 30).exists());
    assert_eq!(
        db.kv_get("test", "keep").unwrap(),
        Some(json!({ "value": 9 }))
    );
    let entries = queue_rows(&db, &session_id);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].id, "queue-old");
    assert_eq!(entries[0].kind, "steer");
    assert_eq!(entries[0].source, None);
    assert_eq!(entries[0].user_message_id.as_deref(), Some("um1"));
    assert_eq!(entries[0].priority, Some(2));

    // The new queue kind and provenance work after migration.
    let report = crate::turn_queue::push_background_report(
        &db,
        &session_id,
        "hello from background",
        "bga_test",
        "Watcher",
    )
    .unwrap();
    assert_eq!(report.kind, "background_report");
    assert_eq!(
        report.source,
        Some(json!({ "agentId": "bga_test", "title": "Watcher" }))
    );

    // Re-running the migration step and reopening are no-ops.
    crate::db::migrate_v30_to_v31(db.conn(), &path).unwrap();
    drop(db);
    let reopened = Database::open(&path).unwrap();
    assert_eq!(
        reopened
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        35
    );
    assert_eq!(
        reopened.kv_get("test", "keep").unwrap(),
        Some(json!({ "value": 9 }))
    );
}

#[test]
fn store_crud_validation_and_per_session_limit() {
    let (_dir, db) = open_db();
    let session_a = create_session(&db, "A");
    let session_b = create_session(&db, "B");
    let now = 1_700_000_000_000i64;

    let interval = create(
        &db,
        &session_a,
        Some("  Watcher  "),
        Some("  Check the build  "),
        Some(&json!({ "kind": "interval", "spec": 90 })),
        now,
    )
    .unwrap();
    assert_eq!(interval.title, "Watcher");
    assert_eq!(interval.instructions, "Check the build");
    assert_eq!(interval.trigger_kind, "interval");
    assert_eq!(interval.trigger_spec.as_deref(), Some("90"));
    assert_eq!(interval.status, "idle");
    assert_eq!(
        next_run_at("interval", interval.trigger_spec.as_deref(), now),
        interval.next_run_at.as_deref().map(crate::db::ts_to_ms)
    );
    assert_eq!(interval.run_count, 0);
    assert_eq!(interval.internal_session_id, format!("bg-{}", interval.id));

    let manual = create_manual(&db, &session_a, "Manual", now);
    assert_eq!(manual.next_run_at, None);
    assert_eq!(list(&db, Some(&session_a)).unwrap().len(), 2);
    assert_eq!(list(&db, Some(&session_b)).unwrap().len(), 0);

    // Invalid inputs are refused before any row is written.
    for (title, instructions, trigger) in [
        (Some(" "), Some("ok"), manual_trigger()),
        (Some("t"), Some(" "), manual_trigger()),
        (Some("t"), Some(&"x".repeat(4001)), manual_trigger()),
        (
            Some("t"),
            Some("ok"),
            json!({ "kind": "manual", "spec": "x" }),
        ),
        (
            Some("t"),
            Some("ok"),
            json!({ "kind": "interval", "spec": 59 }),
        ),
        (
            Some("t"),
            Some("ok"),
            json!({ "kind": "cron", "spec": "* * *" }),
        ),
        (
            Some("t"),
            Some("ok"),
            json!({ "kind": "cron", "spec": "61 * * * *" }),
        ),
        (Some("t"), Some("ok"), json!({ "kind": "sometimes" })),
    ] {
        let error = create(&db, &session_a, title, instructions, Some(&trigger), now).unwrap_err();
        assert_eq!(error.code(), "INVALID_ARGUMENT", "{title:?}/{trigger:?}");
    }

    let updated = update(
        &db,
        &interval.id,
        Some("Renamed"),
        Some("New instructions"),
        Some(&json!({ "kind": "interval", "spec": "60" })),
        now + 5_000,
    )
    .unwrap();
    assert_eq!(updated.title, "Renamed");
    assert_eq!(updated.trigger_spec.as_deref(), Some("60"));
    assert_eq!(
        updated.next_run_at.as_deref().map(crate::db::ts_to_ms),
        Some(now + 65_000)
    );
    let error = update(&db, &interval.id, None, None, None, now).unwrap_err();
    assert_eq!(error.code(), "INVALID_ARGUMENT");
    let missing = update(&db, "missing", Some("x"), None, None, now).unwrap_err();
    assert_eq!(missing.code(), "NOT_FOUND");

    // Pause clears next_run_at; resume recomputes from the trigger; stop is terminal.
    let paused = pause(&db, &interval.id, now + 10_000).unwrap();
    assert_eq!(paused.status, "paused");
    assert_eq!(paused.next_run_at, None);
    let resumed = resume(&db, &interval.id, now + 20_000).unwrap();
    assert_eq!(resumed.status, "idle");
    assert_eq!(
        resumed.next_run_at.as_deref().map(crate::db::ts_to_ms),
        Some(now + 80_000)
    );
    let stopped = stop(&db, &interval.id, now + 21_000).unwrap();
    assert_eq!(stopped.status, "finished");
    assert_eq!(stopped.next_run_at, None);
    assert_eq!(
        pause(&db, &interval.id, now).unwrap_err().code(),
        "CONFLICT"
    );
    assert_eq!(
        resume(&db, &interval.id, now).unwrap_err().code(),
        "CONFLICT"
    );
    assert_eq!(
        run_now(&db, &interval.id, now).unwrap_err().code(),
        "CONFLICT"
    );

    // Manual runNow makes the agent due now.
    let due = run_now(&db, &manual.id, now + 1_000).unwrap();
    assert_eq!(due.status, "idle");
    assert_eq!(
        due.next_run_at.as_deref().map(crate::db::ts_to_ms),
        Some(now + 1_000)
    );
    assert_eq!(due_ids(&db, now + 999, 10).unwrap(), Vec::<String>::new());
    assert_eq!(
        due_ids(&db, now + 1_000, 10).unwrap(),
        vec![manual.id.clone()]
    );

    // Per-session cap of eight is enforced (manual is the second row; the
    // finished interval still counts toward the stored rows).
    for index in 2..8 {
        create_manual_result(&db, &session_a, &format!("Agent {index}"), now).unwrap();
    }
    let error = create_manual_result(&db, &session_a, "Overflow", now);
    assert_eq!(error.unwrap_err().code(), "LIMIT_EXCEEDED");

    // Delete removes the agent and its internal session.
    let internal = interval.internal_session_id.clone();
    db.conn()
        .execute(
            "INSERT INTO sessions (id, title, mode, created_at, updated_at)
             VALUES (?1, 'Background', 'agent', 1, 1)",
            params![internal],
        )
        .unwrap();
    assert!(delete(&db, &interval.id, now).unwrap());
    assert!(get(&db, &interval.id).unwrap().is_none());
    let session_exists: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
            params![internal],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!session_exists);
}

fn create_manual_result(
    db: &Database,
    session_id: &str,
    title: &str,
    now: i64,
) -> Result<BackgroundAgent, BackgroundAgentError> {
    create(
        db,
        session_id,
        Some(title),
        Some("Instructions"),
        Some(&manual_trigger()),
        now,
    )
}

#[test]
fn interval_and_cron_next_run_boundaries() {
    assert_eq!(next_run_at("manual", None, 1000), None);
    assert_eq!(next_run_at("interval", Some("60"), 1000), Some(61_000));
    assert_eq!(next_run_at("interval", Some("59"), 1000), None);
    assert_eq!(
        next_run_at("interval", Some("60"), i64::MAX - 1000),
        None,
        "overflow stays None instead of panicking"
    );

    let base = Local
        .with_ymd_and_hms(2026, 9, 21, 10, 2, 30)
        .single()
        .unwrap()
        .timestamp_millis();
    let expected = Local
        .with_ymd_and_hms(2026, 9, 21, 10, 5, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    assert_eq!(
        next_run_at("cron", Some("*/5 * * * *"), base),
        Some(expected)
    );
    let exact = Local
        .with_ymd_and_hms(2026, 9, 21, 10, 5, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    let next = Local
        .with_ymd_and_hms(2026, 9, 21, 10, 10, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    assert_eq!(next_run_at("cron", Some("*/5 * * * *"), exact), Some(next));

    // Scheduled-timing JSON schedules reuse `scheduled::timing::Schedule`.
    let spec = json!({
        "cadence": "daily",
        "schedule": { "hour": 9, "minute": 30, "weekday": 0 }
    })
    .to_string();
    let morning = Local
        .with_ymd_and_hms(2026, 9, 21, 9, 0, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    let same_day = Local
        .with_ymd_and_hms(2026, 9, 21, 9, 30, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    let next_day = Local
        .with_ymd_and_hms(2026, 9, 22, 9, 30, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    assert_eq!(next_run_at("cron", Some(&spec), morning), Some(same_day));
    assert_eq!(next_run_at("cron", Some(&spec), same_day), Some(next_day));

    // Creating a cron agent accepts both the object and its JSON string form.
    let (_dir, db) = open_db();
    let session = create_session(&db, "Cron");
    let agent = create(
        &db,
        &session,
        Some("Daily"),
        Some("Check daily"),
        Some(&json!({ "kind": "cron", "spec": { "hour": 9, "minute": 30, "weekday": 0 } })),
        morning,
    )
    .unwrap();
    assert_eq!(
        agent.next_run_at.as_deref().map(crate::db::ts_to_ms),
        Some(same_day)
    );
    let expected_next = next_run_at("cron", agent.trigger_spec.as_deref(), same_day);
    assert_eq!(expected_next, Some(next_day));
}

#[test]
fn run_lifecycle_delivers_truncated_report_and_never_reenters() {
    let (_dir, db) = open_db();
    let project = tempfile::tempdir().unwrap();
    let project_path =
        crate::db::canonical_project_path(&project.path().to_string_lossy()).unwrap();
    let parent = sessions::create_session(
        &db,
        Some("Main".into()),
        Some("agent".into()),
        None,
        None,
        Some(project_path.clone()),
    )
    .unwrap()
    .id;
    let now = 1_700_000_000_000i64;
    let agent = create(
        &db,
        &parent,
        Some("Builder"),
        Some("Keep the build green."),
        Some(&json!({ "kind": "interval", "spec": 60 })),
        now,
    )
    .unwrap();
    let due_at = now + 60_000;

    assert!(due_ids(&db, due_at - 1, 10).unwrap().is_empty());
    assert_eq!(due_ids(&db, due_at, 10).unwrap(), vec![agent.id.clone()]);
    let begun = begin_run(&db, &agent.id, due_at).unwrap();
    assert_eq!(begun.session_id, agent.internal_session_id);
    assert_eq!(begun.agent.status, "running");
    assert_eq!(begun.agent.run_count, 1);
    assert_eq!(
        begun.agent.last_run_at.as_deref(),
        Some(ms_to_ts(due_at).as_str())
    );
    assert!(begun.prompt.contains("Keep the build green."));
    assert!(begun.prompt.contains("interval every 60 seconds"));
    assert!(begun.prompt.contains("None yet."));

    // The internal session inherits the parent project and uses the ask mode.
    let internal_summary = sessions::session_summary(&db, &begun.session_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        internal_summary.project_path.as_deref(),
        Some(project_path.as_str())
    );
    assert_eq!(internal_summary.mode, "agent");
    assert_eq!(internal_summary.permission_mode, "ask");
    // It is addressable by `session.get` and hidden from the RPC list.
    assert!(sessions::get_session(&db, &begun.session_id)
        .unwrap()
        .is_some());

    // Non-reentry while active.
    assert!(due_ids(&db, due_at + 60_000, 10).unwrap().is_empty());
    assert_eq!(
        begin_run(&db, &agent.id, due_at + 60_000)
            .unwrap_err()
            .code(),
        "CONFLICT"
    );

    // Fake turn engine: append a long final assistant message and finalize.
    let turn = sessions::begin_turn(&db, &begun.session_id, None, None).unwrap();
    append_ui(
        &db,
        &begun.session_id,
        "user-1",
        "user",
        "work cycle",
        Some(&turn),
    );
    let long = "A".repeat(2400);
    append_ui(
        &db,
        &begun.session_id,
        "assistant-1",
        "assistant",
        &long,
        Some(&turn),
    );
    let finished_at = due_at + 10_000;
    let finished =
        finish_from_turn_end(&db, &begun.session_id, "completed", None, finished_at).unwrap();
    let finished_agent = finished.agent.unwrap();
    assert!(finished.queued);
    assert_eq!(finished_agent.status, "idle");
    assert_eq!(finished_agent.run_count, 1);
    assert_eq!(
        finished_agent
            .next_run_at
            .as_deref()
            .map(crate::db::ts_to_ms),
        Some(finished_at + 60_000)
    );
    assert_eq!(finished_agent.last_error, None);
    assert_eq!(
        finished_agent
            .last_report
            .as_deref()
            .unwrap()
            .chars()
            .count(),
        2000
    );
    assert_eq!(finished.report.as_deref().unwrap().chars().count(), 2000);
    assert!(finished
        .report
        .as_deref()
        .unwrap()
        .chars()
        .all(|c| c == 'A'));

    let queued = queue_rows(&db, &parent);
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].kind, "background_report");
    assert_eq!(
        queued[0].source,
        Some(json!({ "agentId": agent.id, "title": "Builder" }))
    );
    assert_eq!(queued[0].content, finished.report.unwrap());
    assert_eq!(queued[0].permission_mode, "ask");
    assert_eq!(queued[0].principal, "background-agent");

    // Duplicate terminal settlement is a no-op (no duplicate report row).
    let duplicate = finish_run(
        &db,
        &agent.id,
        "completed",
        None,
        Some("again"),
        finished_at,
    )
    .unwrap();
    assert!(!duplicate.queued);
    assert!(queue_rows(&db, &parent).len() == 1);

    // Next run prompt carries prior conclusions.
    let second = begin_run(&db, &agent.id, finished_at + 60_000).unwrap();
    assert!(second.prompt.contains(&"A".repeat(500)));
    assert!(second.prompt.contains("Builder"));
}

#[test]
fn failure_records_last_error_and_reports_then_retries() {
    let (_dir, db) = open_db();
    let parent = create_session(&db, "Parent");
    let now = 1_700_000_000_000i64;
    let agent = create(
        &db,
        &parent,
        Some("Fragile"),
        Some("Run checks."),
        Some(&json!({ "kind": "interval", "spec": "60" })),
        now,
    )
    .unwrap();
    let begun = begin_run(&db, &agent.id, now + 60_000).unwrap();
    let failed_at = now + 70_000;
    let failed = finish_run(
        &db,
        &agent.id,
        "error",
        Some("PROVIDER_ERROR"),
        Some("upstream returned 500"),
        failed_at,
    )
    .unwrap();
    assert!(failed.queued);
    let failed_agent = failed.agent.unwrap();
    assert_eq!(failed_agent.status, "idle");
    assert_eq!(failed_agent.last_error.as_deref(), Some("PROVIDER_ERROR"));
    assert_eq!(failed_agent.last_report, failed.report);
    assert!(failed_agent.last_report.unwrap().contains("PROVIDER_ERROR"));
    assert!(failed
        .report
        .as_deref()
        .unwrap()
        .contains("upstream returned 500"));
    assert_eq!(
        failed_agent.next_run_at.as_deref().map(crate::db::ts_to_ms),
        Some(failed_at + 60_000)
    );
    let queued = queue_rows(&db, &parent);
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].kind, "background_report");
    assert!(queued[0].content.contains("PROVIDER_ERROR"));

    // FailRun records a dispatch failure before any turn existed.
    let next = begin_run(&db, &agent.id, failed_at + 60_000).unwrap();
    assert_eq!(next.session_id, begun.session_id);
    let started_at = failed_at + 60_000;
    let finish = finish_run(
        &db,
        &agent.id,
        "error",
        Some("PROVIDER_ERROR"),
        Some("still failing"),
        started_at + 5_000,
    )
    .unwrap();
    assert!(finish.queued);
    assert_eq!(queue_rows(&db, &parent).len(), 2);
}

#[test]
fn pause_resume_during_active_run_and_stop_are_respected() {
    let (_dir, db) = open_db();
    let parent = create_session(&db, "Paused parent");
    let now = 1_700_000_000_000i64;
    let agent = create(
        &db,
        &parent,
        Some("Pauseable"),
        Some("Work."),
        Some(&json!({ "kind": "interval", "spec": 120 })),
        now,
    )
    .unwrap();
    let _ = begin_run(&db, &agent.id, now + 120_000).unwrap();
    let paused = pause(&db, &agent.id, now + 121_000).unwrap();
    assert_eq!(paused.status, "paused");
    assert!(due_ids(&db, now + 10_000_000, 10).unwrap().is_empty());
    // The active turn still finishes, keeps paused state, and delivers its report.
    let finished = finish_from_turn_end(
        &db,
        &agent.internal_session_id,
        "completed",
        None,
        now + 122_000,
    )
    .unwrap();
    let agent_after = finished.agent.unwrap();
    assert_eq!(agent_after.status, "paused");
    assert_eq!(agent_after.next_run_at, None);
    assert_eq!(queue_rows(&db, &parent).len(), 1);

    let resumed = resume(&db, &agent.id, now + 123_000).unwrap();
    assert_eq!(resumed.status, "idle");
    assert_eq!(
        resumed.next_run_at.as_deref().map(crate::db::ts_to_ms),
        Some(now + 123_000 + 120_000)
    );

    // Resume while a run is active keeps the agent marked running until finish.
    let _ = begin_run(&db, &agent.id, now + 243_000).unwrap();
    let active_pause = pause(&db, &agent.id, now + 244_000).unwrap();
    assert_eq!(active_pause.status, "paused");
    let active_resume = resume(&db, &agent.id, now + 245_000).unwrap();
    assert_eq!(active_resume.status, "running");
    let finished = finish_run(
        &db,
        &agent.id,
        "completed",
        None,
        Some("done"),
        now + 246_000,
    )
    .unwrap();
    assert_eq!(finished.agent.unwrap().status, "idle");

    // Stop while active finalizes without scheduling another run.
    let _ = begin_run(&db, &agent.id, now + 366_000).unwrap();
    let stopped = stop(&db, &agent.id, now + 367_000).unwrap();
    assert_eq!(stopped.status, "finished");
    let finished = finish_run(
        &db,
        &agent.id,
        "completed",
        None,
        Some("last"),
        now + 368_000,
    )
    .unwrap();
    let final_agent = finished.agent.unwrap();
    assert_eq!(final_agent.status, "finished");
    assert_eq!(final_agent.next_run_at, None);
    assert_eq!(due_ids(&db, i64::MAX / 2, 10).unwrap().len(), 0);
}

#[test]
fn restart_recovers_running_agents_and_keeps_due_idle_ones() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let now = 1_700_000_000_000i64;
    let parent;
    let due_agent;
    let running_agent;
    {
        let db = Database::open(&path).unwrap();
        parent = create_session(&db, "Restart");
        due_agent = create(
            &db,
            &parent,
            Some("Due"),
            Some("Due work"),
            Some(&json!({ "kind": "interval", "spec": 60 })),
            now - 180_000,
        )
        .unwrap();
        running_agent = create(
            &db,
            &parent,
            Some("Running"),
            Some("Active work"),
            Some(&json!({ "kind": "interval", "spec": 60 })),
            now - 180_000,
        )
        .unwrap();
        let _ = begin_run(&db, &running_agent.id, now - 120_000).unwrap();
    }
    let app = crate::state::AppState::open(dir.path()).unwrap();
    let db = &app.db;
    let due = due_ids(db, now, 10).unwrap();
    assert_eq!(due, vec![due_agent.id.clone()]);
    let recovered = get(db, &running_agent.id).unwrap().unwrap();
    assert_eq!(recovered.status, "idle");
    assert_eq!(
        recovered.last_error.as_deref(),
        Some("BACKGROUND_AGENT_INTERRUPTED")
    );
    assert!(
        recovered
            .next_run_at
            .as_deref()
            .map(crate::db::ts_to_ms)
            .unwrap_or(0)
            > now
    );
    // The recovered agent can be admitted again on its recomputed cycle.
    let next_ms = ts_to_ms(recovered.next_run_at.as_deref().unwrap());
    let _ = begin_run(db, &running_agent.id, next_ms).unwrap();
}

#[test]
fn tool_actions_are_scoped_to_the_calling_session() {
    let (_dir, db) = open_db();
    let session_a = create_session(&db, "Tool A");
    let session_b = create_session(&db, "Tool B");
    let now = 1_700_000_000_000i64;
    let created = execute_tool_at(
        &db,
        &session_a,
        &json!({
            "action": "create",
            "title": "Watcher",
            "instructions": "Watch things",
            "trigger": { "kind": "interval", "spec": 60 }
        }),
        now,
    )
    .unwrap();
    let id = created["agent"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["agent"]["sessionId"], session_a);
    assert_eq!(created["agent"]["nextRunAt"], json!(ms_to_ts(now + 60_000)));

    let listed = execute_tool_at(&db, &session_a, &json!({ "action": "list" }), now).unwrap();
    assert_eq!(listed["agents"].as_array().unwrap().len(), 1);
    let other = execute_tool_at(&db, &session_b, &json!({ "action": "list" }), now).unwrap();
    assert_eq!(other["agents"].as_array().unwrap().len(), 0);

    // Foreign session cannot mutate the agent.
    let denied =
        execute_tool_at(&db, &session_b, &json!({ "action": "stop", "id": id }), now).unwrap_err();
    assert_eq!(denied.code(), "NOT_FOUND");

    let updated = execute_tool_at(
        &db,
        &session_a,
        &json!({
            "action": "update",
            "id": id,
            "title": "Watcher 2",
            "instructions": "Watch two things"
        }),
        now,
    )
    .unwrap();
    assert_eq!(updated["agent"]["title"], "Watcher 2");
    let paused = execute_tool_at(
        &db,
        &session_a,
        &json!({ "action": "pause", "id": id }),
        now,
    )
    .unwrap();
    assert_eq!(paused["agent"]["status"], "paused");
    let resumed = execute_tool_at(
        &db,
        &session_a,
        &json!({ "action": "resume", "id": id }),
        now + 1_000,
    )
    .unwrap();
    assert_eq!(resumed["agent"]["status"], "idle");
    let run_now = execute_tool_at(
        &db,
        &session_a,
        &json!({ "action": "run_now", "id": id }),
        now + 2_000,
    )
    .unwrap();
    assert_eq!(run_now["agent"]["status"], "idle");
    assert_eq!(run_now["agent"]["nextRunAt"], json!(ms_to_ts(now + 2_000)));
    let stopped = execute_tool_at(
        &db,
        &session_a,
        &json!({ "action": "stop", "id": id }),
        now + 3_000,
    )
    .unwrap();
    assert_eq!(stopped["agent"]["status"], "finished");

    // Unknown arguments and oversized instructions are rejected.
    let invalid = execute_tool_at(
        &db,
        &session_a,
        &json!({ "action": "create", "title": "x", "instructions": "y", "extra": 1 }),
        now,
    )
    .unwrap_err();
    assert_eq!(invalid.code(), "INVALID_ARGUMENT");
    let long = execute_tool_at(
        &db,
        &session_a,
        &json!({ "action": "create", "title": "x", "instructions": "y".repeat(4001) }),
        now,
    )
    .unwrap_err();
    assert_eq!(long.code(), "INVALID_ARGUMENT");
    let schema = tool_definition();
    assert_eq!(schema["risk"], "medium");
    assert!(schema["description"]
        .as_str()
        .unwrap()
        .contains("reports back into this conversation"));
}

#[test]
fn cron_parser_handles_lists_ranges_steps_and_weekdays() {
    let base = Local
        .with_ymd_and_hms(2026, 9, 21, 8, 30, 0) // Monday after the 8:15 slot
        .single()
        .unwrap()
        .timestamp_millis();
    let expected = Local
        .with_ymd_and_hms(2026, 9, 23, 8, 15, 0) // Wednesday
        .single()
        .unwrap()
        .timestamp_millis();
    assert_eq!(
        next_run_at("cron", Some("15 8 * * 1,3-5"), base),
        Some(expected)
    );
    let expected_sunday = Local
        .with_ymd_and_hms(2026, 9, 27, 8, 0, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    assert_eq!(
        next_run_at("cron", Some("0 8 * * 0"), base),
        Some(expected_sunday)
    );
    assert_eq!(
        next_run_at("cron", Some("0 8 * * 7"), base),
        Some(expected_sunday)
    );
    // An impossible date is rejected at create time.
    let (_dir, db) = open_db();
    let session = create_session(&db, "Impossible");
    let error = create(
        &db,
        &session,
        Some("Bad"),
        Some("Bad"),
        Some(&json!({ "kind": "cron", "spec": "0 0 31 2 *" })),
        base,
    )
    .unwrap_err();
    assert_eq!(error.code(), "INVALID_ARGUMENT");
}
