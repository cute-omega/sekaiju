//! `BackgroundAgent` tool schema and session-scoped action dispatch.

use super::*;
use serde_json::Value;

pub fn tool_definition() -> Value {
    json!({
        "name": "BackgroundAgent",
        "description": "Manage resident background agents bound to this conversation. A background agent wakes periodically on its trigger, runs its instructions in an internal session, and reports back into this conversation when each run ends (final answer up to 2000 characters). Actions: create {title, instructions, trigger{kind, spec?}}, update {id, title?, instructions?, trigger?}, pause {id}, resume {id}, stop {id}, run_now {id}, list {}. trigger.kind is manual, interval (spec seconds >= 60), or cron (spec five-field cron expression or JSON schedule with cadence hourly/daily/weekly). Instructions are required and at most 4000 characters. At most 8 background agents per conversation. Tool approval needs the normal permission flow; a background run never auto-approves tools that require approval.",
        "risk": "medium",
        "parameters": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "action": { "type": "string", "enum": ["create", "update", "pause", "resume", "stop", "run_now", "list"] },
                "id": { "type": "string" },
                "title": { "type": "string", "maxLength": MAX_TITLE_CHARS },
                "instructions": { "type": "string", "maxLength": MAX_INSTRUCTIONS_CHARS },
                "trigger": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "kind": { "type": "string", "enum": ["manual", "interval", "cron"] },
                        "spec": {}
                    },
                    "required": ["kind"]
                }
            },
            "required": ["action"]
        }
    })
}

fn require_field<'a>(
    object: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<&'a Value, BackgroundAgentError> {
    object
        .get(key)
        .ok_or_else(|| invalid(format!("BackgroundAgent.{key} is required")))
}

fn reject_unknown(
    object: &serde_json::Map<String, Value>,
    allowed: &[&str],
) -> Result<(), BackgroundAgentError> {
    if let Some(unknown) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(invalid(format!(
            "BackgroundAgent does not accept the `{unknown}` argument for this action"
        )));
    }
    Ok(())
}

fn owned_agent(
    db: &Database,
    session_id: &str,
    id: &str,
) -> Result<BackgroundAgent, BackgroundAgentError> {
    let agent = get(db, id)?.ok_or_else(|| {
        BackgroundAgentError::NotFound(format!("background agent not found: {id}"))
    })?;
    if agent.session_id != session_id {
        return Err(BackgroundAgentError::NotFound(format!(
            "background agent not found in this session: {id}"
        )));
    }
    Ok(agent)
}

/// Execute one `BackgroundAgent` tool call for the calling session. The owner
/// session comes from trusted transport arguments, never the tool payload.
pub fn execute_tool(
    db: &Database,
    session_id: &str,
    args: &Value,
) -> Result<Value, BackgroundAgentError> {
    execute_tool_at(db, session_id, args, now_ms())
}

pub fn execute_tool_at(
    db: &Database,
    session_id: &str,
    args: &Value,
    now: i64,
) -> Result<Value, BackgroundAgentError> {
    let object = args
        .as_object()
        .ok_or_else(|| invalid("BackgroundAgent arguments must be an object"))?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            invalid(
                "BackgroundAgent.action must be one of create, update, pause, resume, stop, run_now, list",
            )
        })?;
    match action {
        "create" => {
            reject_unknown(
                object,
                &["action", "title", "instructions", "trigger"],
            )?;
            let title = require_field(object, "title")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.title must be a string"))?;
            let instructions = require_field(object, "instructions")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.instructions must be a string"))?;
            let trigger = require_field(object, "trigger")?;
            let agent = create(db, session_id, Some(title), Some(instructions), Some(trigger), now)?;
            Ok(json!({ "agent": agent }))
        }
        "update" => {
            reject_unknown(
                object,
                &["action", "id", "title", "instructions", "trigger"],
            )?;
            let id = require_field(object, "id")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.id must be a string"))?;
            owned_agent(db, session_id, id)?;
            let title = object.get("title").and_then(Value::as_str);
            let instructions = object.get("instructions").and_then(Value::as_str);
            let trigger = object.get("trigger");
            if object.get("title").is_some() && title.is_none()
                || object.get("instructions").is_some() && instructions.is_none()
            {
                return Err(invalid(
                    "BackgroundAgent.title and instructions must be strings",
                ));
            }
            let agent = update(db, id, title, instructions, trigger, now)?;
            Ok(json!({ "agent": agent }))
        }
        "pause" => {
            reject_unknown(object, &["action", "id"])?;
            let id = require_field(object, "id")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.id must be a string"))?;
            owned_agent(db, session_id, id)?;
            Ok(json!({ "agent": pause(db, id, now)? }))
        }
        "resume" => {
            reject_unknown(object, &["action", "id"])?;
            let id = require_field(object, "id")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.id must be a string"))?;
            owned_agent(db, session_id, id)?;
            Ok(json!({ "agent": resume(db, id, now)? }))
        }
        "stop" => {
            reject_unknown(object, &["action", "id"])?;
            let id = require_field(object, "id")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.id must be a string"))?;
            owned_agent(db, session_id, id)?;
            Ok(json!({ "agent": stop(db, id, now)? }))
        }
        "run_now" => {
            reject_unknown(object, &["action", "id"])?;
            let id = require_field(object, "id")?
                .as_str()
                .ok_or_else(|| invalid("BackgroundAgent.id must be a string"))?;
            owned_agent(db, session_id, id)?;
            Ok(json!({ "agent": run_now(db, id, now)? }))
        }
        "list" => {
            reject_unknown(object, &["action"])?;
            Ok(json!({ "agents": list(db, Some(session_id))? }))
        }
        other => Err(invalid(format!(
            "unknown BackgroundAgent action {other:?}; expected create, update, pause, resume, stop, run_now, or list"
        ))),
    }
}
