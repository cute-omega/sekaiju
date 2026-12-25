use super::*;
use std::fs;

fn message(id: &str, role: &str, content: &str) -> Value {
    json!({
        "id": id,
        "role": role,
        "content": content,
        "status": "complete",
        "createdAt": "2026-12-25T00:00:00.000Z"
    })
}

#[tokio::test]
async fn session_state_rpc_captures_boundaries_and_serves_list_and_preview() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let project = dir.path().join("project");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("README.md"), "hello\n").unwrap();
    let mut app_state = AppState::open(&data_dir).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let tx = || mpsc::unbounded_channel().0;

    let created = handle_request(
        state.clone(),
        "session.create",
        json!({
            "title": "State RPC",
            "projectPath": project.to_string_lossy(),
        }),
        tx(),
    )
    .await
    .unwrap();
    let session_id = created["session"]["id"].as_str().unwrap().to_string();

    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": session_id, "message": message("u1", "user", "question") }),
        tx(),
    )
    .await
    .unwrap();
    let listed = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": session_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(listed["sessionId"], json!(session_id));
    assert_eq!(listed["states"].as_array().unwrap().len(), 2);
    assert_eq!(listed["states"][0]["edgeKind"], json!("root"));
    assert_eq!(listed["states"][1]["edgeKind"], json!("context"));
    let state_id = listed["states"][1]["id"].as_str().unwrap().to_string();
    assert_eq!(listed["currentStateId"], json!(state_id));
    assert_eq!(
        listed["states"][1]["summary"]["context"]["messageCount"],
        json!(1)
    );

    let preview = handle_request(
        state.clone(),
        "session.states.preview",
        json!({ "sessionId": session_id, "stateId": state_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(preview["sessionId"], json!(session_id));
    assert_eq!(preview["stateId"], json!(state_id));
    assert_eq!(preview["transitionKind"], json!("user"));
    assert_eq!(preview["captureStatus"], json!("complete"));
    assert_eq!(preview["context"]["lastUserPreview"], json!("question"));

    fs::write(project.join("README.md"), "changed\n").unwrap();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": session_id, "message": message("t1", "tool", "Write result") }),
        tx(),
    )
    .await
    .unwrap();
    let listed = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": session_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(listed["states"].as_array().unwrap().len(), 3);
    let latest = &listed["states"][2];
    assert_eq!(latest["edgeKind"], json!("resources"));
    assert_eq!(latest["resourceDepth"], json!(1));
    assert_eq!(
        latest["summary"]["resource"]["delta"]["modified"],
        json!(["README.md"])
    );
    let latest_id = latest["id"].as_str().unwrap().to_string();
    let preview = handle_request(
        state.clone(),
        "session.states.preview",
        json!({ "sessionId": session_id, "stateId": latest_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(preview["transitionKind"], json!("tool"));
    assert_eq!(preview["resource"]["changed"], json!(true));
    assert_eq!(
        preview["resource"]["delta"]["modified"],
        json!(["README.md"])
    );

    assert!(handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": "missing-session" }),
        tx(),
    )
    .await
    .is_err());
    assert!(handle_request(
        state.clone(),
        "session.states.preview",
        json!({ "sessionId": session_id, "stateId": "missing-state" }),
        tx(),
    )
    .await
    .is_err());

    handle_request(
        state.clone(),
        "session.delete",
        json!({ "id": session_id }),
        tx(),
    )
    .await
    .unwrap();
    let repo = crate::session_states::snapshot_repo_dir(&data_dir, &session_id).unwrap();
    assert!(!repo.exists());
}

#[tokio::test]
async fn legacy_session_first_list_and_switch_trigger_lazy_root_import() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let project = dir.path().join("project");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("README.md"), "hello\n").unwrap();
    let mut app_state = AppState::open(&data_dir).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let tx = || mpsc::unbounded_channel().0;

    let created = handle_request(
        state.clone(),
        "session.create",
        json!({ "title": "Legacy lazy", "projectPath": project.to_string_lossy() }),
        tx(),
    )
    .await
    .unwrap();
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": session_id, "message": message("u1", "user", "legacy question") }),
        tx(),
    )
    .await
    .unwrap();
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute_batch("DELETE FROM session_state_heads; DELETE FROM session_state_resources; DELETE FROM session_states;")
            .unwrap();
    }
    // Normal session read does not trigger lazy import.
    let detail = handle_request(
        state.clone(),
        "session.get",
        json!({ "id": session_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(detail["session"]["messages"].as_array().unwrap().len(), 1);
    {
        let st = state.lock().await;
        let count: i64 = st
            .db
            .conn()
            .query_row("SELECT COUNT(*) FROM session_states", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }
    let listed = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": session_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(listed["states"].as_array().unwrap().len(), 1);
    let root_id = listed["states"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(listed["states"][0]["edgeKind"], json!("root"));
    assert_eq!(listed["states"][0]["captureStatus"], json!("complete"));
    assert_eq!(
        listed["states"][0]["summary"]["context"]["messageCount"],
        json!(1)
    );
    let again = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": session_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(again["states"].as_array().unwrap().len(), 1);
    assert_eq!(again["states"][0]["id"], json!(root_id));

    // A fresh legacy session whose first state-tree call is switch imports
    // the root before rejecting the stale expected cursor.
    fs::write(project.join("second.txt"), "two\n").unwrap();
    let created = handle_request(
        state.clone(),
        "session.create",
        json!({ "title": "Legacy switch first", "projectPath": project.to_string_lossy() }),
        tx(),
    )
    .await
    .unwrap();
    let second_session = created["session"]["id"].as_str().unwrap().to_string();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": second_session, "message": message("u1", "user", "first") }),
        tx(),
    )
    .await
    .unwrap();
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute_batch(&format!(
                "DELETE FROM session_state_heads WHERE session_id = '{second_session}';
                 DELETE FROM session_state_resources WHERE session_id = '{second_session}';
                 DELETE FROM session_states WHERE session_id = '{second_session}';"
            ))
            .unwrap();
    }
    let mismatch = handle_request(
        state.clone(),
        "session.states.switch",
        json!({
            "sessionId": second_session,
            "stateId": root_id,
            "expectedCurrentStateId": "stale",
        }),
        tx(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        mismatch.data.as_ref().unwrap()["errorCode"],
        json!("STATE_CURRENT_CHANGED")
    );
    let imported = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": second_session }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(imported["states"].as_array().unwrap().len(), 1);
    assert_eq!(imported["states"][0]["edgeKind"], json!("root"));
}

#[tokio::test]
async fn session_states_switch_reports_conflict_and_emits_host_event() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let project = dir.path().join("project");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("README.md"), "hello\n").unwrap();
    let mut app_state = AppState::open(&data_dir).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let tx = || mpsc::unbounded_channel().0;

    let created = handle_request(
        state.clone(),
        "session.create",
        json!({
            "title": "State switch RPC",
            "projectPath": project.to_string_lossy(),
        }),
        tx(),
    )
    .await
    .unwrap();
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": session_id, "message": message("u1", "user", "question") }),
        tx(),
    )
    .await
    .unwrap();
    fs::write(project.join("README.md"), "changed\n").unwrap();
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": session_id, "message": message("t1", "tool", "Write result") }),
        tx(),
    )
    .await
    .unwrap();
    let listed = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": session_id }),
        tx(),
    )
    .await
    .unwrap();
    let target_id = listed["states"][1]["id"].as_str().unwrap().to_string();
    let current_id = listed["states"][2]["id"].as_str().unwrap().to_string();
    assert_eq!(listed["states"][2]["edgeKind"], json!("resources"));
    assert_eq!(listed["switchGuard"]["canSwitch"], json!(true));

    // A cursor mismatch is rejected without touching the workspace.
    let mismatch = handle_request(
        state.clone(),
        "session.states.switch",
        json!({
            "sessionId": session_id,
            "stateId": target_id,
            "expectedCurrentStateId": "stale-cursor",
        }),
        tx(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        mismatch.data.as_ref().unwrap()["errorCode"],
        json!("STATE_CURRENT_CHANGED")
    );
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "changed\n"
    );

    // Drift returns STATE_CONFLICT with the changed paths.
    fs::write(project.join("README.md"), "drift\n").unwrap();
    let conflict = handle_request(
        state.clone(),
        "session.states.switch",
        json!({
            "sessionId": session_id,
            "stateId": target_id,
            "expectedCurrentStateId": current_id,
        }),
        tx(),
    )
    .await
    .unwrap_err();
    assert_eq!(conflict.code, 1008);
    let data = conflict.data.as_ref().unwrap();
    assert_eq!(data["errorCode"], json!("STATE_CONFLICT"));
    assert_eq!(data["conflict"]["paths"], json!(["README.md"]));
    assert_eq!(
        data["conflict"]["changedPaths"]["modified"],
        json!(["README.md"])
    );
    assert_eq!(data["conflict"]["kind"], json!("resource_drift"));
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "drift\n"
    );

    let (event_tx, mut event_rx) = mpsc::unbounded_channel();
    let switched = handle_request(
        state.clone(),
        "session.states.switch",
        json!({
            "sessionId": session_id,
            "stateId": target_id,
            "expectedCurrentStateId": current_id,
            "confirmResourceRestore": true,
        }),
        event_tx,
    )
    .await
    .unwrap();
    assert_eq!(switched["currentStateId"], json!(target_id));
    assert!(switched["backupStateId"].as_str().is_some());
    assert_eq!(switched["restoredPaths"]["modified"], json!(["README.md"]));
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "hello\n"
    );
    let event_line = event_rx.try_recv().expect("host state event emitted");
    let event: Value = serde_json::from_str(&event_line).unwrap();
    assert_eq!(event["method"], json!("session.statesChanged"));
    assert_eq!(event["params"]["sessionId"], json!(session_id));
    assert_eq!(event["params"]["currentStateId"], json!(target_id));
    assert_eq!(event["params"]["backupStateId"], switched["backupStateId"]);
    let listed = handle_request(
        state.clone(),
        "session.states.list",
        json!({ "sessionId": session_id }),
        tx(),
    )
    .await
    .unwrap();
    assert_eq!(listed["currentStateId"], json!(target_id));
    assert_eq!(listed["states"].as_array().unwrap().len(), 4);
    assert_eq!(listed["states"][3]["edgeKind"], json!("resources"));
}
