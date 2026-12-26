//! Self-contained read-only HTML for session exports and share links.

use anyhow::Result;
use serde_json::{json, Value};

use crate::artifacts;
use crate::db::{ms_to_ts, Database};
use crate::session_export::{
    export_file_json, export_session, shared_transcript, ExportFile, SharedMessage,
    SharedTranscript,
};
use crate::session_states::context::ContextSummary;
use crate::session_states::{self, ResourceSummary, StateList, StateNode};
use crate::sessions;
use crate::shares::ShareRecord;

const SHARE_PAGE_CSS: &str = r#"
:root { color-scheme: dark light; --bg: #0f1115; --panel: #171a21; --text: #e6e8ee; --muted: #9aa3b2; --line: #2a2f3a; --accent: #6ea8fe; --code: #0b0d12; }
@media (prefers-color-scheme: light) { :root { --bg: #f6f7fb; --panel: #ffffff; --text: #1c2030; --muted: #5d6578; --line: #dfe3ec; --accent: #2457c5; --code: #f0f2f7; } }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
.page { max-width: 920px; margin: 0 auto; padding: 28px 20px 48px; }
header.page-head { border-bottom: 1px solid var(--line); padding-bottom: 16px; margin-bottom: 22px; }
h1 { margin: 0 0 6px; font-size: 24px; line-height: 1.25; }
h2 { margin: 26px 0 10px; font-size: 18px; }
h3 { margin: 18px 0 8px; font-size: 14px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
.meta { color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 4px 14px; }
.badge { display: inline-block; border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; font-size: 12px; color: var(--muted); }
.message { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 12px 14px; margin: 12px 0; }
.message-head { display: flex; gap: 10px; align-items: baseline; margin-bottom: 6px; color: var(--muted); font-size: 12px; }
.message-head strong { color: var(--text); font-size: 13px; }
.message p { margin: 8px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.message pre, .tool-output, .code { background: var(--code); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; overflow: auto; font: 13px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre; }
.message code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.tool-call { margin: 10px 0; border: 1px dashed var(--line); border-radius: 8px; padding: 8px 10px; }
.tool-call summary { cursor: pointer; color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; }
.tool-call summary strong { color: var(--text); }
.attachment { display: inline-block; margin: 3px 6px 0 0; border-radius: 6px; background: var(--code); padding: 2px 7px; font-size: 12px; color: var(--muted); }
.artifacts { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.artifacts li { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); padding: 10px 12px; }
.artifacts code { overflow-wrap: anywhere; }
.tree { display: flex; flex-direction: column; gap: 10px; }
.tree-node { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 12px 14px; margin-left: calc(var(--depth, 0) * 18px); position: relative; }
.tree-node.is-current { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
.tree-node.is-incomplete { border-style: dashed; }
.tree-node-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; margin-bottom: 6px; }
.tree-node-title { font-weight: 600; }
.tree-node-layer, .tree-node-time { color: var(--muted); font-size: 12px; }
.kv { color: var(--muted); font-size: 12px; margin: 3px 0; overflow-wrap: anywhere; }
.kv strong { color: var(--text); font-weight: 600; }
.paths { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; color: var(--muted); margin: 3px 0; overflow-wrap: anywhere; }
.empty { color: var(--muted); padding: 20px 0; }
"#;

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn template_json<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "null".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

fn html_shell(title: &str, body: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\" />\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n<meta name=\"referrer\" content=\"no-referrer\" />\n<title>{}</title>\n<style>{}</style>\n</head>\n<body>\n<div class=\"page\">\n{}\n</div>\n</body>\n</html>\n",
        escape_html(title),
        SHARE_PAGE_CSS,
        body
    )
}

fn render_markup(text: &str) -> String {
    let mut out = String::new();
    let mut code: Option<String> = None;
    let mut code_text = String::new();
    let mut paragraph: Vec<String> = Vec::new();

    let flush_paragraph = |paragraph: &mut Vec<String>, out: &mut String| {
        if paragraph.is_empty() {
            return;
        }
        let lines = paragraph
            .drain(..)
            .map(|line| escape_html(&line))
            .collect::<Vec<_>>()
            .join("<br>");
        out.push_str("<p>");
        out.push_str(&lines);
        out.push_str("</p>");
    };

    for line in text.lines() {
        if let Some(stripped) = line.trim_start().strip_prefix("```") {
            if code.is_some() {
                let lang = code.take().unwrap_or_default();
                let class_attr = if lang.is_empty() {
                    String::new()
                } else {
                    format!(" class=\"language-{}\"", escape_html(&lang))
                };
                out.push_str("<pre class=\"code\"><code");
                out.push_str(&class_attr);
                out.push('>');
                out.push_str(&escape_html(&code_text));
                out.push_str("</code></pre>");
                code_text.clear();
            } else {
                flush_paragraph(&mut paragraph, &mut out);
                let lang = stripped
                    .trim()
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .chars()
                    .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '+'))
                    .collect::<String>();
                code = Some(lang);
                code_text.clear();
            }
            continue;
        }
        if code.is_some() {
            code_text.push_str(line);
            code_text.push('\n');
        } else if line.trim().is_empty() {
            flush_paragraph(&mut paragraph, &mut out);
        } else {
            paragraph.push(line.to_string());
        }
    }
    flush_paragraph(&mut paragraph, &mut out);
    if code.is_some() {
        let lang = code.unwrap_or_default();
        let class_attr = if lang.is_empty() {
            String::new()
        } else {
            format!(" class=\"language-{}\"", escape_html(&lang))
        };
        out.push_str("<pre class=\"code\"><code");
        out.push_str(&class_attr);
        out.push('>');
        out.push_str(&escape_html(&code_text));
        out.push_str("</code></pre>");
    }
    if out.is_empty() {
        out.push_str("<p>—</p>");
    }
    out
}

fn role_label(role: &str) -> &'static str {
    match role {
        "user" => "User",
        "assistant" => "Assistant",
        "tool" => "Tool call",
        _ => "Message",
    }
}

fn render_shared_message(message: &SharedMessage) -> String {
    let mut out = String::new();
    if message.role == "tool" {
        let name = message.tool_name.as_deref().unwrap_or("tool");
        let status = message.tool_status.as_deref().unwrap_or("completed");
        let duration = message
            .tool_duration_ms
            .map(|ms| format!(" · {ms} ms"))
            .unwrap_or_default();
        let error = if message.is_error == Some(true) {
            " · error"
        } else {
            ""
        };
        out.push_str("<details class=\"tool-call\">");
        out.push_str(&format!(
            "<summary><strong>{}</strong><span>{}</span><span>{}{}</span></summary>",
            escape_html(name),
            escape_html(status),
            escape_html(&duration),
            error
        ));
        if !message.content.trim().is_empty() {
            out.push_str(&format!(
                "<pre class=\"tool-output\">{}</pre>",
                escape_html(&message.content)
            ));
        }
        out.push_str("</details>");
        return out;
    }
    out.push_str(&format!(
        "<article class=\"message role-{}\">",
        escape_html(&message.role)
    ));
    out.push_str("<div class=\"message-head\"><strong>");
    out.push_str(role_label(&message.role));
    out.push_str("</strong><span>");
    out.push_str(&escape_html(&message.created_at));
    out.push_str("</span>");
    if let Some(model) = message
        .model_id
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        out.push_str("<span>");
        if let Some(provider) = message
            .provider_id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            out.push_str(&escape_html(provider));
            out.push('/');
        }
        out.push_str(&escape_html(model));
        out.push_str("</span>");
    }
    out.push_str("</div>");
    out.push_str(&render_markup(&message.content));
    for attachment in &message.attachments {
        out.push_str(&format!(
            "<span class=\"attachment\">{} · {}</span>",
            escape_html(&attachment.kind),
            escape_html(&attachment.name)
        ));
    }
    out.push_str("</article>");
    out
}

