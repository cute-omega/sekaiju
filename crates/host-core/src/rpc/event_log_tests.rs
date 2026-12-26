use super::*;
use crate::session_events::{self, KIND_MODEL_REQUEST, KIND_MODEL_RESPONSE};
use std::sync::Arc;
use tokio::sync::Mutex;

async fn open_state() -> (tempfile::TempDir, Arc<Mutex<AppState>>) {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    (data_dir, Arc::new(Mutex::new(app_state)))
}

async fn call(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

async fn create_session(
    state: &Arc<Mutex<AppState>>,
    title: &str,
    workspace: Option<&std::path::Path>,
) -> String {
    let mut params = json!({ "title": title, "mode": "agent" });
    if let Some(workspace) = workspace {
        params["projectPath"] = json!(workspace.to_string_lossy().to_string());
    }
    let created = call(state, "session.create", params).await.unwrap();
    created["session"]["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn rpc_event_log_view_and_replay_match_the_live_projection() {
    let (_data, state) = open_state().await;
    let workspace = tempfile::tempdir().unwrap();
    let session_id = create_session(&state, "Replay RPC", Some(workspace.path())).await;
    call(
        &state,
        "session.configure",
        json!({ "id": session_id, "mode": "agent", "permissionMode": "auto" }),
    )
    .await
    .unwrap();
    let turn_id = call(
        &state,
        "session.beginTurn",
        json!({ "sessionId": session_id, "providerId": "p", "modelId": "m" }),
    )
    .await
    .unwrap()["turnId"]
        .as_str()
        .unwrap()
        .to_string();
    let user = json!({
        "id": "u-rpc-1",
        "role": "user",
        "content": "hello from rpc",
        "createdAt": "2026-01-01T00:00:00.000Z",
    });
    call(
        &state,
        "session.appendMessage",
        json!({ "sessionId": session_id, "turnId": turn_id, "message": user }),
    )
    .await
    .unwrap();

    // Model events through the RPC and their privacy truncation/redaction.
    call(
        &state,
        "session.recordModelEvent",
        json!({
            "sessionId": session_id,
            "turnId": turn_id,
            "kind": "model.request",
            "payload": {
                "providerId": "p",
                "modelId": "m",
                "messageCount": 1,
                "prompt": "x".repeat(5_000),
                "apiKey": "sk-secret-value",
            }
        }),
    )
    .await
    .unwrap();
    call(
        &state,
        "session.recordModelEvent",
        json!({
            "sessionId": session_id,
            "turnId": turn_id,
            "kind": "model.response",
            "payload": {
                "providerId": "p",
                "modelId": "m",
                "messageId": "a-rpc-1",
                "status": "complete",
                "hasToolCalls": false,
                "usage": { "inputTokens": 10, "outputTokens": 5, "totalTokens": 15 },
                "summary": "final answer"
            }
        }),
    )
    .await
    .unwrap();
    {
        let st = state.lock().await;
        let raw = session_events::raw_events(&st.db, &session_id).unwrap();
        let request = raw
            .iter()
            .find(|event| event.kind == KIND_MODEL_REQUEST)
            .expect("model.request recorded");
        assert_eq!(request.payload["prompt"]["truncated"], true);
        assert_eq!(request.payload["prompt"]["bytes"], 5_000);
        assert_eq!(
            request.payload["prompt"]["sha256"].as_str().unwrap().len(),
            64
        );
        assert!(request.payload["prompt"].get("preview").is_some());
        assert_eq!(request.payload["apiKey"], "***REDACTED***");
        assert!(!request.payload.to_string().contains("sk-secret-value"));
        assert!(raw.iter().any(|event| event.kind == KIND_MODEL_RESPONSE));
    }

    // TodoWrite through the real tool gate also records tool.call/result and
    // the checklist event.
    let todo_result = call(
        &state,
        "tools.execute",
        json!({
            "sessionId": session_id,
            "turnId": turn_id,
            "toolCallId": "call-todo",
            "toolName": "TodoWrite",
            "args": { "todos": [{ "content": "ship replay", "status": "in_progress", "priority": "high" }] },
            "mode": "agent"
        }),
    )
    .await
    .unwrap();
    assert_eq!(todo_result["ok"], true, "{todo_result}");

    let assistant = json!({
        "id": "a-rpc-1",
        "role": "assistant",
        "content": "final answer",
        "createdAt": "2026-01-01T00:00:01.000Z",
        "status": "complete",
    });
    call(
        &state,
        "session.appendMessage",
        json!({ "sessionId": session_id, "turnId": turn_id, "message": assistant }),
    )
    .await
    .unwrap();
    call(
        &state,
        "session.endTurn",
        json!({ "turnId": turn_id, "status": "completed", "createNotification": false }),
    )
    .await
    .unwrap();
    call(
        &state,
        "session.saveRevision",
        json!({
            "sessionId": session_id,
            "rootUserId": "u-rpc-1",
            "messages": [user, assistant],
            "makeActive": true
        }),
    )
    .await
    .unwrap();

    let events = call(&state, "session.events", json!({ "sessionId": session_id }))
        .await
        .unwrap();
    assert_eq!(events["enabled"], true);
    assert_eq!(events["chain"]["ok"], true);
    assert_eq!(events["replayable"], true);
    let kinds: Vec<String> = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["kind"].as_str().unwrap().to_string())
        .collect();
    for required in [
        "turn.started",
        "model.request",
        "model.response",
        "tool.call",
        "tool.result",
        "todo.updated",
        "message.appended",
        "message.revised",
        "state.switched",
        "turn.finished",
    ] {
        assert!(
            kinds.iter().any(|kind| kind == required),
            "missing {required}: {kinds:?}"
        );
    }
    let first = &events["events"][0];
    assert!(first.get("seq").is_some() && first.get("ts").is_some());
    assert!(first["summary"]
        .as_str()
        .is_some_and(|text| !text.is_empty()));

    let replayed = call(&state, "session.replay", json!({ "sessionId": session_id }))
        .await
        .unwrap();
    assert_eq!(replayed["replayable"], true, "{replayed}");
    assert_eq!(replayed["diff"]["consistent"], true, "{replayed}");
    for field in ["transcript", "messageRevisions", "todos", "currentState"] {
        assert_eq!(
            replayed["diff"]["fields"][field]["consistent"], true,
            "field {field}: {replayed}"
        );
    }
    let current = call(&state, "session.get", json!({ "id": session_id }))
        .await
        .unwrap();
    assert_eq!(
        replayed["replay"]["transcript"], current["session"]["messages"],
        "replay transcript equals live projection"
    );
    assert_eq!(
        replayed["replay"]["currentStateId"],
        replayed["projection"]["currentStateId"]
    );
    assert_eq!(replayed["replay"]["todos"]["revision"], 1);
    assert_eq!(replayed["projection"]["messageRevisionCount"], 1);
}

#[tokio::test]
async fn tools_execute_records_call_permission_and_result_events() {
    let (_data, state) = open_state().await;
    let workspace = tempfile::tempdir().unwrap();
    let session_id = create_session(&state, "Approval events", Some(workspace.path())).await;
    let turn_id = call(
        &state,
        "session.beginTurn",
        json!({ "sessionId": session_id }),
    )
    .await
    .unwrap()["turnId"]
        .as_str()
        .unwrap()
        .to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let call_state = state.clone();
    let execute_session_id = session_id.clone();
    let execute = tokio::spawn(async move {
        handle_request(
            call_state,
            "tools.execute",
            json!({
                "sessionId": execute_session_id,
                "turnId": turn_id,
                "toolCallId": "call-write",
                "toolName": "Write",
                "args": { "path": "note.txt", "content": "hello\n" },
                "mode": "agent"
            }),
            tx,
        )
        .await
    });
    let request_id = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let line = rx.recv().await.expect("notification channel");
            let value: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
            if value["method"] == "permissions.request" {
                return value["params"]["requestId"].as_str().unwrap().to_string();
            }
        }
    })
    .await
    .expect("permission request notification");
    let event_state = state.clone();
    let resolved = handle_request(
        event_state,
        "permissions.resolve",
        json!({ "requestId": request_id, "decision": "allow-once" }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(resolved["ok"], true);
    let result = execute.await.unwrap().unwrap();
    assert_eq!(result["ok"], true, "{result}");

    let events = call(&state, "session.events", json!({ "sessionId": session_id }))
        .await
        .unwrap();
    assert_eq!(events["chain"]["ok"], true);
    let kinds: Vec<String> = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["kind"].as_str().unwrap().to_string())
        .collect();
    for required in [
        "turn.started",
        "tool.call",
        "permission.requested",
        "permission.resolved",
        "tool.result",
    ] {
        assert!(
            kinds.iter().any(|kind| kind == required),
            "missing {required}: {kinds:?}"
        );
    }
    let position = |kind: &str| {
        kinds
            .iter()
            .position(|candidate| candidate == kind)
            .unwrap()
    };
    assert!(position("tool.call") < position("permission.requested"));
    assert!(position("permission.requested") < position("permission.resolved"));
    assert!(position("permission.resolved") < position("tool.result"));
}

