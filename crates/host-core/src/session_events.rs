//! Append-only session event log (schema v33).
//!
//! Every durable session event is appended in the same SQLite transaction as
//! the projection change it describes, or in a synchronous single-writer
//! transaction of its own for external events (model calls, tool calls,
//! permission decisions). Each row carries a per-session hash chain over
//! `prev_hash + seq + session_id + kind + payload`; replay verifies that chain
//! and rebuilds the transcript, message revision pointers, checklist, and
//! current state pointer without mutating the live projection.

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::db::{ms_to_ts, now_ms, Database};

pub const DEFAULT_RETENTION_DAYS: i64 = 30;
pub const MIN_RETENTION_DAYS: i64 = 1;
pub const MAX_RETENTION_DAYS: i64 = 3650;
/// Hard per-session ceiling enforced together with retention days.
pub const MAX_EVENTS_PER_SESSION: i64 = 10_000;
/// Model request/response payloads truncate any string over this size.
pub const MODEL_TEXT_LIMIT_BYTES: usize = 4_096;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

pub const KIND_TURN_STARTED: &str = "turn.started";
pub const KIND_TURN_FINISHED: &str = "turn.finished";
pub const KIND_MODEL_REQUEST: &str = "model.request";
pub const KIND_MODEL_RESPONSE: &str = "model.response";
pub const KIND_TOOL_CALL: &str = "tool.call";
pub const KIND_TOOL_RESULT: &str = "tool.result";
pub const KIND_PERMISSION_REQUESTED: &str = "permission.requested";
pub const KIND_PERMISSION_RESOLVED: &str = "permission.resolved";
pub const KIND_STATE_SWITCHED: &str = "state.switched";
pub const KIND_MESSAGE_APPENDED: &str = "message.appended";
pub const KIND_MESSAGE_REVISED: &str = "message.revised";
pub const KIND_ERROR: &str = "error";
pub const KIND_TODO_UPDATED: &str = "todo.updated";
pub const KIND_LOG_TRIMMED: &str = "log.trimmed";
pub const KIND_RECOVERY: &str = "recovery";

mod recovery;
mod replay;

#[allow(unused_imports)]
pub use recovery::{recover, RecoveryOutcome};
pub use replay::{events_view, replay};

/// Effective `sessionEvents` settings from the `app` settings blob.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSettings {
    pub enabled: bool,
    pub retention_days: i64,
}

impl Default for EventSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            retention_days: DEFAULT_RETENTION_DAYS,
        }
    }
}

pub fn default_settings_value() -> Value {
    json!({
        "enabled": true,
        "retentionDays": DEFAULT_RETENTION_DAYS,
    })
}