fn transcript_html(transcript: &SharedTranscript, exported_at: &str) -> String {
    let mut body = String::new();
    body.push_str("<header class=\"page-head\"><h1>");
    body.push_str(&escape_html(transcript.title.trim()));
    body.push_str(
        "</h1><div class=\"meta\"><span class=\"badge\">Read-only shared transcript</span>",
    );
    body.push_str(&format!(
        "<span>Created {}</span><span>Updated {}</span><span>Exported {}</span></div></header>",
        escape_html(&transcript.created_at),
        escape_html(&transcript.updated_at),
        escape_html(exported_at)
    ));
    if transcript.messages.is_empty() {
        body.push_str("<p class=\"empty\">No messages in this session.</p>");
    } else {
        for message in &transcript.messages {
            body.push_str(&render_shared_message(message));
        }
    }
    body.push_str(&format!(
        "<template id=\"transcript-data\">{}</template>",
        template_json(transcript)
    ));
    html_shell(&transcript.title, &body)
}

fn edge_label(edge_kind: &str) -> &'static str {
    match edge_kind {
        "root" => "Initial state",
        "resources" => "Directory changed",
        _ => "Context update",
    }
}

fn render_state_node(node: &StateNode, current_id: Option<&str>) -> String {
    let is_current = current_id == Some(node.id.as_str());
    let incomplete = node.capture_status == "incomplete";
    let mut out = String::new();
    out.push_str(&format!(
        "<article class=\"tree-node{} {}\" data-state-id=\"{}\" style=\"--depth: {}\">",
        if is_current { " is-current" } else { "" },
        if incomplete { "is-incomplete" } else { "" },
        escape_html(&node.id),
        node.resource_depth.max(0)
    ));
    out.push_str("<div class=\"tree-node-head\"><span class=\"tree-node-title\">");
    out.push_str(edge_label(&node.edge_kind));
    out.push_str("</span>");
    if is_current {
        out.push_str("<span class=\"badge\">Current</span>");
    }
    if incomplete {
        out.push_str("<span class=\"badge\">Incomplete capture</span>");
    }
    out.push_str(&format!(
        "<span class=\"tree-node-layer\">Layer {}</span><span class=\"tree-node-time\">{}</span></div>",
        node.resource_depth,
        escape_html(&node.created_at)
    ));
    out.push_str(&format!(
        "<div class=\"kv\"><strong>Transition:</strong> {}</div>",
        escape_html(&node.summary.transition_kind)
    ));
    if let Some(error) = node.summary.capture_error.as_deref() {
        out.push_str(&format!(
            "<div class=\"kv\"><strong>Capture error:</strong> {}</div>",
            escape_html(error)
        ));
    }
    render_context_summary(&mut out, &node.summary.context);
    render_resource_summary(&mut out, &node.summary.resource);
    if let Some(origin) = node.summary.origin.as_ref() {
        out.push_str(&format!(
            "<div class=\"kv\"><strong>Origin:</strong> fork from {} / {}</div>",
            escape_html(&origin.session_id),
            escape_html(&origin.state_id)
        ));
    }
    out.push_str("</article>");
    out
}

