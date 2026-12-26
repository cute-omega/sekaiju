use super::*;
use crate::session_export::SharedUsage;

fn state_node(id: &str, edge_kind: &str, malicious: bool) -> StateNode {
    let resource = ResourceSummary {
        changed: true,
        delta: crate::session_states::ResourceDelta {
            added: vec!["src/new.rs".into()],
            modified: vec!["README.md".into()],
            deleted: vec![],
            added_count: 1,
            modified_count: 1,
            deleted_count: 0,
            truncated: false,
        },
        ..Default::default()
    };
    StateNode {
        id: id.to_string(),
        parent_id: if edge_kind == "root" {
            None
        } else {
            Some("root".into())
        },
        edge_kind: edge_kind.to_string(),
        resource_depth: if edge_kind == "resources" { 1 } else { 0 },
        capture_status: "complete".into(),
        created_at: "2026-12-27T00:00:00.000Z".into(),
        summary: crate::session_states::StateSummary {
            transition_kind: "user".into(),
            context: ContextSummary {
                message_count: 2,
                compaction_count: 0,
                message_delta: 2,
                compaction_delta: 0,
                last_user_preview: Some(if malicious {
                    "Hi </template><script>alert(1)</script>".into()
                } else {
                    "Hello".into()
                }),
                last_assistant_preview: Some("Done".into()),
                provider_id: Some("openai".into()),
                model_id: Some("gpt-test".into()),
                thinking_level: Some("off".into()),
                mode: Some("agent".into()),
            },
            resource,
            capture_error: None,
            origin: None,
        },
    }
}

#[test]
fn state_tree_export_is_self_contained_readonly_and_escaped() {
    let list = StateList {
        session_id: "s1".into(),
        current_state_id: Some("root".into()),
        states: vec![
            state_node("root", "root", true),
            state_node("child", "resources", false),
        ],
        truncated: false,
        switch_guard: crate::session_states::StateSwitchGuard {
            can_switch: true,
            running: false,
            remote: false,
            read_only_reason: None,
        },
    };
    let html = state_tree_body("My tree", &list, "2026-12-27T01:00:00.000Z");
    assert!(html.starts_with("<!doctype html>"));
    assert!(html.contains("<title>My tree</title>"));
    assert!(html.contains("<style>"));
    assert!(html.contains("Read-only state tree"));
    assert!(html.contains("data-state-id=\"root\""));
    assert!(html.contains("data-state-id=\"child\""));
    assert!(html.contains("Current"));
    assert!(html.contains("Directory changed"));
    assert!(html.contains("+1 / ~1 / −0"));
    assert!(html.contains("src/new.rs"));
    assert!(html.contains("Last user:"));
    assert!(html.contains("&lt;/template&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!html.contains("</template><script>alert(1)</script>"));
    assert!(!html.contains("<button"));
    assert!(!html.contains("data-switch-action"));
    assert!(!html.contains("data-fork-action"));
    assert!(!html.contains("Switch to selected"));
    assert!(html.contains("<template id=\"state-tree-data\">"));
}

#[test]
fn transcript_share_html_renders_code_blocks_and_collapsed_tools() {
    let transcript = SharedTranscript {
        session_id: "s1".into(),
        title: "Shared <transcript>".into(),
        created_at: "2026-12-27T00:00:00.000Z".into(),
        updated_at: "2026-12-27T00:00:02.000Z".into(),
        messages: vec![
            SharedMessage {
                id: "u1".into(),
                role: "user".into(),
                created_at: "2026-12-27T00:00:00.000Z".into(),
                content: "Please check <script>alert(1)</script>".into(),
                provider_id: None,
                model_id: None,
                tool_name: None,
                tool_status: None,
                tool_duration_ms: None,
                is_error: None,
                usage: None,
                attachments: vec![],
            },
            SharedMessage {
                id: "a1".into(),
                role: "assistant".into(),
                created_at: "2026-12-27T00:00:01.000Z".into(),
                content: "Answer:\n\n```rust\nfn main() { println!(\"<hi>\"); }\n```".into(),
                provider_id: Some("openai".into()),
                model_id: Some("gpt-test".into()),
                tool_name: None,
                tool_status: None,
                tool_duration_ms: None,
                is_error: None,
                usage: Some(SharedUsage {
                    input_tokens: Some(10),
                    output_tokens: Some(5),
                    cached_tokens: None,
                    reasoning_tokens: None,
                    total_tokens: Some(15),
                }),
                attachments: vec![],
            },
            SharedMessage {
                id: "t1".into(),
                role: "tool".into(),
                created_at: "2026-12-27T00:00:02.000Z".into(),
                content: "redacted output <tag>".into(),
                provider_id: None,
                model_id: None,
                tool_name: Some("Bash".into()),
                tool_status: Some("completed".into()),
                tool_duration_ms: Some(1500),
                is_error: Some(false),
                usage: None,
                attachments: vec![],
            },
        ],
    };
    let html = transcript_html(&transcript, "2026-12-27T01:00:00.000Z");
    assert!(html.contains("Read-only shared transcript"));
    assert!(html.contains("Shared &lt;transcript&gt;"));
    assert!(html.contains("Please check &lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!html.contains("<script>alert(1)</script>"));
    assert!(html.contains("<pre class=\"code\"><code class=\"language-rust\">"));
    assert!(html.contains("println!(&quot;&lt;hi&gt;&quot;)"));
    assert!(html.contains("<details class=\"tool-call\">"));
    assert!(html.contains(
        "<summary><strong>Bash</strong><span>completed</span><span> · 1500 ms</span></summary>"
    ));
    assert!(html.contains("redacted output &lt;tag&gt;"));
    assert!(html.contains("<template id=\"transcript-data\">"));
    assert!(!html.contains("<button"));
}

#[test]
fn artifact_share_html_lists_metadata_only() {
    let items = vec![crate::artifacts::Artifact {
        session_id: "s1".into(),
        session_title: Some("Session".into()),
        path: "src/main.rs".into(),
        op: "edit".into(),
        updated_at: "2026-12-27T00:00:00.000Z".into(),
    }];
    let html = artifacts_html("Session", "s1", &items, "2026-12-27T01:00:00.000Z");
    assert!(html.contains("Read-only shared artifacts"));
    assert!(html.contains("src/main.rs"));
    assert!(html.contains("edit"));
    assert!(html.contains("<template id=\"artifact-data\">"));
    assert!(!html.contains("<button"));
}
