use std::sync::Arc;

use serde_json::json;
use tokio::sync::{mpsc, Mutex};

use super::super::handle_request;
use crate::{sessions, state::AppState};

async fn harness() -> (
    tempfile::TempDir,
    Arc<Mutex<AppState>>,
    mpsc::UnboundedSender<String>,
    mpsc::UnboundedReceiver<String>,
) {
    let dir = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let state = Arc::new(Mutex::new(st));
    let (tx, rx) = mpsc::unbounded_channel();
    (dir, state, tx, rx)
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

async fn create_parent(state: &Arc<Mutex<AppState>>) -> String {
    let st = state.lock().await;
    sessions::create_session(
        &st.db,
        Some("Background parent".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap()
    .id
}

#[tokio::test]
async fn rpc_crud_lifecycle_dispatch_and_queue_projection() {
    let (_dir, state, tx, mut rx) = harness().await;
    let session_id = create_parent(&state).await;
    let now = crate::db::now_ms();

    let created = call(
        &state,
        &tx,
        "backgroundAgent.create",
        json!({
            "sessionId": session_id,
            "title": "Watcher",
            "instructions": "Check things",
            "trigger": { "kind": "manual" },
            "now": now,
        }),
    )
    .await;
    let agent_id = created["agent"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["agent"]["status"], "idle");
    assert_eq!(created["agent"]["triggerKind"], "manual");
    assert_eq!(created["agent"]["sessionId"], session_id);

    let listed = call(
        &state,
        &tx,
        "backgroundAgent.list",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(listed["agents"].as_array().unwrap().len(), 1);

    let updated = call(
        &state,
        &tx,
        "backgroundAgent.update",
        json!({
            "id": agent_id,
            "title": "Watcher 2",
            "instructions": "Check more things",
            "trigger": { "kind": "interval", "spec": 60 },
            "now": now,
        }),
    )
    .await;
    assert_eq!(updated["agent"]["title"], "Watcher 2");
    assert_eq!(
        updated["agent"]["nextRunAt"],
        json!(crate::db::ms_to_ts(now + 60_000))
    );

    let paused = call(
        &state,
        &tx,
        "backgroundAgent.pause",
        json!({ "id": agent_id, "now": now + 1_000 }),
    )
    .await;
    assert_eq!(paused["agent"]["status"], "paused");
    assert_eq!(paused["agent"]["nextRunAt"], json!(null));
    let resumed = call(
        &state,
        &tx,
        "backgroundAgent.resume",
        json!({ "id": agent_id, "now": now + 2_000 }),
    )
    .await;
    assert_eq!(resumed["agent"]["status"], "idle");
    assert_eq!(
        resumed["agent"]["nextRunAt"],
        json!(crate::db::ms_to_ts(now + 62_000))
    );

    let run_now = call(
        &state,
        &tx,
        "backgroundAgent.runNow",
        json!({ "id": agent_id, "now": now + 3_000 }),
    )
    .await;
    assert_eq!(
        run_now["agent"]["nextRunAt"],
        json!(crate::db::ms_to_ts(now + 3_000))
    );
    let due = call(
        &state,
        &tx,
        "backgroundAgent.due",
        json!({ "now": now + 3_000 }),
    )
    .await;
    assert_eq!(due["ids"], json!([agent_id]));

    let begun = call(
        &state,
        &tx,
        "backgroundAgent.beginRun",
        json!({ "id": agent_id, "now": now + 3_000 }),
    )
    .await;
    let internal_id = begun["sessionId"].as_str().unwrap().to_string();
    assert_eq!(internal_id, format!("bg-{agent_id}"));
    assert!(begun["prompt"]
        .as_str()
        .unwrap()
        .contains("Check more things"));

    // Internal session is hidden from session.list but addressable by get.
    let sessions_list = call(&state, &tx, "session.list", json!({})).await;
    assert!(
        !sessions_list["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|session| session["id"] == json!(internal_id)),
        "internal background session is hidden from the main list"
    );
    let internal_detail = call(&state, &tx, "session.get", json!({ "id": internal_id })).await;
    assert_eq!(internal_detail["session"]["permissionMode"], "ask");
    assert_eq!(internal_detail["session"]["mode"], "agent");

    // Permission routing lookup maps an internal session to its owning parent.
    let lookup = call(
        &state,
        &tx,
        "backgroundAgent.lookupInternal",
        json!({ "sessionId": internal_id }),
    )
    .await;
    assert_eq!(lookup["sessionId"], session_id);
    assert_eq!(lookup["agent"]["id"], agent_id);

    // Fake turn engine through the existing turn RPCs: endTurn finalizes the
    // run, queues the report in the parent, and notifies the desktop runner.
    let turn = call(
        &state,
        &tx,
        "session.beginTurn",
        json!({ "sessionId": internal_id }),
    )
    .await;
    let turn_id = turn["turnId"].as_str().unwrap().to_string();
    call(
        &state,
        &tx,
        "session.appendMessage",
        json!({
            "sessionId": internal_id,
            "turnId": turn_id,
            "message": {
                "id": "bg-assistant-final",
                "role": "assistant",
                "content": "report body",
                "createdAt": "2026-09-21T09:00:00.000Z",
            },
        }),
    )
    .await;
    call(
        &state,
        &tx,
        "session.endTurn",
        json!({ "turnId": turn_id, "status": "completed" }),
    )
    .await;
    let notification = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let notification: serde_json::Value = serde_json::from_str(&notification).unwrap();
    assert_eq!(notification["method"], "backgroundAgents.reportQueued");
    assert_eq!(notification["params"]["sessionId"], session_id);
    assert_eq!(notification["params"]["agentId"], agent_id);

    let queue = call(
        &state,
        &tx,
        "session.queueList",
        json!({ "sessionId": session_id }),
    )
    .await;
    let entries = queue["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["kind"], "background_report");
    assert_eq!(
        entries[0]["source"],
        json!({ "agentId": agent_id, "title": "Watcher 2" })
    );
    assert_eq!(entries[0]["content"], "report body");
    let entry_id = entries[0]["id"].as_str().unwrap().to_string();

    let agent = call(
        &state,
        &tx,
        "backgroundAgent.get",
        json!({ "id": agent_id }),
    )
    .await;
    assert_eq!(agent["agent"]["status"], "idle");
    assert_eq!(agent["agent"]["runCount"], 1);
    assert_eq!(agent["agent"]["lastReport"], "report body");
    assert!(agent["agent"]["nextRunAt"].is_string());

    // A second endTurn-like finish does not duplicate the report.
    let duplicate = call(
        &state,
        &tx,
        "backgroundAgent.finishRun",
        json!({
            "id": agent_id,
            "status": "completed",
            "reportText": "again",
            "now": now + 70_000,
        }),
    )
    .await;
    assert_eq!(duplicate["queued"], false);
    let queue = call(
        &state,
        &tx,
        "session.queueList",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(queue["entries"].as_array().unwrap().len(), 1);

    // Removing the queued report and a dispatch failure record last_error.
    let removed = call(
        &state,
        &tx,
        "session.queueRemove",
        json!({ "id": entry_id }),
    )
    .await;
    assert_eq!(removed["removed"], true);
    let next_due = call(
        &state,
        &tx,
        "backgroundAgent.due",
        json!({ "now": now + 200_000 }),
    )
    .await;
    assert_eq!(next_due["ids"], json!([agent_id]));
    call(
        &state,
        &tx,
        "backgroundAgent.beginRun",
        json!({ "id": agent_id, "now": now + 200_000 }),
    )
    .await;
    let failed = call(
        &state,
        &tx,
        "backgroundAgent.failRun",
        json!({
            "id": agent_id,
            "errorCode": "PROVIDER_UNAVAILABLE",
            "error": "no model configured",
            "now": now + 205_000,
        }),
    )
    .await;
    assert_eq!(failed["queued"], true);
    assert!(failed["agent"]["lastError"]
        .as_str()
        .unwrap()
        .contains("PROVIDER_UNAVAILABLE"));
    let queue = call(
        &state,
        &tx,
        "session.queueList",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(queue["entries"].as_array().unwrap().len(), 1);
    assert!(queue["entries"][0]["content"]
        .as_str()
        .unwrap()
        .contains("PROVIDER_UNAVAILABLE"));

    let stopped = call(
        &state,
        &tx,
        "backgroundAgent.stop",
        json!({ "id": agent_id, "now": now + 206_000 }),
    )
    .await;
    assert_eq!(stopped["agent"]["status"], "finished");
    let deleted = call(
        &state,
        &tx,
        "backgroundAgent.delete",
        json!({ "id": agent_id, "now": now + 207_000 }),
    )
    .await;
    assert_eq!(deleted["ok"], true);
    let sessions_list = call(&state, &tx, "session.list", json!({})).await;
    assert_eq!(sessions_list["sessions"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn rpc_tool_definition_dispatch_and_error_limits() {
    let (_dir, state, tx, _rx) = harness().await;
    let session_id = create_parent(&state).await;
    let now = crate::db::now_ms();

    let tools = call(&state, &tx, "tools.list", json!({})).await;
    let definition = tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "BackgroundAgent")
        .expect("BackgroundAgent is advertised");
    assert_eq!(definition["risk"], "medium");
    assert!(definition["description"]
        .as_str()
        .unwrap()
        .contains("periodically"));

    // Direct tool dispatch runs through the same store and owner scoping.
    let params: crate::tools::ToolsExecuteParams = serde_json::from_value(json!({
        "sessionId": session_id,
        "toolCallId": "call-1",
        "toolName": "BackgroundAgent",
        "args": {
            "action": "create",
            "title": "Tool agent",
            "instructions": "Work",
            "trigger": { "kind": "manual" }
        },
        "mode": "agent",
    }))
    .unwrap();
    let st = state.lock().await;
    let result = super::execute_tool(&st, &params);
    drop(st);
    assert!(result.ok, "{:?}", result.content);
    assert!(result.content["agent"]["id"].is_string());

    let invalid = handle_request(
        state.clone(),
        "backgroundAgent.create",
        json!({
            "sessionId": session_id,
            "title": "Bad",
            "instructions": "x",
            "trigger": { "kind": "interval", "spec": 30 },
        }),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid.data.unwrap()["errorCode"], "INVALID_ARGUMENT");

    // Fill the per-session cap through the RPC.
    for index in 0..7 {
        call(
            &state,
            &tx,
            "backgroundAgent.create",
            json!({
                "sessionId": session_id,
                "title": format!("Agent {index}"),
                "instructions": "Work",
                "trigger": { "kind": "manual" },
            }),
        )
        .await;
    }
    let limited = handle_request(
        state.clone(),
        "backgroundAgent.create",
        json!({
            "sessionId": session_id,
            "title": "Overflow",
            "instructions": "Work",
            "trigger": { "kind": "manual" },
        }),
        tx.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(limited.data.unwrap()["errorCode"], "LIMIT_EXCEEDED");

    let not_due = handle_request(
        state.clone(),
        "backgroundAgent.beginRun",
        json!({ "id": "missing", "now": now }),
        tx,
    )
    .await
    .unwrap_err();
    assert_eq!(not_due.data.unwrap()["errorCode"], "NOT_FOUND");
}
