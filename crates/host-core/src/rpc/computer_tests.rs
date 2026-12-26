use super::*;
use crate::computer::{
    ComputerExecutor, ComputerExecutorError, ComputerExecutorFuture, ComputerRequest,
};
use base64::Engine as _;
use std::sync::Mutex as StdMutex;

struct FakeComputerExecutor {
    requests: StdMutex<Vec<ComputerRequest>>,
}

impl FakeComputerExecutor {
    fn new() -> Self {
        Self {
            requests: StdMutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<ComputerRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl ComputerExecutor for FakeComputerExecutor {
    fn execute<'a>(&'a self, request: &'a ComputerRequest) -> ComputerExecutorFuture<'a> {
        Box::pin(async move {
            self.requests.lock().unwrap().push(request.clone());
            match request {
                ComputerRequest::Screenshot { .. } => {
                    let rgb = vec![255u8, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0];
                    let png =
                        crate::computer::png::encode_rgb_png(2, 2, &rgb).map_err(|message| {
                            ComputerExecutorError {
                                code: "TOOL_FAILED".into(),
                                message,
                            }
                        })?;
                    let encoded = base64::engine::general_purpose::STANDARD.encode(png);
                    Ok(json!({ "pngBase64": encoded, "displayCount": 1 }))
                }
                ComputerRequest::ListWindows => Ok(json!({ "windows": [] })),
                _ => Ok(json!({})),
            }
        })
    }
}

fn computer_params(session_id: &str, tool_call_id: &str, args: Value) -> Value {
    json!({
        "sessionId": session_id,
        "toolCallId": tool_call_id,
        "toolName": "Computer",
        "args": args,
        "mode": "agent",
        "timeoutMs": 5000,
    })
}

async fn enable_computer_use(state: &Arc<Mutex<AppState>>) {
    handle_request(
        state.clone(),
        "settings.set",
        json!({
            "computerUse": { "enabled": true, "emergencyStopShortcut": true }
        }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn computer_is_disabled_by_default_and_rejects_with_capability_unavailable() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let session =
        sessions::create_session(&state.lock().await.db, None, None, None, None, None).unwrap();
    let (tx, _rx) = mpsc::unbounded_channel();
    let result = handle_request(
        state.clone(),
        "tools.execute",
        computer_params(&session.id, "call-1", json!({"action": "screenshot"})),
        tx,
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], false);
    assert_eq!(result["errorCode"], "CAPABILITY_UNAVAILABLE");
    let text = result["content"]["text"].as_str().unwrap();
    assert!(text.contains("action=screenshot"));
    assert!(text.contains("result=failed"));
    assert!(text.contains("CAPABILITY_UNAVAILABLE"));
    assert!(text.contains("durationMs="));
    let st = state.lock().await;
    let payload: String = st
        .db
        .conn()
        .query_row(
            "SELECT payload_json FROM audit_log WHERE kind = 'tool_execute' ORDER BY id DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let audit: Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(audit["computer"]["action"], "screenshot");
    assert_eq!(audit["computer"]["ok"], false);
}

#[tokio::test]
async fn computer_screenshot_auto_allows_and_returns_image_with_audit() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let session =
        sessions::create_session(&state.lock().await.db, None, None, None, None, None).unwrap();
    let fake = Arc::new(FakeComputerExecutor::new());
    state.lock().await.computer_executor = Some(fake.clone());
    enable_computer_use(&state).await;
    let (tx, _rx) = mpsc::unbounded_channel();
    let result = handle_request(
        state.clone(),
        "tools.execute",
        computer_params(&session.id, "call-shot", json!({"action": "screenshot"})),
        tx,
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], true, "{result}");
    let content = &result["content"];
    assert_eq!(content["width"], 2);
    assert_eq!(content["height"], 2);
    assert_eq!(content["display"], "all");
    assert_eq!(content["images"][0]["mimeType"], "image/png");
    assert!(content["images"][0]["data"].as_str().unwrap().len() > 10);
    let scratch_path = content["scratchPath"].as_str().unwrap();
    let bytes = std::fs::read(scratch_path).unwrap();
    assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    let text = content["text"].as_str().unwrap();
    assert!(text.contains("action=screenshot"));
    assert!(text.contains("size=2x2"));
    assert!(text.contains("display=all"));
    assert!(text.contains("scratch="));
    assert!(text.contains("result=ok"));
    assert!(text.contains("durationMs="));
    assert_eq!(
        fake.requests(),
        vec![ComputerRequest::Screenshot {
            display: crate::computer::ComputerDisplay::All,
            region: None,
        }]
    );
    let st = state.lock().await;
    assert!(st.permissions.pending_requests(None).is_empty());
    let payload: String = st
        .db
        .conn()
        .query_row(
            "SELECT payload_json FROM audit_log WHERE kind = 'tool_execute' ORDER BY id DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let audit: Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(audit["computer"]["action"], "screenshot");
    assert_eq!(audit["computer"]["ok"], true);
}

#[tokio::test]
async fn computer_type_requires_approval_and_audits_masked_text_only() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let session =
        sessions::create_session(&state.lock().await.db, None, None, None, None, None).unwrap();
    let fake = Arc::new(FakeComputerExecutor::new());
    state.lock().await.computer_executor = Some(fake.clone());
    enable_computer_use(&state).await;
    let secret = "alice@example.com";
    let (tx, mut rx) = mpsc::unbounded_channel();
    let task = tokio::spawn(handle_request(
        state.clone(),
        "tools.execute",
        computer_params(
            &session.id,
            "call-type",
            json!({"action": "type", "text": secret}),
        ),
        tx,
    ));
    let permission = loop {
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let notification: Value = serde_json::from_str(&line).unwrap();
        if notification["method"] == "permissions.request" {
            break notification["params"].clone();
        }
    };
    let args_preview = permission["argsPreview"].clone();
    assert_eq!(args_preview["action"], "type");
    assert_eq!(args_preview["textLength"], secret.chars().count());
    assert_eq!(args_preview["textMask"], "ali…com");
    assert!(!args_preview.to_string().contains(secret));
    assert_eq!(permission["toolName"], "Computer");
    assert_eq!(permission["risk"], "high");
    let reason = permission["reason"].as_str().unwrap();
    assert!(reason.contains("action=type"));
    assert!(reason.contains("textLength=17"));
    assert!(!reason.contains(secret));
    assert!(
        fake.requests().is_empty(),
        "executor must wait for approval"
    );

    handle_request(
        state.clone(),
        "permissions.resolve",
        json!({
            "requestId": permission["requestId"],
            "decision": "allow-once"
        }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let result = task.await.unwrap().unwrap();
    assert_eq!(result["ok"], true, "{result}");
    let text = result["content"]["text"].as_str().unwrap();
    assert!(text.contains("action=type"));
    assert!(text.contains("textLength=17"));
    assert!(text.contains("textMask=\"ali…com\""));
    assert!(text.contains("result=ok"));
    assert!(text.contains("durationMs="));
    assert!(!result.to_string().contains(secret));
    assert_eq!(fake.requests().len(), 1);

    let st = state.lock().await;
    let payload: String = st
        .db
        .conn()
        .query_row(
            "SELECT payload_json FROM audit_log WHERE kind = 'tool_execute' ORDER BY id DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let audit: Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(audit["computer"]["action"], "type");
    assert_eq!(audit["computer"]["textLength"], 17);
    assert_eq!(audit["computer"]["textMask"], "ali…com");
    assert!(!payload.contains(secret));
}

#[tokio::test]
async fn computer_emergency_stop_disables_and_appends_system_notice() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let session =
        sessions::create_session(&state.lock().await.db, None, None, None, None, None).unwrap();
    enable_computer_use(&state).await;
    let stopped = handle_request(
        state.clone(),
        "computer.emergencyStop",
        json!({ "sessionIds": [session.id] }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(stopped["ok"], true);
    assert_eq!(stopped["disabled"], true);
    assert_eq!(stopped["messages"].as_array().unwrap().len(), 1);
    let settings = handle_request(
        state.clone(),
        "settings.get",
        json!({}),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(settings["computerUse"]["enabled"], false);
    assert_eq!(settings["computerUse"]["emergencyStopShortcut"], true);
    assert_eq!(settings["computerUse"]["liveView"], false);
    assert_eq!(settings["computerUse"]["overlay"], true);

    let detail = handle_request(
        state.clone(),
        "session.get",
        json!({ "id": session.id }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let messages = detail["session"]["messages"].as_array().unwrap();
    let notice = messages
        .iter()
        .find(|message| message["role"] == "system")
        .expect("system notice appended");
    assert_eq!(notice["content"], "计算机使用已被急停");

    let (tx, _rx) = mpsc::unbounded_channel();
    let rejected = handle_request(
        state.clone(),
        "tools.execute",
        computer_params(
            &session.id,
            "call-after-stop",
            json!({"action": "wait", "ms": 1}),
        ),
        tx,
    )
    .await
    .unwrap();
    assert_eq!(rejected["ok"], false);
    assert_eq!(rejected["errorCode"], "CAPABILITY_UNAVAILABLE");
}