fn settings_from_section(value: Option<&Value>) -> EventSettings {
    let Some(object) = value.and_then(Value::as_object) else {
        return EventSettings::default();
    };
    let enabled = object
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let retention_days = object
        .get("retentionDays")
        .and_then(Value::as_i64)
        .filter(|days| (MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(days))
        .unwrap_or(DEFAULT_RETENTION_DAYS);
    EventSettings {
        enabled,
        retention_days,
    }
}

/// Normalize a settings section for `settings.get`/`settings.set`. Invalid or
/// missing fields fall back to the documented defaults.
pub fn normalize_settings_section(value: &Value) -> Value {
    let settings = settings_from_section(Some(value));
    json!({
        "enabled": settings.enabled,
        "retentionDays": settings.retention_days,
    })
}

fn settings_from_conn(conn: &Connection) -> EventSettings {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let value = stored.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    settings_from_section(value.as_ref().and_then(|v| v.get("sessionEvents")))
}

pub fn settings(db: &Database) -> EventSettings {
    settings_from_conn(db.conn())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEvent {
    pub seq: i64,
    pub ts: i64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub payload: Value,
    pub prev_hash: Option<String>,
    pub hash: String,
}

#[derive(Debug, Clone)]
pub(crate) struct RawEvent {
    pub seq: i64,
    pub ts: i64,
    pub kind: String,
    pub turn_id: Option<String>,
    pub payload_text: String,
    pub payload: Value,
    pub prev_hash: Option<String>,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChainStatus {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broken_at_seq: Option<i64>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trimmed_at_seq: Option<i64>,
    pub event_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// SHA-256 over the exact stored payload text: `prev_hash + seq + session_id +
/// kind + payload`. A null previous hash contributes no bytes.
pub fn event_hash(
    prev_hash: Option<&str>,
    seq: i64,
    session_id: &str,
    kind: &str,
    payload_text: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prev_hash.unwrap_or("").as_bytes());
    hasher.update(seq.to_string().as_bytes());
    hasher.update(session_id.as_bytes());
    hasher.update(kind.as_bytes());
    hasher.update(payload_text.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn utf8_prefix(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = 0usize;
    for (index, ch) in text.char_indices() {
        let next = index + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    &text[..end]
}

fn sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "apikey"
            | "api_key"
            | "authorization"
            | "cookie"
            | "password"
            | "secret"
            | "token"
            | "access_token"
            | "refresh_token"
            | "set-cookie"
    ) || lower.ends_with("_token")
        || lower.ends_with("apikey")
        || lower.ends_with("_secret")
}

/// Bound one value for event payload storage. Strings over `max_bytes` become
/// a structured truncation record carrying their SHA-256 and a safe prefix.
pub fn summarize_value(value: &Value, max_bytes: usize, preview_bytes: usize) -> Value {
    match value {
        Value::String(text) => {
            if text.len() <= max_bytes {
                Value::String(text.clone())
            } else {
                json!({
                    "truncated": true,
                    "sha256": sha256_hex(text.as_bytes()),
                    "bytes": text.len(),
                    "chars": text.chars().count(),
                    "preview": utf8_prefix(text, preview_bytes),
                })
            }
        }
        Value::Array(items) => {
            let mut out: Vec<Value> = items
                .iter()
                .take(64)
                .map(|item| summarize_value(item, max_bytes, preview_bytes))
                .collect();
            if items.len() > 64 {
                out.push(json!({"truncated": true, "items": items.len()}));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (index, (key, item)) in map.iter().enumerate() {
                if index >= 128 {
                    out.insert("_truncatedKeys".into(), json!(map.len()));
                    break;
                }
                if sensitive_key(key) {
                    out.insert(key.clone(), Value::String("***REDACTED***".into()));
                } else {
                    out.insert(key.clone(), summarize_value(item, max_bytes, preview_bytes));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn sanitize_for_kind(kind: &str, payload: Value) -> Value {
    if kind.starts_with("model.") {
        summarize_value(&payload, MODEL_TEXT_LIMIT_BYTES, 512)
    } else {
        payload
    }
}

pub(crate) fn summarize_text(text: &str, max_chars: usize) -> String {
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() <= max_chars {
        return compact;
    }
    let clipped: String = compact.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{clipped}…")
}

/// Human-readable one-line summary for the read-only event viewer.
pub fn summarize_event(kind: &str, payload: &Value) -> String {
    match kind {
        KIND_TURN_STARTED => {
            let provider = payload.get("providerId").and_then(Value::as_str);
            let model = payload.get("modelId").and_then(Value::as_str);
            match (provider, model) {
                (Some(provider), Some(model)) => format!("turn started · {provider}/{model}"),
                _ => "turn started".into(),
            }
        }
        KIND_TURN_FINISHED => {
            let status = payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let recovered = payload.get("recovered").and_then(Value::as_bool) == Some(true);
            let error = payload.get("errorCode").and_then(Value::as_str);
            let mut text = format!("turn finished: {status}");
            if recovered {
                text.push_str(" (recovered)");
            }
            if let Some(error) = error {
                text.push_str(&format!(" · {error}"));
            }
            text
        }
        KIND_MODEL_REQUEST => {
            let provider = payload
                .get("providerId")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let model = payload
                .get("modelId")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let count = payload
                .get("messageCount")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            format!("model request · {provider}/{model} · {count} messages")
        }
        KIND_MODEL_RESPONSE => {
            let status = payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("complete");
            let message_id = payload
                .get("messageId")
                .or_else(|| payload.get("messageRef").and_then(|v| v.get("id")))
                .and_then(Value::as_str);
            let tokens = payload
                .get("usage")
                .and_then(|usage| usage.get("totalTokens"))
                .and_then(Value::as_i64);
            let mut text = format!("model response: {status}");
            if let Some(id) = message_id {
                text.push_str(&format!(" · message {id}"));
            }
            if let Some(tokens) = tokens {
                text.push_str(&format!(" · {tokens} tokens"));
            }
            text
        }
        KIND_TOOL_CALL => {
            let name = payload
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let call = payload
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("?");
            format!("tool call · {name} · {call}")
        }
        KIND_TOOL_RESULT => {
            let name = payload
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let call = payload
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let code = payload.get("errorCode").and_then(Value::as_str);
            let duration = payload.get("durationMs").and_then(Value::as_i64);
            let mut text = format!(
                "tool result · {name} · {call} · {}",
                if ok { "ok" } else { "failed" }
            );
            if let Some(code) = code {
                text.push_str(&format!(" · {code}"));
            }
            if let Some(duration) = duration {
                text.push_str(&format!(" · {duration} ms"));
            }
            text
        }
        KIND_PERMISSION_REQUESTED => {
            let tool = payload
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let risk = payload.get("risk").and_then(Value::as_str).unwrap_or("?");
            format!("permission requested · {tool} · {risk}")
        }
        KIND_PERMISSION_RESOLVED => {
            let tool = payload
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let decision = payload
                .get("decision")
                .and_then(Value::as_str)
                .unwrap_or("?");
            format!("permission resolved · {tool} · {decision}")
        }
        KIND_STATE_SWITCHED => {
            let state = payload
                .get("currentStateId")
                .and_then(Value::as_str)
                .unwrap_or("?");
            let op = payload
                .get("op")
                .and_then(Value::as_str)
                .unwrap_or("switch");
            format!("state pointer · {op} · {state}")
        }
        KIND_MESSAGE_APPENDED => {
            let message = payload.get("message").unwrap_or(&Value::Null);
            let id = message.get("id").and_then(Value::as_str).unwrap_or("?");
            let role = message.get("role").and_then(Value::as_str).unwrap_or("?");
            let content = message.get("content").and_then(Value::as_str).unwrap_or("");
            format!(
                "message appended · {role} · {id} · {} chars",
                content.chars().count()
            )
        }
        KIND_MESSAGE_REVISED => {
            let op = payload
                .get("op")
                .and_then(Value::as_str)
                .unwrap_or("revise");
            let count = payload
                .get("messages")
                .and_then(Value::as_array)
                .map(Vec::len);
            let revisions = payload
                .get("revisions")
                .and_then(Value::as_array)
                .map(Vec::len);
            let mut text = format!("transcript revised · {op}");
            if let Some(count) = count {
                text.push_str(&format!(" · {count} messages"));
            }
            if let Some(revisions) = revisions {
                text.push_str(&format!(" · {revisions} revisions"));
            }
            text
        }
        KIND_TODO_UPDATED => {
            let revision = payload.get("revision").and_then(Value::as_i64).unwrap_or(0);
            let count = payload
                .get("todos")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            format!("todo updated · revision {revision} · {count} items")
        }
        KIND_ERROR => {
            let code = payload
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("ERROR");
            let message = payload.get("message").and_then(Value::as_str).unwrap_or("");
            if message.is_empty() {
                format!("error · {code}")
            } else {
                format!("error · {code} · {}", summarize_text(message, 160))
            }
        }
        KIND_RECOVERY => {
            let action = payload
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("recover");
            let status = payload.get("status").and_then(Value::as_str);
            match status {
                Some(status) => format!("recovery · {action} · {status}"),
                None => format!("recovery · {action}"),
            }
        }
        KIND_LOG_TRIMMED => {
            let removed = payload.get("removed").and_then(Value::as_i64).unwrap_or(0);
            let days = payload
                .get("retentionDays")
                .and_then(Value::as_i64)
                .unwrap_or(DEFAULT_RETENTION_DAYS);
            format!("log trimmed · {removed} old events removed · retention {days}d")
        }
        other => {
            let compact = summarize_text(&payload.to_string(), 120);
            format!("{other} · {compact}")
        }
    }
}

fn load_raw_events(conn: &Connection, session_id: &str) -> Result<Vec<RawEvent>> {
    let mut stmt = conn.prepare_cached(
        "SELECT seq, ts, kind, turn_id, payload, prev_hash, hash
         FROM session_events
         WHERE session_id = ?1
         ORDER BY seq ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        let payload_text: String = row.get(4)?;
        let payload = serde_json::from_str::<Value>(&payload_text)
            .unwrap_or_else(|_| Value::String(payload_text.clone()));
        Ok(RawEvent {
            seq: row.get(0)?,
            ts: row.get(1)?,
            kind: row.get(2)?,
            turn_id: row.get(3)?,
            payload_text,
            payload,
            prev_hash: row.get(5)?,
            hash: row.get(6)?,
        })
    })?;
    let mut events = Vec::new();
    for row in rows {
        events.push(row?);
    }
    Ok(events)
}

pub(crate) fn raw_events(db: &Database, session_id: &str) -> Result<Vec<RawEvent>> {
    load_raw_events(db.conn(), session_id)
}

/// Verify the per-session hash chain. A log that carries a `log.trimmed`
/// marker checks every remaining link and row hash, but cannot verify the
/// deleted prefix; a missing/tampered link is reported at the first bad row.
pub fn chain_status_for_events(session_id: &str, events: &[RawEvent]) -> ChainStatus {
    if events.is_empty() {
        return ChainStatus {
            ok: true,
            broken_at_seq: None,
            truncated: false,
            trimmed_at_seq: None,
            event_count: 0,
            reason: None,
        };
    }
    let trimmed_at_seq = events
        .iter()
        .find(|event| event.kind == KIND_LOG_TRIMMED)
        .map(|event| event.seq);
    let truncated = trimmed_at_seq.is_some();
    let mut previous_hash: Option<String> = None;
    for (index, event) in events.iter().enumerate() {
        let computed = event_hash(
            event.prev_hash.as_deref(),
            event.seq,
            session_id,
            &event.kind,
            &event.payload_text,
        );
        let broken = if computed != event.hash {
            Some("hash mismatch".to_string())
        } else if index == 0 {
            if event.prev_hash.is_some() && !truncated {
                Some("first event has a previous hash".to_string())
            } else {
                None
            }
        } else if event.prev_hash.as_deref() != previous_hash.as_deref() {
            Some("previous hash mismatch".to_string())
        } else {
            None
        };
        if let Some(reason) = broken {
            return ChainStatus {
                ok: false,
                broken_at_seq: Some(event.seq),
                truncated,
                trimmed_at_seq,
                event_count: events.len(),
                reason: Some(reason),
            };
        }
        previous_hash = Some(event.hash.clone());
    }
    ChainStatus {
        ok: true,
        broken_at_seq: None,
        truncated,
        trimmed_at_seq,
        event_count: events.len(),
        reason: None,
    }
}

#[cfg(test)]
pub fn chain_status(db: &Database, session_id: &str) -> Result<ChainStatus> {
    let events = raw_events(db, session_id)?;
    Ok(chain_status_for_events(session_id, &events))
}

fn insert_event_raw(
    conn: &Connection,
    session_id: &str,
    ts: i64,
    kind: &str,
    turn_id: Option<&str>,
    payload: &Value,
) -> Result<SessionEvent> {
    let payload_text = serde_json::to_string(payload)?;
    let prev_hash: Option<String> = conn
        .query_row(
            "SELECT hash FROM session_events
             WHERE session_id = ?1
             ORDER BY seq DESC LIMIT 1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?;
    conn.execute(
        "INSERT INTO session_events
           (session_id, ts, kind, turn_id, payload, prev_hash, hash)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, '')",
        params![session_id, ts, kind, turn_id, payload_text, prev_hash],
    )?;
    let seq = conn.last_insert_rowid();
    let hash = event_hash(prev_hash.as_deref(), seq, session_id, kind, &payload_text);
    conn.execute(
        "UPDATE session_events SET hash = ?1 WHERE seq = ?2",
        params![hash, seq],
    )?;
    Ok(SessionEvent {
        seq,
        ts,
        kind: kind.to_string(),
        turn_id: turn_id.map(str::to_string),
        payload: payload.clone(),
        prev_hash,
        hash,
    })
}

fn trim_prefix(
    conn: &Connection,
    session_id: &str,
    now: i64,
    settings: EventSettings,
    cap: i64,
) -> Result<Option<i64>> {
    let cap = cap.max(2);
    let cutoff = now.saturating_sub(settings.retention_days.saturating_mul(DAY_MS));
    let rows: Vec<(i64, i64)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT seq, ts FROM session_events
             WHERE session_id = ?1 ORDER BY seq ASC",
        )?;
        let mapped = stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if rows.len() <= 1 {
        return Ok(None);
    }
    // Keep the newest rows: drop the oldest prefix while it is older than the
    // retention cutoff, then drop further oldest rows to leave room for the
    // trim marker under the per-session cap. Only a prefix is ever deleted so
    // every surviving link still verifies.
    let max_kept = (cap - 1) as usize;
    let mut start = 0usize;
    while start + 1 < rows.len() && rows[start].1 < cutoff {
        start += 1;
    }
    if rows.len().saturating_sub(start) > max_kept {
        start = rows.len().saturating_sub(max_kept);
    }
    if start == 0 {
        return Ok(None);
    }
    let removed = start as i64;
    let kept_from_seq = rows[start].0;
    let tx_owned = !conn.is_autocommit();
    if !tx_owned {
        return Err(anyhow!("session event trim requires an active transaction"));
    }
    for (seq, _) in &rows[..start] {
        conn.execute("DELETE FROM session_events WHERE seq = ?1", params![seq])?;
    }
    let marker_payload = json!({
        "removed": removed,
        "retentionDays": settings.retention_days,
        "maxEvents": cap,
        "keptFromSeq": kept_from_seq,
    });
    let marker = insert_event_raw(
        conn,
        session_id,
        now,
        KIND_LOG_TRIMMED,
        None,
        &marker_payload,
    )?;
    Ok(Some(marker.seq))
}

fn append_conn(
    conn: &Connection,
    session_id: &str,
    kind: &str,
    turn_id: Option<&str>,
    payload: Value,
) -> Result<Option<SessionEvent>> {
    let settings = settings_from_conn(conn);
    if !settings.enabled {
        return Ok(None);
    }
    let payload = sanitize_for_kind(kind, payload);
    let now = now_ms();
    let event = insert_event_raw(conn, session_id, now, kind, turn_id, &payload)?;
    if kind != KIND_LOG_TRIMMED {
        trim_prefix(conn, session_id, now, settings, MAX_EVENTS_PER_SESSION)?;
    }
    Ok(Some(event))
}

/// Synchronous append. When the caller already holds a transaction on this
/// connection the row joins that transaction; otherwise a single-writer
/// transaction commits the event and any retention trim before returning.
pub fn append(
    db: &Database,
    session_id: &str,
    kind: &str,
    turn_id: Option<&str>,
    payload: Value,
) -> Result<Option<SessionEvent>> {
    let conn = db.conn();
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        let event = append_conn(&tx, session_id, kind, turn_id, payload)?;
        tx.commit()?;
        Ok(event)
    } else {
        append_conn(conn, session_id, kind, turn_id, payload)
    }
}

/// Append inside an existing caller-owned SQLite transaction. Failure must
/// propagate so the caller's projection change rolls back with the event.
pub fn append_in_tx(
    tx: &Connection,
    session_id: &str,
    kind: &str,
    turn_id: Option<&str>,
    payload: Value,
) -> Result<Option<SessionEvent>> {
    append_conn(tx, session_id, kind, turn_id, payload)
}

/// Message revision rows in a stable order, used both by event payloads and
/// by replay's current-projection comparison.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevisionRow {
    pub root_user_id: String,
    pub revision_index: i64,
    pub is_active: bool,
    pub message_count: i64,
    pub created_at: String,
}

pub(crate) fn message_revisions(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<MessageRevisionRow>> {
    let mut stmt = conn.prepare_cached(
        "SELECT root_user_id, revision_index, is_active, message_count, created_at
         FROM message_revisions
         WHERE session_id = ?1
         ORDER BY root_user_id ASC, revision_index ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok(MessageRevisionRow {
            root_user_id: row.get(0)?,
            revision_index: row.get(1)?,
            is_active: row.get::<_, i64>(2)? != 0,
            message_count: row.get(3)?,
            created_at: ms_to_ts(row.get(4)?),
        })
    })?;
    let mut revisions = Vec::new();
    for row in rows {
        revisions.push(row?);
    }
    Ok(revisions)
}

pub(crate) fn revisions_json(conn: &Connection, session_id: &str) -> Result<Vec<Value>> {
    Ok(message_revisions(conn, session_id)?
        .into_iter()
        .map(|row| serde_json::to_value(row).unwrap_or(Value::Null))
        .collect())
}

pub(crate) fn require_session(db: &Database, session_id: &str) -> Result<()> {
    let exists: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(anyhow!("session not found: {session_id}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
