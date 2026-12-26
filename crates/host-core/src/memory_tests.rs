use super::*;
use crate::db::{migration_backup_path, SCHEMA_VERSION};
use crate::permissions::PermissionManager;
use crate::sessions;
use rusqlite::params;

fn open_db() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (dir, db)
}

fn create_session(db: &Database, project_path: Option<&str>) -> String {
    sessions::create_session(
        db,
        Some("Memory test".into()),
        Some("agent".into()),
        None,
        None,
        project_path.map(str::to_string),
    )
    .unwrap()
    .id
}

fn project_path(dir: &tempfile::TempDir) -> String {
    crate::db::canonical_project_path(&dir.path().to_string_lossy()).unwrap()
}

fn save_entry(
    db: &Database,
    text: &str,
    kind: Option<&str>,
    scope: &str,
    project_key: Option<&str>,
    session_id: Option<&str>,
    pinned: bool,
) -> MemoryEntry {
    save(
        db,
        SaveMemoryInput {
            text,
            kind,
            scope,
            project_key,
            session_id,
            pinned,
            source: Some("agent"),
        },
        session_id,
    )
    .unwrap()
    .entry
}

fn set_updated_at(db: &Database, id: &str, updated_at: i64) {
    db.conn()
        .execute(
            "UPDATE memory_entries SET updated_at = ?1 WHERE id = ?2",
            params![updated_at, id],
        )
        .unwrap();
}

fn memory_audit_rows(db: &Database) -> Vec<(String, String)> {
    let mut statement = db
        .conn()
        .prepare("SELECT kind, payload_json FROM audit_log WHERE kind LIKE 'memory_%' ORDER BY id")
        .unwrap();
    statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

#[test]
fn v29_to_v30_migration_is_additive_and_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.kv_set("test", "keep", &json!({ "value": 7 })).unwrap();
        db.conn()
            .execute_batch(
                "DROP TABLE memory_entries;
                 PRAGMA user_version = 29;",
            )
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(SCHEMA_VERSION, 35);
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        34
    );
    assert!(migration_backup_path(&path, 29).exists());
    assert_eq!(
        db.kv_get("test", "keep").unwrap(),
        Some(json!({ "value": 7 }))
    );
    let table_exists: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(table_exists);

    // Re-running the migration step and reopening the database are no-ops.
    crate::db::migrate_v29_to_v30(db.conn(), &path).unwrap();
    drop(db);
    let reopened = Database::open(&path).unwrap();
    assert_eq!(
        reopened
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        34
    );
    assert_eq!(
        reopened.kv_get("test", "keep").unwrap(),
        Some(json!({ "value": 7 }))
    );
}

#[test]
fn store_crud_dedupes_and_isolates_scopes() {
    let (_dir, db) = open_db();
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    let key_a = project_path(&project_a);
    let key_b = project_path(&project_b);
    let session_a = create_session(&db, Some(&key_a));
    let session_b = create_session(&db, Some(&key_b));

    let global = save_entry(
        &db,
        "  Global guideline  ",
        None,
        "global",
        None,
        None,
        false,
    );
    assert_eq!(global.kind, "fact");
    assert_eq!(global.text, "Global guideline");
    let project = save_entry(
        &db,
        "Project A prefers Rust",
        Some("preference"),
        "project",
        Some(&key_a),
        None,
        true,
    );
    let session = save_entry(
        &db,
        "Session A convention",
        Some("convention"),
        "session",
        None,
        Some(&session_a),
        false,
    );
    let other_project = save_entry(
        &db,
        "Project B fact",
        None,
        "project",
        Some(&key_b),
        None,
        false,
    );

    let visible_a = list_visible(&db, Some(&key_a), &session_a).unwrap();
    assert_eq!(
        visible_a
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        vec![global.id.as_str(), project.id.as_str(), session.id.as_str()]
    );
    let visible_b = list_visible(&db, Some(&key_b), &session_b).unwrap();
    assert_eq!(
        visible_b
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        vec![global.id.as_str(), other_project.id.as_str()]
    );
    assert!(!visible_b.iter().any(|entry| entry.id == session.id));
    assert_eq!(
        list_entries(
            &db,
            MemoryFilter {
                scope: Some("project"),
                project_key: Some(&key_a),
                ..MemoryFilter::default()
            }
        )
        .unwrap()
        .len(),
        1
    );
    assert_eq!(
        list_entries(
            &db,
            MemoryFilter {
                scope: Some("project"),
                project_key: Some(&key_b),
                ..MemoryFilter::default()
            }
        )
        .unwrap()[0]
            .id,
        other_project.id
    );

    // Identical normalized text in the same scope reuses the existing entry.
    let duplicate = save(
        &db,
        SaveMemoryInput {
            text: "  GLOBAL   guideline ",
            kind: Some("convention"),
            scope: "global",
            project_key: None,
            session_id: None,
            pinned: false,
            source: Some("user"),
        },
        None,
    )
    .unwrap();
    assert!(duplicate.deduplicated);
    assert_eq!(duplicate.entry.id, global.id);
    assert_eq!(
        list_entries(
            &db,
            MemoryFilter {
                scope: Some("global"),
                ..MemoryFilter::default()
            }
        )
        .unwrap()
        .len(),
        1
    );
    // The same text in another scope is independent.
    let same_text_other_scope = save_entry(
        &db,
        "Global guideline",
        None,
        "project",
        Some(&key_a),
        None,
        false,
    );
    assert_ne!(same_text_other_scope.id, global.id);

    let updated = update(
        &db,
        &project.id,
        Some("Project A prefers Go"),
        Some(false),
        None,
    )
    .unwrap();
    assert_eq!(updated.text, "Project A prefers Go");
    assert!(!updated.pinned);
    assert!(updated.last_used_at.is_some());
    assert!(get(&db, &project.id).unwrap().unwrap().updated_at >= project.updated_at);

    let forgotten = forget(&db, &session.id, Some(&session_a)).unwrap();
    assert_eq!(forgotten.id, session.id);
    assert!(get(&db, &session.id).unwrap().is_none());
}

