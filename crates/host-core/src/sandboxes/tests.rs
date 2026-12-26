use super::*;
use crate::tools;
use serde_json::json;

fn open_state() -> (tempfile::TempDir, Arc<Mutex<AppState>>) {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    (dir, Arc::new(Mutex::new(app)))
}

#[tokio::test]
async fn schema_v31_migrates_to_sandbox_tables_without_losing_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let session_id = {
        let db = crate::db::Database::open(&path).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        db.conn()
            .execute_batch(
                "DROP INDEX idx_sessions_sandbox;
                 ALTER TABLE sessions DROP COLUMN sandbox_id;
                 DROP TABLE sandboxes;
                 PRAGMA user_version = 31;",
            )
            .unwrap();
        session.id
    };
    assert!(!crate::db::migration_backup_path(&path, 31).exists());
    let db = crate::db::Database::open(&path).unwrap();
    assert_eq!(crate::db::SCHEMA_VERSION, 34);
    assert!(crate::db::migration_backup_path(&path, 31).exists());
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        34
    );
    let has_table: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='sandboxes')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(has_table);
    let has_column: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'sandbox_id'
             )",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(has_column);
    assert!(sessions::session_summary(&db, &session_id)
        .unwrap()
        .is_some());
    crate::db::migrate_v31_to_v32(db.conn(), &path).unwrap();
}

#[tokio::test]
async fn creates_lists_renames_and_binds_a_session() {
    let (_dir, state) = open_state();
    let created = create(&state, Some("Research")).await.unwrap();
    assert_eq!(created.name, "Research");
    assert!(created.archived_at.is_none());
    let root = sandboxes_dir(&state.lock().await.data_dir).join(&created.id);
    assert!(root.is_dir());
    assert_eq!(
        std::fs::canonicalize(&created.root_path).unwrap(),
        std::fs::canonicalize(&root).unwrap()
    );
    let initial = {
        let st = state.lock().await;
        initial_snapshot(&st.db, &created.id).unwrap()
    };
    assert!(!initial.tree.is_empty());
    assert!(!initial.commit.is_empty());

    {
        let st = state.lock().await;
        let listed = list(&st.db).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        let renamed = rename(&st.db, &created.id, "Field work").unwrap();
        assert_eq!(renamed.name, "Field work");
    }

    let session = {
        let st = state.lock().await;
        open_session(&st.db, &created.id, OpenSessionOptions::default()).unwrap()
    };
    assert_eq!(session.sandbox_id.as_deref(), Some(created.id.as_str()));
    let bound = {
        let st = state.lock().await;
        tool_root(&st.db, &st.data_dir, &session.id)
            .unwrap()
            .unwrap()
    };
    assert_eq!(bound, root);
    let active = {
        let st = state.lock().await;
        active_sandbox_for_session(&st.db, &session.id)
            .unwrap()
            .unwrap()
    };
    assert_eq!(active.id, created.id);

    // Rejects invalid names and unknown ids without creating files.
    assert_eq!(
        create(&state, Some("   ")).await.unwrap_err().code,
        "INVALID_ARGUMENT"
    );
    let st = state.lock().await;
    assert_eq!(
        rename(&st.db, "missing", "x").unwrap_err().code,
        "NOT_FOUND"
    );
}

#[tokio::test]
async fn reset_requires_confirmation_and_returns_root_to_initial_snapshot() {
    let (_dir, state) = open_state();
    let created = create(&state, Some("Reset me")).await.unwrap();
    let root = sandboxes_dir(&state.lock().await.data_dir).join(&created.id);
    fs::write(root.join("notes.txt"), "changed").unwrap();
    fs::create_dir_all(root.join("nested")).unwrap();
    fs::write(root.join("nested").join(".env"), "SECRET=1").unwrap();

    let error = reset(&state, &created.id, false).await.err().unwrap();
    assert_eq!(error.code, "SANDBOX_CONFIRMATION_REQUIRED");
    assert!(root.join("notes.txt").exists());

    let outcome = reset(&state, &created.id, true).await.unwrap();
    assert_eq!(outcome.sandbox.id, created.id);
    assert!(outcome.delta.deleted_count >= 1);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    assert!(root.is_dir());

    // A second reset is idempotent and the snapshot metadata stays usable.
    let again = reset(&state, &created.id, true).await.unwrap();
    assert_eq!(again.delta.deleted_count, 0);
}

#[tokio::test]
async fn archived_sandboxes_cannot_open_sessions_and_bindings_are_kept() {
    let (_dir, state) = open_state();
    let created = create(&state, Some("Archive")).await.unwrap();
    let session = {
        let st = state.lock().await;
        open_session(&st.db, &created.id, OpenSessionOptions::default()).unwrap()
    };
    let archived = {
        let st = state.lock().await;
        archive(&st.db, &created.id).unwrap()
    };
    assert!(archived.archived_at.is_some());

    let st = state.lock().await;
    assert_eq!(
        open_session(&st.db, &created.id, OpenSessionOptions::default())
            .unwrap_err()
            .code,
        "SANDBOX_ARCHIVED"
    );
    assert!(active_sandbox_for_session(&st.db, &session.id)
        .unwrap()
        .is_none());
    assert!(tool_root(&st.db, &st.data_dir, &session.id)
        .unwrap()
        .is_some());
    assert_eq!(list(&st.db).unwrap()[0].id, created.id);
    assert!(archive(&st.db, &created.id).unwrap().archived_at.is_some());
}

#[tokio::test]
async fn bound_workspace_root_contains_file_tools_and_rejects_escapes() {
    let (dir, state) = open_state();
    let created = create(&state, Some("Files")).await.unwrap();
    let session = {
        let st = state.lock().await;
        open_session(
            &st.db,
            &created.id,
            OpenSessionOptions {
                title: Some("In sandbox".into()),
                ..Default::default()
            },
        )
        .unwrap()
    };
    let root = {
        let st = state.lock().await;
        tool_root(&st.db, &st.data_dir, &session.id)
            .unwrap()
            .unwrap()
    };

    let write = tools::execute_tool(
        Some(&root),
        None,
        "Write",
        &json!({ "path": "hello.txt", "content": "sandbox only\n" }),
        5_000,
    )
    .await;
    assert!(write.ok, "{:?}", write.content);
    assert!(root.join("hello.txt").is_file());
    assert_eq!(
        fs::read_to_string(root.join("hello.txt")).unwrap(),
        "sandbox only\n"
    );

    let escape = tools::execute_tool(
        Some(&root),
        None,
        "Write",
        &json!({ "path": "../outside.txt", "content": "nope" }),
        5_000,
    )
    .await;
    assert!(!escape.ok);
    assert_eq!(escape.error_code.as_deref(), Some("PATH_OUTSIDE_WORKSPACE"));
    let outside = dir.path().join("outside.txt");
    let absolute = tools::execute_tool(
        Some(&root),
        None,
        "Write",
        &json!({ "path": outside.to_string_lossy(), "content": "nope" }),
        5_000,
    )
    .await;
    assert!(!absolute.ok);
    assert_eq!(
        absolute.error_code.as_deref(),
        Some("PATH_OUTSIDE_WORKSPACE")
    );
    assert!(!outside.exists());
}
