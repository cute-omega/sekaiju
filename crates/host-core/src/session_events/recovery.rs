use anyhow::Result;
use rusqlite::params;
use serde::Serialize;
use serde_json::{json, Value};

use super::*;
use crate::db::{now_ms, Database};
use crate::transcripts;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryOutcome {
    pub session_id: String,
    pub turn_id: String,
    pub action: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

fn running_turns(db: &Database) -> Result<Vec<(String, String)>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, session_id FROM turns
         WHERE status = 'running'
         ORDER BY started_at ASC, id ASC",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn turn_still_running(db: &Database, turn_id: &str) -> Result<bool> {
    let status: Option<String> = db
        .conn()
        .query_row(
            "SELECT status FROM turns WHERE id = ?1",
            params![turn_id],
            |row| row.get(0),
        )
        .ok();
    Ok(status.as_deref() == Some("running"))
}

fn mark_tools_interrupted(
    db: &Database,
    session_id: &str,
    tool_call_ids: &[String],
) -> Result<usize> {
    let Some(detail) = crate::sessions::get_session(db, session_id)? else {
        return Ok(0);
    };
    let mut messages = detail.messages;
    let mut changed = 0usize;
    for message in &mut messages {
        if message.role != "tool" {
            continue;
        }
        let Some(call_id) = message.tool_call_id.as_deref() else {
            continue;
        };
        if tool_call_ids.iter().any(|candidate| candidate == call_id)
            && message.tool_status.as_deref() != Some("interrupted")
        {
            message.tool_status = Some("interrupted".into());
            message.is_error = Some(true);
            changed += 1;
        }
    }
    if changed > 0 {
        crate::sessions::replace_messages(db, session_id, &messages)?;
    }
    Ok(changed)
}

#[allow(clippy::too_many_arguments)]
fn finish_recovered_turn(
    db: &Database,
    session_id: &str,
    turn_id: &str,
    status: &str,
    error_code: Option<&str>,
    action: &str,
    last: Option<&RawEvent>,
    mut extra: Value,
) -> Result<Option<RecoveryOutcome>> {
    let tx = db.conn().unchecked_transaction()?;
    let updated = tx.execute(
        "UPDATE turns
         SET status = ?1, error_code = ?2, ended_at = ?3
         WHERE id = ?4 AND session_id = ?5 AND status = 'running'",
        params![status, error_code, now_ms(), turn_id, session_id],
    )?;
    if updated == 0 {
        return Ok(None);
    }
    let mut recovery_payload = json!({
        "action": action,
        "status": status,
        "lastSeq": last.map(|event| event.seq),
        "lastKind": last.map(|event| event.kind.clone()),
        "errorCode": error_code,
    });
    if let Some(object) = extra.as_object_mut() {
        for (key, value) in object.iter() {
            recovery_payload
                .as_object_mut()
                .expect("recovery payload is an object")
                .insert(key.clone(), value.clone());
        }
    }
    append_in_tx(
        &tx,
        session_id,
        KIND_RECOVERY,
        Some(turn_id),
        recovery_payload,
    )?;
    append_in_tx(
        &tx,
        session_id,
        KIND_TURN_FINISHED,
        Some(turn_id),
        json!({
            "status": status,
            "errorCode": error_code,
            "recovered": true,
        }),
    )?;
    tx.commit()?;
    Ok(Some(RecoveryOutcome {
        session_id: session_id.to_string(),
        turn_id: turn_id.to_string(),
        action: action.to_string(),
        status: status.to_string(),
        tool_call_id: extra
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::to_string),
        message_id: extra
            .get("messageId")
            .and_then(Value::as_str)
            .map(str::to_string),
    }))
}

