use super::*;
use crate::browser::{
    BrowserExecutor, BrowserExecutorError, BrowserExecutorFuture, BrowserRequest,
};
use std::sync::Mutex as StdMutex;

struct FakeBrowserExecutor {
    requests: StdMutex<Vec<(String, BrowserRequest)>>,
}

impl FakeBrowserExecutor {
    fn new() -> Self {
        Self {
            requests: StdMutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<(String, BrowserRequest)> {
        self.requests.lock().unwrap().clone()
    }
}

impl BrowserExecutor for FakeBrowserExecutor {
    fn execute<'a>(
        &'a self,
        sandbox_id: &'a str,
        request: &'a BrowserRequest,
    ) -> BrowserExecutorFuture<'a> {
        Box::pin(async move {
            self.requests
                .lock()
                .unwrap()
                .push((sandbox_id.to_string(), request.clone()));
            match request {
                BrowserRequest::Screenshot => Ok(json!({
                    "data": "aGVsbG8=",
                    "mimeType": "image/jpeg",
                    "url": "https://example.com/",
                    "title": "Example",
                })),
                BrowserRequest::Navigate { url } => Ok(json!({ "url": url, "title": "Example" })),
                BrowserRequest::ReadPage { .. } => Ok(json!({
                    "content": format!("{}secret-page-text", "x".repeat(25_000)),
                    "url": "https://example.com/long",
                    "title": "Long",
                })),
                _ => Ok(json!({ "url": "https://example.com/", "title": "Example" })),
            }
        })
    }
}

struct FailingBrowserExecutor;

impl BrowserExecutor for FailingBrowserExecutor {
    fn execute<'a>(
        &'a self,
        _sandbox_id: &'a str,
        _request: &'a BrowserRequest,
    ) -> BrowserExecutorFuture<'a> {
        Box::pin(async move {
            Err(BrowserExecutorError {
                code: "TOOL_FAILED".into(),
                message: "browser window could not open".into(),
            })
        })
    }
}

fn browser_params(session_id: &str, tool_call_id: &str, args: Value) -> Value {
    json!({
        "sessionId": session_id,
        "toolCallId": tool_call_id,
        "toolName": "Browser",
        "args": args,
        "mode": "agent",
        "timeoutMs": 5000,
    })
}

fn write_params(session_id: &str, tool_call_id: &str, args: Value) -> Value {
    json!({
        "sessionId": session_id,
        "toolCallId": tool_call_id,
        "toolName": "Write",
        "args": args,
        "mode": "agent",
    })
}