fn render_context_summary(out: &mut String, context: &ContextSummary) {
    out.push_str(&format!(
        "<div class=\"kv\"><strong>Context:</strong> {} messages · {} compactions",
        context.message_count, context.compaction_count
    ));
    if context.message_delta != 0 {
        out.push_str(&format!(
            " ({}{} messages)",
            if context.message_delta > 0 { "+" } else { "" },
            context.message_delta
        ));
    }
    out.push_str("</div>");
    if let Some(text) = context.last_user_preview.as_deref() {
        out.push_str(&format!(
            "<div class=\"kv\"><strong>Last user:</strong> {}</div>",
            escape_html(text)
        ));
    }
    if let Some(text) = context.last_assistant_preview.as_deref() {
        out.push_str(&format!(
            "<div class=\"kv\"><strong>Last assistant:</strong> {}</div>",
            escape_html(text)
        ));
    }
    let model = [context.provider_id.as_deref(), context.model_id.as_deref()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("/");
    if !model.is_empty() {
        out.push_str(&format!(
            "<div class=\"kv\"><strong>Model:</strong> {}</div>",
            escape_html(&model)
        ));
    }
}

fn render_resource_summary(out: &mut String, resource: &ResourceSummary) {
    out.push_str(&format!(
        "<div class=\"kv\"><strong>Directory:</strong> {}</div>",
        if resource.changed {
            format!(
                "changed · +{} / ~{} / −{}",
                resource.delta.added_count,
                resource.delta.modified_count,
                resource.delta.deleted_count
            )
        } else {
            "unchanged".to_string()
        }
    ));
    for (label, paths) in [
        ("Added", &resource.delta.added),
        ("Modified", &resource.delta.modified),
        ("Deleted", &resource.delta.deleted),
    ] {
        if !paths.is_empty() {
            out.push_str(&format!(
                "<div class=\"paths\">{}: {}</div>",
                label,
                escape_html(&paths.join(", "))
            ));
        }
    }
    if resource.delta.truncated {
        out.push_str("<div class=\"kv\">Some changed paths are hidden.</div>");
    }
    if resource.unmanaged.ignored_count > 0 {
        out.push_str(&format!(
            "<div class=\"kv\">Ignored entries: {}</div>",
            resource.unmanaged.ignored_count
        ));
    }
    if !resource.unmanaged.submodules.is_empty() {
        out.push_str(&format!(
            "<div class=\"kv\">Submodules excluded: {}</div>",
            resource.unmanaged.submodules.len()
        ));
    }
    if !resource.unmanaged.lfs_pointers.is_empty() {
        out.push_str(&format!(
            "<div class=\"kv\">LFS pointers excluded: {}</div>",
            resource.unmanaged.lfs_pointers.len()
        ));
    }
    if resource.unmanaged.git_metadata {
        out.push_str("<div class=\"kv\">.git metadata is excluded from the snapshot.</div>");
    }
    for provider in &resource.providers {
        out.push_str(&format!(
            "<div class=\"kv\"><strong>Provider · {}:</strong> {}{}</div>",
            escape_html(&provider.title),
            escape_html(&provider.status),
            provider
                .error
                .as_deref()
                .map(|error| format!(" · {}", escape_html(error)))
                .unwrap_or_default()
        ));
    }
}

fn state_tree_body(title: &str, list: &StateList, exported_at: &str) -> String {
    let mut body = String::new();
    body.push_str("<header class=\"page-head\"><h1>");
    body.push_str(&escape_html(title.trim()));
    body.push_str("</h1><div class=\"meta\"><span class=\"badge\">Read-only state tree</span>");
    body.push_str(&format!(
        "<span>{} states</span><span>Exported {}</span></div></header>",
        list.states.len(),
        escape_html(exported_at)
    ));
    if list.truncated {
        body.push_str("<div class=\"kv\">Older states are hidden.</div>");
    }
    if list.states.is_empty() {
        body.push_str("<p class=\"empty\">No states have been recorded for this session yet.</p>");
    } else {
        body.push_str("<section class=\"tree\">");
        for node in &list.states {
            body.push_str(&render_state_node(node, list.current_state_id.as_deref()));
        }
        body.push_str("</section>");
    }
    body.push_str(&format!(
        "<template id=\"state-tree-data\">{}</template>",
        template_json(list)
    ));
    html_shell(title, &body)
}

fn state_tree_export_file(db: &Database, session_id: &str) -> Result<Option<ExportFile>> {
    let Some(summary) = sessions::session_summary(db, session_id)? else {
        return Ok(None);
    };
    let Some(list) = session_states::list(db, session_id)? else {
        return Ok(None);
    };
    let exported_at = ms_to_ts(crate::db::now_ms());
    let html = state_tree_body(&summary.title, &list, &exported_at);
    Ok(Some(ExportFile {
        format: "html".into(),
        filename: safe_export_filename(&summary.title, "html"),
        mime_type: "text/html; charset=utf-8".into(),
        text: html,
    }))
}

fn safe_export_filename(title: &str, extension: &str) -> String {
    let mut name = String::new();
    for ch in title.chars() {
        if name.chars().count() >= 60 {
            break;
        }
        if ch.is_control() || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            name.push('-');
        } else if !ch.is_whitespace() {
            name.push(ch);
        } else if !name.ends_with('-') {
            name.push('-');
        }
    }
    let name = name.trim_matches('-');
    let base = if name.is_empty() { "session" } else { name };
    format!("{base}.{extension}")
}