#[tokio::test]
async fn session_events_settings_default_validate_and_disable_recording() {
    let (_data, state) = open_state().await;
    let settings = call(&state, "settings.get", json!({})).await.unwrap();
    assert_eq!(
        settings["sessionEvents"],
        json!({ "enabled": true, "retentionDays": 30 })
    );
    call(
        &state,
        "settings.set",
        json!({ "sessionEvents": { "enabled": true, "retentionDays": 7 } }),
    )
    .await
    .unwrap();
    let updated = call(&state, "settings.get", json!({})).await.unwrap();
    assert_eq!(
        updated["sessionEvents"],
        json!({ "enabled": true, "retentionDays": 7 })
    );
    let invalid_days = call(
        &state,
        "settings.set",
        json!({ "sessionEvents": { "enabled": true, "retentionDays": 0 } }),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid_days.data.unwrap()["errorCode"], "INVALID_PARAMS");
    let invalid_enabled = call(
        &state,
        "settings.set",
        json!({ "sessionEvents": { "enabled": "yes", "retentionDays": 7 } }),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid_enabled.data.unwrap()["errorCode"], "INVALID_PARAMS");

    call(
        &state,
        "settings.set",
        json!({ "sessionEvents": { "enabled": false, "retentionDays": 7 } }),
    )
    .await
    .unwrap();
    let session_id = create_session(&state, "Disabled RPC", None).await;
    call(
        &state,
        "session.beginTurn",
        json!({ "sessionId": session_id }),
    )
    .await
    .unwrap();
    let events = call(&state, "session.events", json!({ "sessionId": session_id }))
        .await
        .unwrap();
    assert_eq!(events["enabled"], false);
    assert_eq!(events["events"].as_array().unwrap().len(), 0);
    assert_eq!(events["replayable"], false);
    assert_eq!(events["reason"], "DISABLED");
    let replayed = call(&state, "session.replay", json!({ "sessionId": session_id }))
        .await
        .unwrap();
    assert_eq!(replayed["replayable"], false);
    assert_eq!(replayed["reason"], "DISABLED");
}