#[test]
fn text_length_and_scope_entry_limits_are_enforced() {
    let (_dir, db) = open_db();
    let project = tempfile::tempdir().unwrap();
    let key = project_path(&project);

    let max_text = "x".repeat(MAX_MEMORY_TEXT_CHARS);
    let accepted = save_entry(&db, &max_text, None, "global", None, None, false);
    assert_eq!(accepted.text.chars().count(), MAX_MEMORY_TEXT_CHARS);

    for invalid in ["", "   \n\t ", &"x".repeat(MAX_MEMORY_TEXT_CHARS + 1)] {
        let error = save(
            &db,
            SaveMemoryInput {
                text: invalid,
                kind: None,
                scope: "global",
                project_key: None,
                session_id: None,
                pinned: false,
                source: None,
            },
            None,
        )
        .unwrap_err();
        assert!(matches!(error, MemoryError::Invalid(_)), "{error}");
    }

    let now = now_ms();
    let tx = db.conn().unchecked_transaction().unwrap();
    for index in 1..=MAX_MEMORY_ENTRIES_PER_SCOPE {
        tx.execute(
            "INSERT INTO memory_entries
             (id, scope, project_key, session_id, kind, text, created_at, updated_at, source, pinned)
             VALUES (?1, 'project', ?2, NULL, 'fact', ?3, ?4, ?4, 'agent', 0)",
            params![format!("seed-{index}"), key, format!("seed text {index}"), now],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    let error = save(
        &db,
        SaveMemoryInput {
            text: "one too many",
            kind: None,
            scope: "project",
            project_key: Some(&key),
            session_id: None,
            pinned: false,
            source: Some("agent"),
        },
        None,
    )
    .unwrap_err();
    assert!(matches!(error, MemoryError::Limit(_)), "{error}");
    assert!(error.message().contains("delete old"));
}

#[test]
fn audit_records_metadata_without_the_memory_body() {
    let (_dir, db) = open_db();
    let secret_body = "never audit this memory body 0123456789";
    let entry = save_entry(
        &db,
        secret_body,
        Some("preference"),
        "global",
        None,
        None,
        false,
    );
    update(
        &db,
        &entry.id,
        Some(&format!("{secret_body} edited")),
        None,
        None,
    )
    .unwrap();
    forget(&db, &entry.id, None).unwrap();
    let rows = memory_audit_rows(&db);
    assert_eq!(
        rows.iter()
            .map(|(kind, _)| kind.as_str())
            .collect::<Vec<_>>(),
        vec!["memory_save", "memory_replace", "memory_forget"]
    );
    for (_, payload) in &rows {
        assert!(!payload.contains(secret_body));
        assert!(!payload.contains("never audit"));
        let value: Value = serde_json::from_str(payload).unwrap();
        assert_eq!(value["id"], entry.id);
        assert_eq!(value["scope"], "global");
        assert_eq!(value["kind"], "preference");
        assert!(value["length"].as_u64().unwrap() > 0);
        assert!(value.get("text").is_none());
    }
    assert_eq!(
        serde_json::from_str::<Value>(&rows[0].1).unwrap()["length"],
        secret_body.chars().count()
    );
}

#[test]
fn prompt_orders_scopes_pinned_then_newest_and_applies_budget() {
    let (_dir, db) = open_db();
    let project = tempfile::tempdir().unwrap();
    let key = project_path(&project);
    let session = create_session(&db, Some(&key));
    let other_session = create_session(&db, Some(&key));

    let global_pinned = save_entry(&db, "global pinned", None, "global", None, None, true);
    let global_old = save_entry(&db, "global old", None, "global", None, None, false);
    let global_new = save_entry(&db, "global new", None, "global", None, None, false);
    let project_pinned = save_entry(
        &db,
        "project pinned",
        None,
        "project",
        Some(&key),
        None,
        true,
    );
    let project_plain = save_entry(
        &db,
        "project plain",
        None,
        "project",
        Some(&key),
        None,
        false,
    );
    let session_plain = save_entry(
        &db,
        "session plain",
        None,
        "session",
        None,
        Some(&session),
        false,
    );
    let other_session_entry = save_entry(
        &db,
        "other session",
        None,
        "session",
        None,
        Some(&other_session),
        false,
    );
    set_updated_at(&db, &global_pinned.id, 10);
    set_updated_at(&db, &global_old.id, 20);
    set_updated_at(&db, &global_new.id, 30);
    set_updated_at(&db, &project_pinned.id, 11);
    set_updated_at(&db, &project_plain.id, 40);
    set_updated_at(&db, &session_plain.id, 50);
    set_updated_at(&db, &other_session_entry.id, 60);

    let prompt = prompt_section(&db, &session).unwrap().unwrap();
    assert!(prompt.starts_with("# 记忆\n\n"));
    let lines: Vec<&str> = prompt
        .lines()
        .filter(|line| line.starts_with("- ["))
        .collect();
    assert_eq!(
        lines,
        vec![
            format!("- [fact] global pinned (id:{})", global_pinned.id),
            format!("- [fact] global new (id:{})", global_new.id),
            format!("- [fact] global old (id:{})", global_old.id),
            format!("- [fact] project pinned (id:{})", project_pinned.id),
            format!("- [fact] project plain (id:{})", project_plain.id),
            format!("- [fact] session plain (id:{})", session_plain.id),
        ]
    );
    assert!(!prompt.contains(&other_session_entry.id));
    let other_prompt = prompt_section(&db, &other_session).unwrap().unwrap();
    assert!(other_prompt.contains(&other_session_entry.id));
    assert!(!other_prompt.contains(&session_plain.id));

    // Disabled memory suppresses the prompt section entirely.
    db.set_setting("app", &json!({ "memory": { "enabled": false } }))
        .unwrap();
    assert!(!is_enabled(&db));
    assert!(prompt_section(&db, &session).unwrap().is_none());
    db.set_setting("app", &json!({ "memory": { "enabled": true } }))
        .unwrap();
    assert!(prompt_section(&db, &session).unwrap().is_some());
}

#[test]
fn prompt_budget_truncates_in_order_and_reports_dropped_count() {
    let (_dir, db) = open_db();
    let session = create_session(&db, None);
    let mut ids = Vec::new();
    for index in 0..5 {
        let text = format!("{index}-{}", "m".repeat(1800));
        let entry = save_entry(&db, &text, None, "global", None, None, false);
        set_updated_at(&db, &entry.id, 100 - index);
        ids.push(entry.id);
    }
    let prompt = prompt_section(&db, &session).unwrap().unwrap();
    assert!(prompt.chars().count() <= MAX_MEMORY_PROMPT_CHARS);
    assert!(prompt.contains(&ids[0]));
    assert!(prompt.contains("(已截断 "));
    assert!(prompt.ends_with(" 条)"));
    let marker = prompt.lines().last().unwrap();
    assert!(marker.starts_with("(已截断 "));
    let dropped: usize = marker
        .trim_start_matches("(已截断 ")
        .trim_end_matches(" 条)")
        .parse()
        .unwrap();
    assert!(dropped >= 1);
    assert_eq!(
        prompt
            .lines()
            .filter(|line| line.starts_with("- ["))
            .count(),
        5 - dropped
    );
}

#[test]
fn memory_tool_dispatches_actions_with_trusted_scope_and_denies_foreign_entries() {
    let (_dir, db) = open_db();
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    let key_a = project_path(&project_a);
    let key_b = project_path(&project_b);
    let session_a = create_session(&db, Some(&key_a));
    let session_b = create_session(&db, Some(&key_b));

    let saved = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "save", "text": "  Prefer tabs  ", "kind": "preference", "pinned": true }),
    )
    .unwrap();
    assert_eq!(saved["scope"], "project");
    assert_eq!(saved["projectKey"], key_a);
    assert_eq!(saved["text"], "Prefer tabs");
    assert_eq!(saved["pinned"], true);
    assert_eq!(saved["deduplicated"], false);
    let id = saved["id"].as_str().unwrap().to_string();

    let duplicate = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "save", "text": "prefer   TABS" }),
    )
    .unwrap();
    assert_eq!(duplicate["id"], id);
    assert_eq!(duplicate["deduplicated"], true);

    let global = execute_tool(
        &db,
        &session_a,
        None,
        &json!({ "action": "save", "text": "No workspace fact" }),
    )
    .unwrap();
    assert_eq!(global["scope"], "global");

    let session_entry = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "save", "text": "Only this session", "scope": "session" }),
    )
    .unwrap();
    assert_eq!(session_entry["scope"], "session");

    let listed = execute_tool(&db, &session_a, Some(&key_a), &json!({ "action": "list" })).unwrap();
    let listed_ids: Vec<&str> = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert!(listed_ids.contains(&id.as_str()));
    assert!(listed_ids.contains(&session_entry["id"].as_str().unwrap()));

    // A foreign project or session cannot see or mutate another scope's entry.
    let other_project_entry = save_entry(
        &db,
        "Project B secret",
        None,
        "project",
        Some(&key_b),
        None,
        false,
    );
    let denied = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "forget", "id": other_project_entry.id }),
    )
    .unwrap_err();
    assert!(matches!(denied, MemoryError::Denied(_)), "{denied}");
    let denied = execute_tool(
        &db,
        &session_b,
        Some(&key_b),
        &json!({ "action": "replace", "id": session_entry["id"], "text": "hijack" }),
    )
    .unwrap_err();
    assert!(matches!(denied, MemoryError::Denied(_)), "{denied}");

    let prohibited = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "save", "text": "extra", "sessionId": "other" }),
    )
    .unwrap_err();
    assert!(matches!(prohibited, MemoryError::Invalid(_)));
    let missing_project = execute_tool(
        &db,
        &session_a,
        None,
        &json!({ "action": "save", "text": "x", "scope": "project" }),
    )
    .unwrap_err();
    assert!(matches!(missing_project, MemoryError::Invalid(_)));

    let replaced = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "replace", "id": id, "text": "Prefer spaces" }),
    )
    .unwrap();
    assert_eq!(replaced["text"], "Prefer spaces");
    let forgotten = execute_tool(
        &db,
        &session_a,
        Some(&key_a),
        &json!({ "action": "forget", "id": id }),
    )
    .unwrap();
    assert_eq!(forgotten["forgotten"], true);
    assert!(get(&db, &id).unwrap().is_none());

    db.set_setting("app", &json!({ "memory": { "enabled": false } }))
        .unwrap();
    let disabled =
        execute_tool(&db, &session_a, Some(&key_a), &json!({ "action": "list" })).unwrap_err();
    assert_eq!(disabled.code(), "CAPABILITY_UNAVAILABLE");
}

#[test]
fn memory_tool_definition_advertises_medium_risk_and_secret_warning() {
    let definition = tool_definition();
    assert_eq!(definition["name"], "Memory");
    assert_eq!(definition["risk"], "medium");
    assert_eq!(
        definition["parameters"]["properties"]["action"]["enum"],
        json!(["save", "replace", "forget", "list"])
    );
    assert_eq!(
        definition["parameters"]["properties"]["scope"]["enum"],
        json!(["global", "project", "session"])
    );
    let description = definition["description"].as_str().unwrap().to_lowercase();
    assert!(description.contains("secret"));
    assert!(description.contains("token"));
    assert!(description.contains("password"));
    assert!(description.contains("2000"));
    assert!(description.contains("200"));
    let defs = crate::tools::builtin_tool_defs();
    let listed = defs
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "Memory")
        .expect("Memory is advertised by builtin_tool_defs");
    assert_eq!(listed["risk"], "medium");
    assert!(!PermissionManager::plan_mode_allows("Memory"));
}