fn recover_turn(db: &Database, session_id: &str, turn_id: &str) -> Result<Option<RecoveryOutcome>> {
    let events = raw_events(db, session_id)?;
    let start = events.iter().position(|event| {
        event.kind == KIND_TURN_STARTED && event.turn_id.as_deref() == Some(turn_id)
    });
    let Some(start) = start else {
        return finish_recovered_turn(
            db,
            session_id,
            turn_id,
            "aborted",
            Some("TURN_ABORTED"),
            "legacy_turn_aborted",
            None,
            json!({}),
        );
    };
    let turn_events: Vec<&RawEvent> = events[start..].iter().collect();
    let Some(last) = turn_events.last().copied() else {
        return finish_recovered_turn(
            db,
            session_id,
            turn_id,
            "aborted",
            Some("TURN_ABORTED"),
            "legacy_turn_aborted",
            None,
            json!({}),
        );
    };

    // Find tool calls that started but never committed a matching result.
    let mut pending: Vec<(String, String)> = Vec::new();
    for event in &turn_events {
        match event.kind.as_str() {
            KIND_TOOL_CALL => {
                let call_id = event
                    .payload
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let tool_name = event
                    .payload
                    .get("toolName")
                    .and_then(Value::as_str)
                    .unwrap_or("?")
                    .to_string();
                if !call_id.is_empty() {
                    pending.push((call_id, tool_name));
                }
            }
            KIND_TOOL_RESULT => {
                let call_id = event
                    .payload
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                pending.retain(|(candidate, _)| candidate != call_id);
            }
            _ => {}
        }
    }
    let last_kind = last.kind.as_str();
    let pending_phase = matches!(
        last_kind,
        KIND_TOOL_CALL | KIND_PERMISSION_REQUESTED | KIND_PERMISSION_RESOLVED | KIND_ERROR
    );
    if !pending.is_empty() && pending_phase {
        let tool_ids: Vec<String> = pending.iter().map(|(id, _)| id.clone()).collect();
        let tool_names: Vec<String> = pending.iter().map(|(_, name)| name.clone()).collect();
        let last_tool = pending.last().cloned();
        let _ = mark_tools_interrupted(db, session_id, &tool_ids).unwrap_or(0);
        return finish_recovered_turn(
            db,
            session_id,
            turn_id,
            "interrupted",
            Some("TURN_INTERRUPTED"),
            "tool_interrupted",
            Some(last),
            json!({
                "toolCallId": last_tool.as_ref().map(|(id, _)| id.clone()),
                "toolName": last_tool.as_ref().map(|(_, name)| name.clone()),
                "toolCallIds": tool_ids,
                "toolNames": tool_names,
            }),
        );
    }

    if last_kind == KIND_MODEL_RESPONSE {
        let payload = &last.payload;
        let message_id = payload
            .get("messageId")
            .and_then(Value::as_str)
            .or_else(|| {
                payload
                    .get("messageRef")
                    .and_then(|reference| reference.get("id"))
                    .and_then(Value::as_str)
            })
            .map(str::to_string);
        let response_status = payload
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("complete");
        let has_tool_calls = payload
            .get("hasToolCalls")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let response_error = payload
            .get("errorCode")
            .and_then(Value::as_str)
            .map(str::to_string);

        let inflight = transcripts::read_inflight(db.data_dir(), session_id)?;
        if let Some(inflight) = inflight {
            let matches = message_id
                .as_deref()
                .is_some_and(|expected| expected == inflight.message.id);
            if matches {
                transcripts::remove_inflight(db.data_dir(), session_id)?;
                let mut record = inflight.message;
                let promoted_status = match response_status {
                    "error" => "error",
                    "aborted" => "aborted",
                    _ => "complete",
                };
                let mut meta = match record.meta.take() {
                    Some(Value::Object(map)) => map,
                    _ => serde_json::Map::new(),
                };
                meta.insert("status".into(), json!(promoted_status));
                record.meta = Some(Value::Object(meta));
                let promoted_id = record.id.clone();
                let ui = crate::sessions::record_to_ui(record);
                crate::sessions::append_message(db, session_id, &ui, Some(turn_id))?;
                let (status, error_code) = if response_status == "complete" && !has_tool_calls {
                    ("completed", None)
                } else if response_status == "error" {
                    (
                        "error",
                        Some(
                            response_error
                                .clone()
                                .unwrap_or_else(|| "PROVIDER_ERROR".into()),
                        ),
                    )
                } else {
                    ("interrupted", Some("TURN_INTERRUPTED".to_string()))
                };
                return finish_recovered_turn(
                    db,
                    session_id,
                    turn_id,
                    status,
                    error_code.as_deref(),
                    "append_model_response",
                    Some(last),
                    json!({
                        "messageId": promoted_id,
                        "hasToolCalls": has_tool_calls,
                    }),
                );
            }
        }
        let action = if message_id.is_none() {
            "model_response_missing"
        } else {
            "model_response_checkpoint_missing"
        };
        return finish_recovered_turn(
            db,
            session_id,
            turn_id,
            "interrupted",
            Some("TURN_INTERRUPTED"),
            action,
            Some(last),
            json!({ "messageId": message_id }),
        );
    }

    let action = if last_kind == KIND_MODEL_REQUEST {
        "model_request_interrupted"
    } else {
        "turn_interrupted"
    };
    finish_recovered_turn(
        db,
        session_id,
        turn_id,
        "interrupted",
        Some("TURN_INTERRUPTED"),
        action,
        Some(last),
        json!({}),
    )
}

/// Boot recovery for interrupted turns. Runs after migrations and before any
/// RPC is served. A turn with no recorded events keeps the legacy `aborted`
/// outcome; a turn whose last committed event is before a tool result marks
/// that tool interrupted and ends the turn without replaying it; a turn whose
/// last event is a model response promotes the checkpoint into a
/// `message.appended` row before closing the turn. Every recovery writes a
/// `recovery` event and a `turn.finished` event.
pub fn recover(db: &Database) -> Result<Vec<RecoveryOutcome>> {
    let turns = running_turns(db)?;
    let mut outcomes = Vec::new();
    for (turn_id, session_id) in turns {
        if !turn_still_running(db, &turn_id)? {
            continue;
        }
        match recover_turn(db, &session_id, &turn_id) {
            Ok(Some(outcome)) => {
                tracing::info!(
                    session_id = %outcome.session_id,
                    turn_id = %outcome.turn_id,
                    action = %outcome.action,
                    status = %outcome.status,
                    "recovered interrupted session turn"
                );
                outcomes.push(outcome);
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    %error,
                    "session event recovery failed for turn"
                );
                return Err(error);
            }
        }
    }
    Ok(outcomes)
}