async fn sandbox_session(
    state: &Arc<Mutex<AppState>>,
    name: &str,
    extra: Value,
) -> (String, String, String) {
    let created = handle_request(
        state.clone(),
        "sandbox.create",
        json!({ "name": name }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let sandbox_id = created["sandbox"]["id"].as_str().unwrap().to_string();
    let mut open_params = json!({ "sandboxId": sandbox_id });
    if let (Some(destination), Some(extra)) = (open_params.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            destination.insert(key.clone(), value.clone());
        }
    }
    let opened = handle_request(
        state.clone(),
        "sandbox.openSession",
        open_params,
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let session_id = opened["session"]["id"].as_str().unwrap().to_string();
    assert_eq!(opened["session"]["sandboxId"], sandbox_id);
    let root = created["sandbox"]["rootPath"].as_str().unwrap().to_string();
    (sandbox_id, session_id, root)
}

#[tokio::test]
async fn sandbox_rpc_binds_workspace_root_and_keeps_project_sessions_separate() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let (sandbox_id, session_id, root) =
        sandbox_session(&state, "RPC sandbox", json!({"permissionMode": "auto"})).await;

    let listed = handle_request(
        state.clone(),
        "sandbox.list",
        json!({}),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(listed["sandboxes"][0]["id"], sandbox_id);

    let resolved = {
        let st = state.lock().await;
        resolve_tool_workspace(&st, &session_id).unwrap().unwrap()
    };
    assert_eq!(
        std::fs::canonicalize(&resolved).unwrap(),
        std::fs::canonicalize(&root).unwrap()
    );

    let write = handle_request(
        state.clone(),
        "tools.execute",
        write_params(
            &session_id,
            "write-in-sandbox",
            json!({
                "path": "inside.txt",
                "content": "inside\n"
            }),
        ),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(write["ok"], true, "{write}");
    assert_eq!(
        std::fs::read_to_string(Path::new(&root).join("inside.txt")).unwrap(),
        "inside\n"
    );

    let reset = handle_request(
        state.clone(),
        "sandbox.reset",
        json!({ "sandboxId": sandbox_id }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap_err();
    assert_eq!(
        reset.data.unwrap()["errorCode"],
        "SANDBOX_CONFIRMATION_REQUIRED"
    );

    let reset = handle_request(
        state.clone(),
        "sandbox.reset",
        json!({ "sandboxId": sandbox_id, "confirmed": true }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(reset["sandbox"]["id"], sandbox_id);
    assert!(!Path::new(&root).join("inside.txt").exists());

    handle_request(
        state.clone(),
        "sandbox.archive",
        json!({ "sandboxId": sandbox_id }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let open = handle_request(
        state.clone(),
        "sandbox.openSession",
        json!({ "sandboxId": sandbox_id }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap_err();
    assert_eq!(open.data.unwrap()["errorCode"], "SANDBOX_ARCHIVED");
    let location = handle_request(
        state.clone(),
        "sandbox.location",
        json!({ "sessionId": session_id }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::canonicalize(location["path"].as_str().unwrap()).unwrap(),
        std::fs::canonicalize(&root).unwrap()
    );
}

#[tokio::test]
async fn browser_tool_is_unavailable_without_a_sandbox_and_does_not_touch_executor() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let fake = Arc::new(FakeBrowserExecutor::new());
    state.lock().await.browser_executor = Some(fake.clone());
    let session =
        sessions::create_session(&state.lock().await.db, None, None, None, None, None).unwrap();
    let result = handle_request(
        state.clone(),
        "tools.execute",
        browser_params(
            &session.id,
            "browser-no-sandbox",
            json!({"action": "screenshot"}),
        ),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], false);
    assert_eq!(result["errorCode"], "CAPABILITY_UNAVAILABLE");
    assert!(fake.requests().is_empty());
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
    assert_eq!(audit["browser"]["action"], "screenshot");
    assert_eq!(audit["browser"]["errorCode"], "CAPABILITY_UNAVAILABLE");
}

#[tokio::test]
async fn browser_screenshot_and_navigate_auto_allow_and_read_page_is_bounded() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let fake = Arc::new(FakeBrowserExecutor::new());
    state.lock().await.browser_executor = Some(fake.clone());
    let (sandbox_id, session_id, _root) = sandbox_session(&state, "Browser", json!({})).await;

    let shot = handle_request(
        state.clone(),
        "tools.execute",
        browser_params(&session_id, "browser-shot", json!({"action": "screenshot"})),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(shot["ok"], true, "{shot}");
    assert_eq!(shot["content"]["images"][0]["mimeType"], "image/jpeg");
    assert_eq!(shot["content"]["images"][0]["data"], "aGVsbG8=");
    assert!(shot["content"]["text"]
        .as_str()
        .unwrap()
        .contains("action=screenshot"));

    let nav = handle_request(
        state.clone(),
        "tools.execute",
        browser_params(
            &session_id,
            "browser-nav",
            json!({"action": "navigate", "url": "https://example.com/a"}),
        ),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(nav["ok"], true, "{nav}");
    assert_eq!(nav["content"]["url"], "https://example.com/a");

    let page = handle_request(
        state.clone(),
        "tools.execute",
        browser_params(
            &session_id,
            "browser-read",
            json!({"action": "read_page", "format": "text"}),
        ),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(page["ok"], true, "{page}");
    assert_eq!(page["content"]["truncated"], true);
    let content = page["content"]["content"].as_str().unwrap();
    assert!(content.len() <= crate::browser::MAX_READ_PAGE_BYTES);
    assert!(content.contains("[truncated]"));

    let requests = fake.requests();
    assert_eq!(requests.len(), 3);
    assert!(requests.iter().all(|(id, _)| id == &sandbox_id));
    assert_eq!(requests[0].1, BrowserRequest::Screenshot);
    assert_eq!(
        requests[1].1,
        BrowserRequest::Navigate {
            url: "https://example.com/a".into()
        }
    );
    assert_eq!(
        requests[2].1,
        BrowserRequest::ReadPage {
            format: "text".into()
        }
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
    assert_eq!(audit["browser"]["action"], "read_page");
    assert_eq!(audit["browser"]["ok"], true);
    assert!(!payload.contains("secret-page-text"));
}

#[tokio::test]
async fn browser_click_type_key_require_approval_and_type_text_is_masked() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    let fake = Arc::new(FakeBrowserExecutor::new());
    state.lock().await.browser_executor = Some(fake.clone());
    let (_sandbox_id, session_id, _root) = sandbox_session(&state, "Approval", json!({})).await;

    let secret = "alice@example.com";
    let (tx, mut rx) = mpsc::unbounded_channel();
    let task = tokio::spawn(handle_request(
        state.clone(),
        "tools.execute",
        browser_params(
            &session_id,
            "browser-type",
            json!({"action": "type", "selector": "#email", "text": secret}),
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
    assert_eq!(permission["toolName"], "Browser");
    assert_eq!(permission["risk"], "medium");
    let preview = &permission["argsPreview"];
    assert_eq!(preview["action"], "type");
    assert_eq!(preview["textLength"], secret.chars().count());
    assert_eq!(preview["textMask"], "ali…com");
    assert!(!preview.to_string().contains(secret));
    let reason = permission["reason"].as_str().unwrap();
    assert!(reason.contains("action=type"));
    assert!(!reason.contains(secret));
    assert!(fake.requests().is_empty(), "approval must gate execution");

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
    assert!(!result.to_string().contains(secret));
    assert_eq!(
        fake.requests()[0].1,
        BrowserRequest::Type {
            selector: "#email".into(),
            text: secret.into()
        }
    );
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
    assert_eq!(audit["browser"]["action"], "type");
    assert_eq!(audit["browser"]["textMask"], "ali…com");
    assert!(!payload.contains(secret));
}

#[tokio::test]
async fn browser_executor_failure_is_reported_with_audit_summary() {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let state = Arc::new(Mutex::new(app_state));
    state.lock().await.browser_executor = Some(Arc::new(FailingBrowserExecutor));
    let (_sandbox_id, session_id, _root) = sandbox_session(&state, "Failure", json!({})).await;
    let result = handle_request(
        state.clone(),
        "tools.execute",
        browser_params(&session_id, "browser-fail", json!({"action": "back"})),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], false);
    assert_eq!(result["errorCode"], "TOOL_FAILED");
    let text = result["content"]["text"].as_str().unwrap();
    assert!(text.contains("action=back"));
    assert!(text.contains("result=failed"));
    assert!(text.contains("code=TOOL_FAILED"));
    assert!(text.contains("durationMs="));
}
