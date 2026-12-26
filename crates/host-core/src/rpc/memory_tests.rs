use std::sync::Arc;

use serde_json::json;
use tokio::sync::{mpsc, Mutex};

use super::handle_request;
use crate::{sessions, state::AppState};

async fn harness() -> (
    tempfile::TempDir,
    Arc<Mutex<AppState>>,
    mpsc::UnboundedSender<String>,
) {
    let dir = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let state = Arc::new(Mutex::new(st));
    let (tx, _rx) = mpsc::unbounded_channel();
    (dir, state, tx)
}

async fn call(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: serde_json::Value,
) -> serde_json::Value {
    handle_request(state.clone(), method, params, tx.clone())
        .await
        .unwrap_or_else(|error| panic!("{method} failed: {error:?}"))
}

#[tokio::test]
async fn settings_memory_defaults_true_and_roundtrips_validation() {
    let (_dir, state, tx) = harness().await;
    let defaults = call(&state, &tx, "settings.get", json!({})).await;
    assert_eq!(defaults["memory"]["enabled"], true);

    call(
        &state,
        &tx,
        "settings.set",
        json!({ "memory": { "enabled": false } }),
    )
    .await;
    let stored = call(&state, &tx, "settings.get", json!({})).await;
    assert_eq!(stored["memory"]["enabled"], false);

    let invalid = handle_request(
        state.clone(),
        "settings.set",
        json!({ "memory": { "enabled": "no" } }),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid.data.unwrap()["errorCode"], "INVALID_PARAMS");
}

#[tokio::test]
async fn rpc_memory_crud_prompt_and_tool_execution_roundtrip() {
    let (dir, state, tx) = harness().await;
    let project = tempfile::tempdir().unwrap();
    let project_path =
        crate::db::canonical_project_path(&project.path().to_string_lossy()).unwrap();
    let session_id = {
        let st = state.lock().await;
        sessions::create_session(
            &st.db,
            Some("Memory RPC".into()),
            Some("agent".into()),
            None,
            None,
            Some(project_path.clone()),
        )
        .unwrap()
        .id
    };

    let saved = call(
        &state,
        &tx,
        "memory.save",
        json!({
            "text": "  Prefer small commits  ",
            "kind": "preference",
            "scope": "project",
            "projectPath": project_path,
            "pinned": true,
        }),
    )
    .await;
    let id = saved["entry"]["id"].as_str().unwrap().to_string();
    assert_eq!(saved["entry"]["text"], "Prefer small commits");
    assert_eq!(saved["entry"]["scope"], "project");
    assert_eq!(saved["entry"]["source"], "user");

    let duplicate = call(
        &state,
        &tx,
        "memory.save",
        json!({
            "text": "prefer   small commits",
            "scope": "project",
            "projectPath": project_path,
        }),
    )
    .await;
    assert_eq!(duplicate["entry"]["id"], id);
    assert_eq!(duplicate["deduplicated"], true);

    let listed = call(
        &state,
        &tx,
        "memory.list",
        json!({ "scope": "project", "projectPath": project_path }),
    )
    .await;
    assert_eq!(listed["entries"].as_array().unwrap().len(), 1);
    assert_eq!(listed["entries"][0]["id"], id);

    let updated = call(
        &state,
        &tx,
        "memory.update",
        json!({ "id": id, "text": "Prefer tiny commits", "pinned": false }),
    )
    .await;
    assert_eq!(updated["entry"]["text"], "Prefer tiny commits");
    assert_eq!(updated["entry"]["pinned"], false);

    let prompt = call(
        &state,
        &tx,
        "memory.prompt",
        json!({ "sessionId": session_id }),
    )
    .await;
    let text = prompt["prompt"].as_str().unwrap();
    assert!(text.contains("# 记忆"));
    assert!(text.contains(&format!("- [preference] Prefer tiny commits (id:{id})")));

    call(
        &state,
        &tx,
        "settings.set",
        json!({ "memory": { "enabled": false } }),
    )
    .await;
    let disabled_prompt = call(
        &state,
        &tx,
        "memory.prompt",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert!(disabled_prompt["prompt"].is_null());

    // The tool boundary honors the disabled switch before any approval flow.
    let disabled_tool = call(
        &state,
        &tx,
        "tools.execute",
        json!({
            "sessionId": session_id,
            "toolCallId": "memory-disabled",
            "toolName": "Memory",
            "args": { "action": "save", "text": "not saved" },
            "mode": "agent",
        }),
    )
    .await;
    assert_eq!(disabled_tool["ok"], false);
    assert_eq!(disabled_tool["errorCode"], "CAPABILITY_UNAVAILABLE");

    call(
        &state,
        &tx,
        "settings.set",
        json!({ "memory": { "enabled": true }, "defaultPermissionMode": "auto" }),
    )
    .await;
    let tool_saved = call(
        &state,
        &tx,
        "tools.execute",
        json!({
            "sessionId": session_id,
            "toolCallId": "memory-save",
            "toolName": "Memory",
            "args": { "action": "save", "text": "Agent fact", "pinned": true },
            "mode": "agent",
        }),
    )
    .await;
    assert_eq!(tool_saved["ok"], true, "{tool_saved}");
    let agent_id = tool_saved["content"]["id"].as_str().unwrap().to_string();
    assert_eq!(tool_saved["content"]["scope"], "project");
    assert_eq!(tool_saved["content"]["source"], "agent");

    let tool_list = call(
        &state,
        &tx,
        "tools.execute",
        json!({
            "sessionId": session_id,
            "toolCallId": "memory-list",
            "toolName": "Memory",
            "args": { "action": "list", "scope": "project" },
            "mode": "agent",
        }),
    )
    .await;
    assert_eq!(tool_list["ok"], true, "{tool_list}");
    let ids: Vec<&str> = tool_list["content"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&id.as_str()));
    assert!(ids.contains(&agent_id.as_str()));

    let deleted = call(&state, &tx, "memory.delete", json!({ "id": agent_id })).await;
    assert_eq!(deleted["ok"], true);
    let missing = handle_request(
        state.clone(),
        "memory.delete",
        json!({ "id": agent_id }),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(missing.data.unwrap()["errorCode"], "NOT_FOUND");

    // No workspace bound: tool save defaults to global scope.
    let temporary = {
        let st = state.lock().await;
        sessions::create_session(
            &st.db,
            Some("Temporary".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap()
        .id
    };
    let global_saved = call(
        &state,
        &tx,
        "tools.execute",
        json!({
            "sessionId": temporary,
            "toolCallId": "memory-global",
            "toolName": "Memory",
            "args": { "action": "save", "text": "Global context" },
            "mode": "agent",
        }),
    )
    .await;
    assert_eq!(global_saved["ok"], true, "{global_saved}");
    assert_eq!(global_saved["content"]["scope"], "global");
    drop(dir);
}