/// Export the session's state tree as one self-contained, offline HTML file.
pub fn export_state_tree(db: &Database, session_id: &str) -> Result<Option<Value>> {
    Ok(state_tree_export_file(db, session_id)?.map(|file| export_file_json(&file)))
}

fn artifact_title(db: &Database, session_id: &str) -> Result<Option<String>> {
    Ok(sessions::session_summary(db, session_id)?.map(|summary| summary.title))
}

fn artifacts_html(
    title: &str,
    session_id: &str,
    items: &[artifacts::Artifact],
    exported_at: &str,
) -> String {
    let mut body = String::new();
    body.push_str("<header class=\"page-head\"><h1>");
    body.push_str(&escape_html(title.trim()));
    body.push_str(
        "</h1><div class=\"meta\"><span class=\"badge\">Read-only shared artifacts</span>",
    );
    body.push_str(&format!(
        "<span>Exported {}</span></div></header>",
        escape_html(exported_at)
    ));
    if items.is_empty() {
        body.push_str("<p class=\"empty\">No artifacts were recorded for this session.</p>");
    } else {
        body.push_str("<ul class=\"artifacts\">");
        for item in items {
            body.push_str("<li><code>");
            body.push_str(&escape_html(&item.path));
            body.push_str("</code><div class=\"kv\">");
            body.push_str(&escape_html(&item.op));
            body.push_str(" · ");
            body.push_str(&escape_html(&item.updated_at));
            body.push_str("</div></li>");
        }
        body.push_str("</ul>");
    }
    body.push_str(&format!(
        "<template id=\"artifact-data\">{}</template>",
        template_json(&json!({
            "sessionId": session_id,
            "title": title,
            "artifacts": items,
        }))
    ));
    html_shell(title, &body)
}

