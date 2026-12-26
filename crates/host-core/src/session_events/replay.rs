use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::*;
use crate::db::Database;
use crate::sessions::UiMessage;
use crate::todos::TodoItem;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReplayTodo {
    #[serde(default)]
    pub todos: Vec<TodoItem>,
    #[serde(default)]
    pub revision: i64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventView {
    pub seq: i64,
    pub ts: i64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_hash: Option<String>,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsResponse {
    pub session_id: String,
    pub enabled: bool,
    pub retention_days: i64,
    pub events: Vec<EventView>,
    pub chain: ChainStatus,
    pub replayable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayProjection {
    pub transcript: Vec<UiMessage>,
    pub message_revisions: Vec<MessageRevisionRow>,
    pub todos: ReplayTodo,
    pub current_state_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayProjectionSummary {
    pub message_count: usize,
    pub message_revision_count: usize,
    pub todo_count: usize,
    pub todo_revision: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_state_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDiff {
    pub consistent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl FieldDiff {
    fn same() -> Self {
        Self {
            consistent: true,
            detail: None,
        }
    }
    fn differs(detail: impl Into<String>) -> Self {
        Self {
            consistent: false,
            detail: Some(detail.into()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayDiffFields {
    pub transcript: FieldDiff,
    pub message_revisions: FieldDiff,
    pub todos: FieldDiff,
    pub current_state: FieldDiff,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayDiff {
    pub consistent: bool,
    pub fields: ReplayDiffFields,
    pub mismatched: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayResponse {
    pub session_id: String,
    pub replayable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub chain: ChainStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay: Option<ReplayProjection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projection: Option<ReplayProjectionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<ReplayDiff>,
}

fn block_reason(
    enabled: bool,
    events: &[RawEvent],
    chain: &ChainStatus,
) -> Option<(String, String)> {
    if !chain.ok {
        let seq = chain.broken_at_seq.unwrap_or(0);
        return Some((
            "CHAIN_BROKEN".into(),
            format!("event hash chain is damaged at event #{seq}"),
        ));
    }
    if chain.truncated {
        return Some((
            "TRIMMED".into(),
            "older events were removed by the retention policy".into(),
        ));
    }
    if events.is_empty() {
        return if enabled {
            Some((
                "EMPTY".into(),
                "no events are recorded for this session".into(),
            ))
        } else {
            Some((
                "DISABLED".into(),
                "session event logging is disabled and this session has no recorded events".into(),
            ))
        };
    }
    if events.iter().any(|event| {
        event.kind == KIND_RECOVERY
            && event.payload.get("action").and_then(Value::as_str) == Some("legacy_turn_aborted")
    }) {
        return Some((
            "INCOMPLETE".into(),
            "the event log begins after legacy session history, so it cannot be replayed".into(),
        ));
    }
    None
}

/// Read-only event viewer payload plus chain validation state.
pub fn events_view(db: &Database, session_id: &str) -> Result<EventsResponse> {
    require_session(db, session_id)?;
    let settings = settings(db);
    let raw = raw_events(db, session_id)?;
    let chain = chain_status_for_events(session_id, &raw);
    let blocked = block_reason(settings.enabled, &raw, &chain);
    let events = raw
        .iter()
        .map(|event| EventView {
            seq: event.seq,
            ts: event.ts,
            kind: event.kind.clone(),
            turn_id: event.turn_id.clone(),
            summary: summarize_event(&event.kind, &event.payload),
            prev_hash: event.prev_hash.clone(),
            hash: event.hash.clone(),
        })
        .collect();
    Ok(EventsResponse {
        session_id: session_id.to_string(),
        enabled: settings.enabled,
        retention_days: settings.retention_days,
        events,
        chain,
        replayable: blocked.is_none(),
        reason: blocked.as_ref().map(|(reason, _)| reason.clone()),
        detail: blocked.map(|(_, detail)| detail),
    })
}

fn apply_event(state: &mut ReplayProjection, event: &RawEvent) -> Result<()> {
    match event.kind.as_str() {
        KIND_MESSAGE_APPENDED => {
            let Some(message) = event.payload.get("message") else {
                return Ok(());
            };
            let message: UiMessage = serde_json::from_value(message.clone())?;
            if let Some(existing) = state
                .transcript
                .iter_mut()
                .find(|candidate| candidate.id == message.id)
            {
                *existing = message;
            } else {
                state.transcript.push(message);
            }
        }
        KIND_MESSAGE_REVISED => {
            if let Some(messages) = event.payload.get("messages") {
                if let Some(messages) = messages.as_array() {
                    let mut next = Vec::with_capacity(messages.len());
                    for value in messages {
                        next.push(serde_json::from_value::<UiMessage>(value.clone())?);
                    }
                    state.transcript = next;
                }
            }
            if let Some(revisions) = event.payload.get("revisions") {
                if let Some(revisions) = revisions.as_array() {
                    let mut next = Vec::with_capacity(revisions.len());
                    for value in revisions {
                        next.push(serde_json::from_value::<MessageRevisionRow>(value.clone())?);
                    }
                    state.message_revisions = next;
                }
            }
        }
        KIND_STATE_SWITCHED => {
            state.current_state_id = event
                .payload
                .get("currentStateId")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(messages) = event.payload.get("messages").and_then(Value::as_array) {
                let mut next = Vec::with_capacity(messages.len());
                for value in messages {
                    next.push(serde_json::from_value::<UiMessage>(value.clone())?);
                }
                state.transcript = next;
            }
        }
        KIND_TODO_UPDATED => {
            let todos: Vec<TodoItem> = serde_json::from_value(
                event
                    .payload
                    .get("todos")
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            )?;
            state.todos = ReplayTodo {
                todos,
                revision: event
                    .payload
                    .get("revision")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
                updated_at: event
                    .payload
                    .get("updatedAt")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
            };
        }
        _ => {}
    }
    Ok(())
}

fn json_eq<T: Serialize>(left: &T, right: &T) -> bool {
    serde_json::to_value(left).ok() == serde_json::to_value(right).ok()
}

fn transcript_diff(replay: &[UiMessage], current: &[UiMessage]) -> FieldDiff {
    if replay.len() != current.len() {
        return FieldDiff::differs(format!(
            "replay has {} messages, projection has {}",
            replay.len(),
            current.len()
        ));
    }
    for (index, (left, right)) in replay.iter().zip(current.iter()).enumerate() {
        if !json_eq(left, right) {
            let detail = if left.id != right.id {
                format!(
                    "message at index {index} differs (replay id {}, projection id {})",
                    left.id, right.id
                )
            } else {
                format!("message {} at index {index} differs", left.id)
            };
            return FieldDiff::differs(detail);
        }
    }
    FieldDiff::same()
}

fn revision_diff(replay: &[MessageRevisionRow], current: &[MessageRevisionRow]) -> FieldDiff {
    if replay.len() != current.len() {
        return FieldDiff::differs(format!(
            "replay has {} revision rows, projection has {}",
            replay.len(),
            current.len()
        ));
    }
    for (index, (left, right)) in replay.iter().zip(current.iter()).enumerate() {
        if left != right {
            return FieldDiff::differs(format!(
                "revision row at index {index} differs ({} / #{})",
                left.root_user_id, left.revision_index
            ));
        }
    }
    FieldDiff::same()
}

fn todo_diff(replay: &ReplayTodo, current: &ReplayTodo) -> FieldDiff {
    if replay.revision != current.revision {
        return FieldDiff::differs(format!(
            "replay revision {}, projection revision {}",
            replay.revision, current.revision
        ));
    }
    if replay.updated_at != current.updated_at {
        return FieldDiff::differs(format!(
            "replay updatedAt {}, projection updatedAt {}",
            replay.updated_at, current.updated_at
        ));
    }
    if replay.todos.len() != current.todos.len() {
        return FieldDiff::differs(format!(
            "replay has {} todo items, projection has {}",
            replay.todos.len(),
            current.todos.len()
        ));
    }
    for (index, (left, right)) in replay.todos.iter().zip(current.todos.iter()).enumerate() {
        if left != right {
            return FieldDiff::differs(format!("todo item at index {index} differs"));
        }
    }
    FieldDiff::same()
}

fn state_diff(replay: &Option<String>, current: &Option<String>) -> FieldDiff {
    if replay == current {
        FieldDiff::same()
    } else {
        FieldDiff::differs(format!(
            "replay state {}, projection state {}",
            replay.as_deref().unwrap_or("(none)"),
            current.as_deref().unwrap_or("(none)")
        ))
    }
}

/// Replay the session's event log into transcript, message revisions, todo,
/// and current state pointer, then compare against the live projection.
pub fn replay(db: &Database, session_id: &str) -> Result<ReplayResponse> {
    require_session(db, session_id)?;
    let settings = settings(db);
    let raw = raw_events(db, session_id)?;
    let chain = chain_status_for_events(session_id, &raw);
    if let Some((reason, detail)) = block_reason(settings.enabled, &raw, &chain) {
        return Ok(ReplayResponse {
            session_id: session_id.to_string(),
            replayable: false,
            reason: Some(reason),
            detail: Some(detail),
            chain,
            replay: None,
            projection: None,
            diff: None,
        });
    }

    let mut replayed = ReplayProjection {
        transcript: Vec::new(),
        message_revisions: Vec::new(),
        todos: ReplayTodo::default(),
        current_state_id: None,
    };
    for event in &raw {
        apply_event(&mut replayed, event)?;
    }

    let current_transcript = crate::sessions::get_session(db, session_id)?
        .map(|detail| detail.messages)
        .unwrap_or_default();
    let current_revisions = message_revisions(db.conn(), session_id)?;
    let current_todos = crate::todos::get(db, session_id)?
        .map(|snapshot| ReplayTodo {
            todos: snapshot.todos,
            revision: snapshot.revision,
            updated_at: snapshot.updated_at,
        })
        .unwrap_or_default();
    let current_state_id = crate::session_states::current_state_id(db, session_id)?;

    let transcript = transcript_diff(&replayed.transcript, &current_transcript);
    let revisions = revision_diff(&replayed.message_revisions, &current_revisions);
    let todos = todo_diff(&replayed.todos, &current_todos);
    let current_state = state_diff(&replayed.current_state_id, &current_state_id);
    let mut mismatched = Vec::new();
    if !transcript.consistent {
        mismatched.push("transcript".to_string());
    }
    if !revisions.consistent {
        mismatched.push("messageRevisions".to_string());
    }
    if !todos.consistent {
        mismatched.push("todos".to_string());
    }
    if !current_state.consistent {
        mismatched.push("currentState".to_string());
    }
    let consistent = mismatched.is_empty();
    let projection = ReplayProjectionSummary {
        message_count: current_transcript.len(),
        message_revision_count: current_revisions.len(),
        todo_count: current_todos.todos.len(),
        todo_revision: current_todos.revision,
        current_state_id: current_state_id.clone(),
    };

    Ok(ReplayResponse {
        session_id: session_id.to_string(),
        replayable: true,
        reason: None,
        detail: None,
        chain,
        replay: Some(replayed),
        projection: Some(projection),
        diff: Some(ReplayDiff {
            consistent,
            fields: ReplayDiffFields {
                transcript,
                message_revisions: revisions,
                todos,
                current_state,
            },
            mismatched,
        }),
    })
}
