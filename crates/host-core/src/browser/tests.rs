use super::*;

#[test]
fn parses_every_action_and_rejects_extra_arguments() {
    assert_eq!(
        parse_browser_args(&json!({"action":"navigate","url":"https://example.com/a"})).unwrap(),
        BrowserRequest::Navigate {
            url: "https://example.com/a".into()
        }
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"back"})).unwrap(),
        BrowserRequest::Back
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"forward"})).unwrap(),
        BrowserRequest::Forward
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"reload"})).unwrap(),
        BrowserRequest::Reload
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"screenshot"})).unwrap(),
        BrowserRequest::Screenshot
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"click","selector":"button.save"})).unwrap(),
        BrowserRequest::Click {
            selector: Some("button.save".into()),
            text: None
        }
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"click","text":"Sign in"})).unwrap(),
        BrowserRequest::Click {
            selector: None,
            text: Some("Sign in".into())
        }
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"type","selector":"#q","text":"hello"})).unwrap(),
        BrowserRequest::Type {
            selector: "#q".into(),
            text: "hello".into()
        }
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"key","combo":"Ctrl+Shift+S"})).unwrap(),
        BrowserRequest::Key {
            combo: "ctrl+shift+s".into()
        }
    );
    assert_eq!(
        parse_browser_args(&json!({"action":"read_page","format":"links"})).unwrap(),
        BrowserRequest::ReadPage {
            format: "links".into()
        }
    );
    assert!(parse_browser_args(&json!({"action":"back","url":"x"})).is_err());
    assert!(parse_browser_args(&json!({"action":"navigate","url":"javascript:alert(1)"})).is_err());
    assert!(parse_browser_args(&json!({"action":"click"})).is_err());
    assert!(parse_browser_args(&json!({"action":"click","selector":"a","text":"b"})).is_err());
    assert!(parse_browser_args(&json!({"action":"type","selector":"#q","text":""})).is_err());
    assert!(parse_browser_args(&json!({"action":"key","combo":"ctrl+shift"})).is_err());
    assert!(parse_browser_args(&json!({"action":"read_page","format":"html"})).is_err());
}

#[test]
fn masks_typed_text_in_previews_and_audits() {
    let args = json!({"action":"type","selector":"#password","text":"super-secret-value"});
    let preview = permission_preview(&args);
    assert_eq!(preview["action"], "type");
    assert_eq!(preview["textLength"], 18);
    assert_eq!(preview["textMask"], "sup…lue");
    assert!(preview.get("text").is_none());
    let audit = audit_fields(&args, true, 7, None);
    assert_eq!(audit["action"], "type");
    assert_eq!(audit["textMask"], "sup…lue");
    assert!(audit.to_string().find("super-secret-value").is_none());
    let text = audit_text_for_args(&args, true, 7, None);
    assert!(!text.contains("super-secret-value"));
    assert!(text.contains("textLength=18"));
}

#[test]
fn tool_definition_advertises_medium_risk_and_every_action() {
    let defs = crate::tools::builtin_tool_defs();
    let browser = defs
        .as_array()
        .unwrap()
        .iter()
        .find(|def| def["name"] == "Browser")
        .expect("Browser definition present");
    assert_eq!(browser["risk"], "medium");
    for action in KNOWN_ACTIONS {
        assert!(
            browser["parameters"]["properties"]["action"]["enum"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value == action),
            "missing action {action}"
        );
    }
}

#[test]
fn permission_classification_is_auto_only_for_safe_actions() {
    for action in [
        "navigate",
        "back",
        "forward",
        "reload",
        "screenshot",
        "read_page",
    ] {
        let mut args = json!({"action": action});
        if action == "navigate" {
            args["url"] = json!("https://example.com");
        }
        if action == "read_page" {
            args["format"] = json!("text");
        }
        assert!(
            parse_browser_args(&args).unwrap().is_auto_allowed(),
            "{action}"
        );
    }
    for args in [
        json!({"action":"click","selector":"#go"}),
        json!({"action":"type","selector":"#q","text":"x"}),
        json!({"action":"key","combo":"Enter"}),
    ] {
        assert!(!parse_browser_args(&args).unwrap().is_auto_allowed());
    }
}

#[test]
fn truncates_page_content_to_twenty_kilobytes_at_utf8_boundaries() {
    let text = "a".repeat(MAX_READ_PAGE_BYTES + 500);
    let (cut, truncated) = truncate_page_content(&text);
    assert!(truncated);
    assert!(cut.len() <= MAX_READ_PAGE_BYTES);
    assert!(cut.ends_with("[truncated]"));

    let cjk = "中".repeat(MAX_READ_PAGE_BYTES);
    let (cut, truncated) = truncate_page_content(&cjk);
    assert!(truncated);
    assert!(cut.len() <= MAX_READ_PAGE_BYTES);
    assert!(cut.ends_with("[truncated]"));
    assert!(std::str::from_utf8(cut.as_bytes()).is_ok());

    let small = "short";
    assert_eq!(truncate_page_content(small), (small.to_string(), false));
}

struct FakeExecutor {
    seen: std::sync::Mutex<Vec<(String, BrowserRequest)>>,
    result: Result<Value, BrowserExecutorError>,
}

impl BrowserExecutor for FakeExecutor {
    fn execute<'a>(
        &'a self,
        sandbox_id: &'a str,
        request: &'a BrowserRequest,
    ) -> BrowserExecutorFuture<'a> {
        Box::pin(async move {
            self.seen
                .lock()
                .unwrap()
                .push((sandbox_id.to_string(), request.clone()));
            self.result.clone()
        })
    }
}

#[tokio::test]
async fn dispatches_request_and_shapes_image_and_page_results() {
    let screenshot = FakeExecutor {
        seen: std::sync::Mutex::new(Vec::new()),
        result: Ok(json!({"data": "cG5n", "mimeType": "image/png"})),
    };
    let outcome = execute_browser_request(&screenshot, "sb-1", &BrowserRequest::Screenshot).await;
    assert!(outcome.ok);
    assert_eq!(outcome.content["images"][0]["mimeType"], "image/png");
    assert_eq!(screenshot.seen.lock().unwrap()[0].0, "sb-1");

    let page = FakeExecutor {
        seen: std::sync::Mutex::new(Vec::new()),
        result: Ok(json!({"content": "x".repeat(MAX_READ_PAGE_BYTES + 10)})),
    };
    let outcome = execute_browser_request(
        &page,
        "sb-1",
        &BrowserRequest::ReadPage {
            format: "text".into(),
        },
    )
    .await;
    assert!(outcome.ok);
    assert_eq!(outcome.content["truncated"], true);
    assert!(outcome.content["content"].as_str().unwrap().len() <= MAX_READ_PAGE_BYTES);
}
