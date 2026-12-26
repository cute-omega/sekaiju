//! Session export (Markdown / JSON) and transcript sanitization used by
//! read-only share links. System prompt fields and credential-shaped values
//! are removed before anything leaves host-core.

use std::collections::HashMap;
use std::sync::OnceLock;

use anyhow::Result;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::db::{ms_to_ts, now_ms, Database};
use crate::sessions::{self, UiMessage};
use crate::usage;

const MAX_SHARED_TOOL_CHARS: usize = 12_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportFile {
    pub format: String,
    pub filename: String,
    pub mime_type: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedUsage {
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedAttachment {
    pub kind: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedMessage {
    pub id: String,
    pub role: String,
    pub created_at: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<SharedUsage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<SharedAttachment>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedTranscript {
    pub session_id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub messages: Vec<SharedMessage>,
}

#[derive(Debug, Clone, Default)]
pub struct SanitizedMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub tool_name: Option<String>,
    pub tool_status: Option<String>,
    pub tool_duration_ms: Option<i64>,
    pub is_error: Option<bool>,
}

fn redact_pattern<'a>(cell: &'a OnceLock<Option<Regex>>, pattern: &str) -> Option<&'a Regex> {
    cell.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

/// Remove common credential spellings and environment assignments from text
/// before it is exported or shown behind a share link.
pub fn redact_text(input: &str) -> String {
    static BEARER: OnceLock<Option<Regex>> = OnceLock::new();
    static SK: OnceLock<Option<Regex>> = OnceLock::new();
    static ENV: OnceLock<Option<Regex>> = OnceLock::new();
    static KEY_VALUE: OnceLock<Option<Regex>> = OnceLock::new();

    let mut output = input.to_string();
    if let Some(re) = redact_pattern(&BEARER, r"(?i)bearer\s+[A-Za-z0-9._~+/=-]{8,}") {
        output = re.replace_all(&output, "Bearer [redacted]").into_owned();
    }
    if let Some(re) = redact_pattern(&SK, r"\bsk-[A-Za-z0-9_-]{8,}\b") {
        output = re.replace_all(&output, "[redacted]").into_owned();
    }
    if let Some(re) = redact_pattern(
        &ENV,
        r#"(?i)\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)=([^\s"']+)"#,
    ) {
        output = re.replace_all(&output, "$1=[redacted]").into_owned();
    }
    if let Some(re) = redact_pattern(
        &KEY_VALUE,
        r#"(?i)\b(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?[^\s"',}]+"#,
    ) {
        output = re.replace_all(&output, "$1=[redacted]").into_owned();
    }
    output
}

fn sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase().replace('-', "_");
    matches!(
        lower.as_str(),
        "env"
            | "environment"
            | "credentials"
            | "credential"
            | "authorization"
            | "cookie"
            | "set_cookie"
            | "token"
            | "access_token"
            | "refresh_token"
            | "secret"
            | "client_secret"
            | "api_key"
            | "apikey"
            | "password"
            | "passwd"
            | "private_key"
    ) || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.ends_with("_token")
        || (lower.ends_with("token") && !lower.ends_with("tokens"))
}

fn sensitive_metadata_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase().replace('_', "");
    matches!(
        lower.as_str(),
        "modelsystem" | "systemprompt" | "systemmessage"
    )
}

/// Sanitize one JSON projection: drop system-prompt fields, mask sensitive
/// keys, and redact credential patterns inside strings.
pub fn sanitize_json_value(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|key, _| !sensitive_metadata_key(key));
            for (key, entry) in map.iter_mut() {
                if sensitive_key(key) {
                    *entry = Value::String("[redacted]".to_string());
                } else {
                    sanitize_json_value(entry);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                sanitize_json_value(item);
            }
        }
        Value::String(text) => {
            *text = redact_text(text);
        }
        _ => {}
    }
}

