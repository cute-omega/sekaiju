use super::*;
use serde_json::json;

fn test_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-export-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn message(id: &str, role: &str, content: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id,
        "role": role,
        "content": content,
        "createdAt": "2026-12-27T00:00:00.000Z"
    }))
    .unwrap()
}

fn fixture(db: &Database) -> (String, String) {
    let session = sessions::create_session(
        db,
        Some("Export sample".to_string()),
        None,
        None,
        None,
        None,
    )
    .unwrap();
    let turn = sessions::begin_turn(db, &session.id, Some("openai"), Some("gpt-test")).unwrap();
    let system = serde_json::from_value::<UiMessage>(json!({
        "id": "sys1",
        "role": "system",
        "content": "",
        "createdAt": "2026-12-26T23:59:59.000Z",
        "modelSystem": {
            "version": 1,
            "beforeMessageId": "u1",
            "messageJson": json!({
                "role": "system",
                "content": "hidden system prompt",
                "timestamp": 1
            }).to_string()
        }
    }))
    .unwrap();
    sessions::append_message(db, &session.id, &system, Some(&turn)).unwrap();
    let user = message(
        "u1",
        "user",
        "Show me a Rust snippet.\n\n```rust\nfn main() {}\n```",
    );
    sessions::append_message(db, &session.id, &user, Some(&turn)).unwrap();
    let assistant = serde_json::from_value::<UiMessage>(json!({
        "id": "a1",
        "role": "assistant",
        "content": "Here is the TypeScript:\n\n```ts\nconst value = 1;\n```",
        "createdAt": "2026-12-27T00:00:01.000Z",
        "providerId": "openai",
        "modelId": "gpt-test"
    }))
    .unwrap();
    sessions::append_message(db, &session.id, &assistant, Some(&turn)).unwrap();
    let tool = serde_json::from_value::<UiMessage>(json!({
        "id": "t1",
        "role": "tool",
        "content": "OPENAI_API_KEY=secret-value",
        "createdAt": "2026-12-27T00:00:02.000Z",
        "toolName": "Bash",
        "toolStatus": "completed",
        "toolDurationMs": 1200,
        "toolArgs": {
            "command": "echo hi",
            "env": {"API_KEY": "sk-live-secret12345"},
            "apiKey": "sk-live-secret12345"
        },
        "toolResult": {"output": "Bearer super-secret-token"}
    }))
    .unwrap();
    sessions::append_message(db, &session.id, &tool, Some(&turn)).unwrap();
    sessions::record_usage(
        db,
        &session.id,
        &turn,
        &json!({
            "operationId": "op1",
            "inputTokens": 1000,
            "outputTokens": 500,
            "totalTokens": 1500
        }),
    )
    .unwrap();
    sessions::end_turn_settling(db, &turn, "completed", None, None, false, false).unwrap();
    (session.id, turn)
}

#[test]
fn markdown_export_contains_turn_model_tokens_code_and_tool_summary() {
    let db = test_db();
    let (session_id, _turn) = fixture(&db);
    let file = export_session(&db, &session_id, "markdown")
        .unwrap()
        .unwrap();
    assert_eq!(file.filename, "Export-sample.md");
    assert_eq!(file.mime_type, "text/markdown; charset=utf-8");
    let text = &file.text;
    assert!(text.starts_with("# Export sample\n"));
    assert!(text
        .lines()
        .any(|line| line.starts_with("- Created: ") && line.ends_with('Z')));
    assert!(text.contains("## Turn 1"));
    assert!(text.contains("- Model: openai/gpt-test"));
    assert!(text.contains("- Tokens: 1500 (input 1000 · cache — · output 500)"));
    assert!(text.contains("### User"));
    assert!(text.contains("### Assistant"));
    assert!(text.contains("```rust\nfn main() {}\n```"));
    assert!(text.contains("```ts\nconst value = 1;\n```"));
    assert!(text.contains("- Tool call `Bash` · completed · 1200 ms"));
    assert!(!text.contains("hidden system prompt"));
    assert!(!text.contains("sk-live-secret12345"));
    assert!(!text.contains("secret-value"));
    assert!(!text.contains("super-secret-token"));
}

#[test]
fn json_export_has_raw_projection_and_revision_pointers_without_secrets() {
    let db = test_db();
    let (session_id, _turn) = fixture(&db);
    sessions::save_message_revision(
        &db,
        &session_id,
        "u1",
        &[message("u1", "user", "edited prompt")],
        true,
    )
    .unwrap();
    let file = export_session(&db, &session_id, "json").unwrap().unwrap();
    assert_eq!(file.filename, "Export-sample.json");
    assert_eq!(file.mime_type, "application/json; charset=utf-8");
    let document: Value = serde_json::from_str(&file.text).unwrap();
    assert_eq!(document["schema"], 1);
    assert_eq!(document["format"], "sekaiju.session.export");
    assert_eq!(document["session"]["title"], "Export sample");
    assert_eq!(document["session"]["providerId"], "openai");
    let messages = document["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[1]["role"], "assistant");
    assert!(messages
        .iter()
        .all(|message| message.get("modelSystem").is_none()));
    assert!(messages
        .iter()
        .all(|message| message.get("model_system").is_none()));
    assert!(messages[2].get("toolArgs").is_some());
    let revisions = document["messageRevisions"].as_array().unwrap();
    assert_eq!(revisions.len(), 1);
    assert_eq!(revisions[0]["rootUserId"], "u1");
    assert_eq!(revisions[0]["revisionIndex"], 1);
    assert_eq!(revisions[0]["isActive"], true);
    assert!(!file.text.contains("hidden system prompt"));
    assert!(!file.text.contains("sk-live-secret12345"));
    assert!(!file.text.contains("secret-value"));
    assert!(!file.text.contains("super-secret-token"));
    assert!(file.text.contains("[redacted]"));
}

#[test]
fn shared_transcript_omits_system_prompt_and_tool_arguments() {
    let db = test_db();
    let (session_id, _turn) = fixture(&db);
    let transcript = shared_transcript(&db, &session_id).unwrap().unwrap();
    assert_eq!(transcript.title, "Export sample");
    assert_eq!(transcript.messages.len(), 3);
    let tool = &transcript.messages[2];
    assert_eq!(tool.tool_name.as_deref(), Some("Bash"));
    assert_eq!(tool.tool_status.as_deref(), Some("completed"));
    assert_eq!(tool.tool_duration_ms, Some(1200));
    assert!(!tool.content.contains("secret-value"));
    assert!(tool.content.contains("[redacted]"));
    let serialized = serde_json::to_string(&transcript).unwrap();
    assert!(!serialized.contains("hidden system prompt"));
    assert!(!serialized.contains("sk-live-secret12345"));
    assert!(!serialized.contains("super-secret-token"));
    assert!(!serialized.contains("toolArgs"));
    assert!(!serialized.contains("modelSystem"));
}

#[test]
fn export_rejects_unknown_format_and_missing_session() {
    let db = test_db();
    let (session_id, _turn) = fixture(&db);
    assert!(export_session(&db, &session_id, "html").is_err());
    assert!(export_session(&db, "missing", "markdown")
        .unwrap()
        .is_none());
}

#[test]
fn redact_text_covers_common_credentials() {
    let redacted = redact_text(
        "key sk-abcdefghijklmnop Bearer abcdefghijklmnop API_KEY=plain-secret token: abc123",
    );
    assert!(!redacted.contains("sk-abcdefghijklmnop"));
    assert!(!redacted.contains("abcdefghijklmnop"));
    assert!(!redacted.contains("plain-secret"));
    assert!(!redacted.contains("abc123"));
}