pub struct SharePage {
    pub title: String,
    pub html: String,
}

/// Render the read-only page for one already validated, visited share row.
pub fn render_share_page(db: &Database, share: &ShareRecord) -> Result<Option<SharePage>> {
    let exported_at = ms_to_ts(crate::db::now_ms());
    match share.scope.as_str() {
        "transcript" => {
            let Some(transcript) = shared_transcript(db, &share.session_id)? else {
                return Ok(None);
            };
            let title = transcript.title.clone();
            let html = transcript_html(&transcript, &exported_at);
            Ok(Some(SharePage { title, html }))
        }
        "stateTree" => {
            let Some(summary) = sessions::session_summary(db, &share.session_id)? else {
                return Ok(None);
            };
            let Some(mut list) = session_states::list(db, &share.session_id)? else {
                return Ok(None);
            };
            list.switch_guard.can_switch = false;
            let html = state_tree_body(&summary.title, &list, &exported_at);
            Ok(Some(SharePage {
                title: summary.title,
                html,
            }))
        }
        "artifact" => {
            let Some(title) = artifact_title(db, &share.session_id)? else {
                return Ok(None);
            };
            let items = artifacts::list(db, Some(&share.session_id), 500)?;
            let html = artifacts_html(&title, &share.session_id, &items, &exported_at);
            Ok(Some(SharePage { title, html }))
        }
        _ => Ok(None),
    }
}

/// Sanitized read-only JSON data for `/share/<token>/api/*`.
pub fn share_view_payload(db: &Database, share: &ShareRecord) -> Result<Option<Value>> {
    let Some(summary) = sessions::session_summary(db, &share.session_id)? else {
        return Ok(None);
    };
    let data = match share.scope.as_str() {
        "transcript" => {
            let Some(transcript) = shared_transcript(db, &share.session_id)? else {
                return Ok(None);
            };
            serde_json::to_value(transcript)?
        }
        "stateTree" => {
            let Some(mut list) = session_states::list(db, &share.session_id)? else {
                return Ok(None);
            };
            list.switch_guard.can_switch = false;
            let text = serde_json::to_value(list)?;
            let mut value = text;
            if let Some(guard) = value.get_mut("switchGuard").and_then(Value::as_object_mut) {
                guard.insert("canSwitch".into(), json!(false));
                guard.insert("readOnlyReason".into(), json!("shared"));
            }
            value
        }
        "artifact" => {
            let items = artifacts::list(db, Some(&share.session_id), 500)?;
            json!({
                "sessionId": share.session_id,
                "title": summary.title,
                "artifacts": items,
            })
        }
        _ => return Ok(None),
    };
    Ok(Some(json!({
        "share": share,
        "title": summary.title,
        "scope": share.scope,
        "data": data,
    })))
}

// Re-export for the RPC module without exposing internal helpers.
pub fn session_export_file(db: &Database, session_id: &str, format: &str) -> Result<Option<Value>> {
    Ok(export_session(db, session_id, format)?.map(|file| export_file_json(&file)))
}

#[cfg(test)]
mod tests;