fn shared_usage(message: &UiMessage) -> Option<SharedUsage> {
    let usage = message.usage.as_ref()?;
    let cached = usage.cache_read_tokens;
    let total = usage
        .input_tokens
        .saturating_add(usage.output_tokens)
        .saturating_add(cached.unwrap_or(0));
    Some(SharedUsage {
        input_tokens: Some(usage.input_tokens),
        output_tokens: Some(usage.output_tokens),
        cached_tokens: cached,
        reasoning_tokens: usage.reasoning_tokens,
        total_tokens: Some(total),
    })
}

fn shared_message(message: &UiMessage) -> Option<SharedMessage> {
    if !matches!(message.role.as_str(), "user" | "assistant" | "tool") {
        return None;
    }
    let mut content = redact_text(&message.content);
    if message.role == "tool" && content.chars().count() > MAX_SHARED_TOOL_CHARS {
        content = content
            .chars()
            .take(MAX_SHARED_TOOL_CHARS)
            .collect::<String>()
            + "\n…";
    }
    let attachments = message
        .attachments
        .as_ref()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = redact_text(&item.name);
                    if name.trim().is_empty() {
                        return None;
                    }
                    Some(SharedAttachment {
                        kind: item.kind.clone(),
                        name,
                        mime_type: item.mime_type.clone(),
                        size: item.size,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(SharedMessage {
        id: message.id.clone(),
        role: message.role.clone(),
        created_at: message.created_at.clone(),
        content,
        provider_id: message.provider_id.clone(),
        model_id: message.model_id.clone(),
        tool_name: message.tool_name.clone(),
        tool_status: message.tool_status.clone(),
        tool_duration_ms: message.tool_duration_ms,
        is_error: message.is_error,
        usage: shared_usage(message),
        attachments,
    })
}

pub fn shared_transcript(db: &Database, session_id: &str) -> Result<Option<SharedTranscript>> {
    let Some(detail) = sessions::get_session(db, session_id)? else {
        return Ok(None);
    };
    let messages = detail
        .messages
        .iter()
        .filter_map(shared_message)
        .collect::<Vec<_>>();
    Ok(Some(SharedTranscript {
        session_id: session_id.to_string(),
        title: detail.summary.title,
        created_at: detail.summary.created_at,
        updated_at: detail.summary.updated_at,
        messages,
    }))
}

pub fn sanitized_messages_for_export(
    db: &Database,
    session_id: &str,
) -> Result<Option<Vec<SanitizedMessage>>> {
    let Some(detail) = sessions::get_session(db, session_id)? else {
        return Ok(None);
    };
    Ok(Some(
        detail
            .messages
            .into_iter()
            .filter(|message| matches!(message.role.as_str(), "user" | "assistant" | "tool"))
            .map(|message| SanitizedMessage {
                id: message.id,
                role: message.role,
                content: redact_text(&message.content),
                provider_id: message.provider_id,
                model_id: message.model_id,
                tool_name: message.tool_name,
                tool_status: message.tool_status,
                tool_duration_ms: message.tool_duration_ms,
                is_error: message.is_error,
            })
            .collect(),
    ))
}

fn safe_filename(title: &str, extension: &str) -> String {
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

fn message_turn_map(db: &Database, session_id: &str) -> Result<HashMap<String, String>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, turn_id FROM messages
         WHERE session_id = ?1 AND turn_id IS NOT NULL",
    )?;
    let rows = stmt.query_map(rusqlite::params![session_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (id, turn_id) = row?;
        map.insert(id, turn_id);
    }
    Ok(map)
}

fn format_token_line(
    prompt: Option<i64>,
    completion: Option<i64>,
    cached: Option<i64>,
    total: Option<i64>,
) -> String {
    match total {
        Some(total) => format!(
            "{total} (input {} · cache {} · output {})",
            prompt.map_or_else(|| "—".to_string(), |value| value.to_string()),
            cached.map_or_else(|| "—".to_string(), |value| value.to_string()),
            completion.map_or_else(|| "—".to_string(), |value| value.to_string()),
        ),
        None => "—".to_string(),
    }
}

fn model_label(provider: Option<&str>, model: Option<&str>) -> String {
    match (
        provider.filter(|value| !value.trim().is_empty()),
        model.filter(|value| !value.trim().is_empty()),
    ) {
        (Some(provider), Some(model)) => format!("{provider}/{model}"),
        (_, Some(model)) => model.to_string(),
        (Some(provider), None) => provider.to_string(),
        _ => "—".to_string(),
    }
}

fn push_message_markdown(out: &mut String, message: &SanitizedMessage) {
    match message.role.as_str() {
        "user" => {
            out.push_str("### User\n\n");
            out.push_str(message.content.trim_end());
            out.push_str("\n\n");
        }
        "assistant" => {
            out.push_str("### Assistant\n\n");
            if message.content.trim().is_empty() {
                out.push_str("_(empty response)_\n\n");
            } else {
                out.push_str(message.content.trim_end());
                out.push_str("\n\n");
            }
        }
        "tool" => {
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
            out.push_str(&format!(
                "- Tool call `{name}` · {status}{duration}{error}\n"
            ));
        }
        _ => {}
    }
}

fn session_markdown(db: &Database, session_id: &str) -> Result<Option<String>> {
    let Some(detail) = sessions::get_session(db, session_id)? else {
        return Ok(None);
    };
    let messages = sanitized_messages_for_export(db, session_id)?.unwrap_or_default();
    let usage = usage::session_summary(db, session_id)?.map(|summary| summary.turns);
    let turn_map = message_turn_map(db, session_id)?;
    let usage_by_turn: HashMap<String, usage::UsageTurnRow> = usage
        .unwrap_or_default()
        .into_iter()
        .map(|turn| (turn.turn_id.clone(), turn))
        .collect();

    let mut out = String::new();
    out.push_str(&format!("# {}\n\n", detail.summary.title.trim()));
    out.push_str(&format!("- Session: `{}`\n", detail.summary.id));
    out.push_str(&format!("- Created: {}\n", detail.summary.created_at));
    out.push_str(&format!("- Updated: {}\n", detail.summary.updated_at));
    out.push_str(&format!("- Exported: {}\n\n", ms_to_ts(now_ms())));

    if messages.is_empty() {
        out.push_str("_No messages._\n");
        return Ok(Some(out));
    }

    let mut groups: Vec<(Option<String>, Vec<&SanitizedMessage>)> = Vec::new();
    for message in &messages {
        let turn_id = turn_map.get(&message.id).cloned();
        let attach = groups
            .last_mut()
            .filter(|(existing, _)| existing.is_some() && *existing == turn_id);
        if let Some((_, list)) = attach {
            list.push(message);
        } else if turn_id.is_none() {
            if let Some((None, list)) = groups.last_mut() {
                list.push(message);
            } else {
                groups.push((None, vec![message]));
            }
        } else {
            groups.push((turn_id, vec![message]));
        }
    }

    let mut turn_number = 0usize;
    for (turn_id, group_messages) in groups {
        turn_number += 1;
        let usage_row = turn_id.as_deref().and_then(|id| usage_by_turn.get(id));
        let provider = usage_row
            .and_then(|row| row.provider_id.as_deref())
            .or_else(|| group_messages.iter().find_map(|m| m.provider_id.as_deref()));
        let model = usage_row
            .and_then(|row| row.model_id.as_deref())
            .or_else(|| group_messages.iter().find_map(|m| m.model_id.as_deref()));
        out.push_str(&format!("## Turn {turn_number}\n\n"));
        out.push_str(&format!("- Model: {}\n", model_label(provider, model)));
        match usage_row {
            Some(row) => {
                out.push_str(&format!(
                    "- Tokens: {}\n",
                    format_token_line(
                        row.prompt_tokens,
                        row.completion_tokens,
                        row.cached_tokens,
                        row.total_tokens,
                    )
                ));
                let duration = row
                    .duration_ms
                    .map(|ms| format!("{ms} ms"))
                    .unwrap_or_else(|| "—".to_string());
                out.push_str(&format!("- Duration: {duration}\n"));
                out.push_str(&format!("- Status: {}\n\n", row.status));
                if row.usage_unavailable {
                    out.push_str("_Usage unavailable for this turn._\n\n");
                }
            }
            None => {
                out.push_str("- Tokens: —\n\n");
            }
        }
        for message in group_messages {
            push_message_markdown(&mut out, message);
        }
    }
    Ok(Some(out))
}

fn session_json_export(db: &Database, session_id: &str) -> Result<Option<String>> {
    let Some(detail) = sessions::get_session(db, session_id)? else {
        return Ok(None);
    };
    let mut messages = Vec::with_capacity(detail.messages.len());
    for message in &detail.messages {
        // System prompts (and their modelSystem payloads) are never part of an
        // export: the transcript a user shares must not leak them.
        if message.role == "system" {
            continue;
        }
        let mut value = serde_json::to_value(message)?;
        sanitize_json_value(&mut value);
        if value.is_object() {
            if let Some(object) = value.as_object_mut() {
                object.remove("modelSystem");
                object.remove("model_system");
            }
            messages.push(value);
        }
    }
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, root_user_id, revision_index, is_active, message_count, created_at
         FROM message_revisions
         WHERE session_id = ?1
         ORDER BY root_user_id ASC, revision_index ASC",
    )?;
    let revisions = stmt
        .query_map(rusqlite::params![session_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "rootUserId": row.get::<_, String>(1)?,
                "revisionIndex": row.get::<_, i64>(2)?,
                "isActive": row.get::<_, i64>(3)? != 0,
                "messageCount": row.get::<_, i64>(4)?,
                "createdAt": ms_to_ts(row.get::<_, i64>(5)?),
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut session = Map::new();
    session.insert("id".into(), json!(detail.summary.id));
    session.insert("title".into(), json!(detail.summary.title));
    session.insert("createdAt".into(), json!(detail.summary.created_at));
    session.insert("updatedAt".into(), json!(detail.summary.updated_at));
    let provider_id = detail.summary.provider_id.clone().or_else(|| {
        messages.iter().find_map(|message| {
            message
                .get("providerId")
                .and_then(|value| value.as_str())
                .map(str::to_string)
        })
    });
    let model_id = detail.summary.model_id.clone().or_else(|| {
        messages.iter().find_map(|message| {
            message
                .get("modelId")
                .and_then(|value| value.as_str())
                .map(str::to_string)
        })
    });
    session.insert("providerId".into(), json!(provider_id));
    session.insert("modelId".into(), json!(model_id));
    session.insert("mode".into(), json!(detail.summary.mode));
    session.insert("thinkingLevel".into(), json!(detail.summary.thinking_level));
    session.insert(
        "permissionMode".into(),
        json!(detail.summary.permission_mode),
    );
    let document = json!({
        "schema": 1,
        "format": "sekaiju.session.export",
        "exportedAt": ms_to_ts(now_ms()),
        "session": Value::Object(session),
        "messages": messages,
        "messageRevisions": revisions,
    });
    Ok(Some(serde_json::to_string_pretty(&document)?))
}

pub fn export_session(db: &Database, session_id: &str, format: &str) -> Result<Option<ExportFile>> {
    let Some(detail) = sessions::get_session(db, session_id)? else {
        return Ok(None);
    };
    let filename_base = &detail.summary.title;
    match format {
        "markdown" => {
            let Some(text) = session_markdown(db, session_id)? else {
                return Ok(None);
            };
            Ok(Some(ExportFile {
                format: "markdown".into(),
                filename: safe_filename(filename_base, "md"),
                mime_type: "text/markdown; charset=utf-8".into(),
                text,
            }))
        }
        "json" => {
            let Some(text) = session_json_export(db, session_id)? else {
                return Ok(None);
            };
            Ok(Some(ExportFile {
                format: "json".into(),
                filename: safe_filename(filename_base, "json"),
                mime_type: "application/json; charset=utf-8".into(),
                text,
            }))
        }
        _ => Err(anyhow::anyhow!(
            "INVALID_PARAMS: format must be markdown or json"
        )),
    }
}

pub fn export_file_json(file: &ExportFile) -> Value {
    json!({
        "format": file.format,
        "filename": file.filename,
        "mimeType": file.mime_type,
        "text": file.text,
    })
}

#[cfg(test)]
mod tests;
