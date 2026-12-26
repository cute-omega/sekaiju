//! Resident background-agent RPC methods and `BackgroundAgent` tool result
//! shaping. Storage and scheduling live in `crate::background_agents`.

use std::time::Instant;

use serde_json::{json, Value};

use super::{rpc_err, AppState, JsonRpcError};
use crate::background_agents::{self, BackgroundAgentError};
use crate::tools::{ToolsExecuteParams, ToolsExecuteResult};

#[cfg(test)]
#[path = "background_agents_tests.rs"]
mod tests;

fn map_error(error: BackgroundAgentError) -> JsonRpcError {
    let code = error.code();
    let rpc_code = match code {
        "INVALID_ARGUMENT" | "LIMIT_EXCEEDED" => 1002,
        "NOT_FOUND" => 1007,
        "CONFLICT" => 1008,
        _ => 1000,
    };
    rpc_err(rpc_code, error.message(), code)
}

fn invalid_params(message: impl Into<String>) -> JsonRpcError {
    rpc_err(1002, message, "INVALID_PARAMS")
}

fn optional_str<'a>(params: &'a Value, key: &str) -> Result<Option<&'a str>, JsonRpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid_params(format!("{key} must be a string"))),
    }
}

fn require_id(params: &Value) -> Result<&str, JsonRpcError> {
    params
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_params("id required"))
}

fn now_param(params: &Value) -> Result<i64, JsonRpcError> {
    match params.get("now") {
        None | Some(Value::Null) => Ok(crate::db::now_ms()),
        Some(Value::Number(number)) => number
            .as_i64()
            .ok_or_else(|| invalid_params("now must be an integer timestamp")),
        Some(_) => Err(invalid_params("now must be an integer timestamp")),
    }
}

fn create_like(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_params("sessionId required"))?;
    let title = optional_str(params, "title")?;
    let instructions = optional_str(params, "instructions")?;
    let trigger = params.get("trigger");
    let now = now_param(params)?;
    let agent = background_agents::create(&st.db, session_id, title, instructions, trigger, now)
        .map_err(map_error)?;
    Ok(json!({ "agent": agent }))
}

fn update_like(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let id = require_id(params)?;
    let title = optional_str(params, "title")?;
    let instructions = optional_str(params, "instructions")?;
    let trigger = params.get("trigger");
    let now = now_param(params)?;
    let agent = background_agents::update(&st.db, id, title, instructions, trigger, now)
        .map_err(map_error)?;
    Ok(json!({ "agent": agent }))
}

pub fn handle(st: &AppState, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    match method {
        "backgroundAgent.list" => {
            let session_id = optional_str(&params, "sessionId")?;
            let agents = background_agents::list(&st.db, session_id).map_err(map_error)?;
            Ok(json!({ "agents": agents }))
        }
        "backgroundAgent.get" => {
            let id = require_id(&params)?;
            let agent = background_agents::get(&st.db, id)
                .map_err(map_error)?
                .ok_or_else(|| rpc_err(1007, "background agent not found", "NOT_FOUND"))?;
            Ok(json!({ "agent": agent }))
        }
        "backgroundAgent.create" => create_like(st, &params),
        "backgroundAgent.update" => update_like(st, &params),
        "backgroundAgent.pause" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            Ok(json!({ "agent": background_agents::pause(&st.db, id, now).map_err(map_error)? }))
        }
        "backgroundAgent.resume" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            Ok(json!({ "agent": background_agents::resume(&st.db, id, now).map_err(map_error)? }))
        }
        "backgroundAgent.stop" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            Ok(json!({ "agent": background_agents::stop(&st.db, id, now).map_err(map_error)? }))
        }
        "backgroundAgent.runNow" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            Ok(json!({ "agent": background_agents::run_now(&st.db, id, now).map_err(map_error)? }))
        }
        "backgroundAgent.delete" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            let ok = background_agents::delete(&st.db, id, now).map_err(map_error)?;
            Ok(json!({ "ok": ok }))
        }
        "backgroundAgent.due" => {
            let now = now_param(&params)?;
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value.clamp(1, 100) as usize)
                .unwrap_or(32);
            let ids = background_agents::due_ids(&st.db, now, limit).map_err(map_error)?;
            Ok(json!({ "ids": ids }))
        }
        "backgroundAgent.beginRun" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            let begun = background_agents::begin_run(&st.db, id, now).map_err(map_error)?;
            Ok(json!({
                "agent": begun.agent,
                "sessionId": begun.session_id,
                "prompt": begun.prompt,
                "runAt": begun.run_at,
            }))
        }
        "backgroundAgent.finishRun" => {
            let now = now_param(&params)?;
            let status = params
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let error_code = optional_str(&params, "errorCode")?;
            let report_text = optional_str(&params, "reportText")?;
            let result = if let Some(id) = params.get("id").and_then(Value::as_str) {
                background_agents::finish_run(
                    &st.db,
                    id.trim(),
                    status,
                    error_code,
                    report_text,
                    now,
                )
            } else if let Some(session_id) = params.get("sessionId").and_then(Value::as_str) {
                background_agents::finish_from_turn_end(
                    &st.db,
                    session_id.trim(),
                    status,
                    error_code,
                    now,
                )
            } else {
                return Err(invalid_params("id or sessionId required"));
            }
            .map_err(map_error)?;
            serde_json::to_value(result)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))
        }
        "backgroundAgent.failRun" => {
            let id = require_id(&params)?;
            let now = now_param(&params)?;
            let code = optional_str(&params, "errorCode")?.unwrap_or("BACKGROUND_DISPATCH_FAILED");
            let message =
                optional_str(&params, "error")?.unwrap_or("background turn did not start");
            let result =
                background_agents::finish_run(&st.db, id, "error", Some(code), Some(message), now)
                    .map_err(map_error)?;
            serde_json::to_value(result)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))
        }
        "backgroundAgent.lookupInternal" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| invalid_params("sessionId required"))?;
            let agent = background_agents::lookup_internal_session(&st.db, session_id)
                .map_err(map_error)?;
            Ok(json!({
                "agent": agent.as_ref(),
                "sessionId": agent.as_ref().map(|agent| agent.session_id.clone()),
            }))
        }
        _ => Err(rpc_err(1007, "unknown backgroundAgent method", "NOT_FOUND")),
    }
}

fn failure_result(
    p: &ToolsExecuteParams,
    code: &str,
    message: String,
    duration_ms: u64,
) -> ToolsExecuteResult {
    ToolsExecuteResult {
        tool_call_id: p.tool_call_id.clone(),
        ok: false,
        is_error: Some(true),
        content: json!({ "error": message, "code": code }),
        duration_ms,
        denied: None,
        error_code: Some(code.to_string()),
        command_shell_id: None,
    }
}

/// Execute one `BackgroundAgent` tool call for the owning session.
pub fn execute_tool(st: &AppState, p: &ToolsExecuteParams) -> ToolsExecuteResult {
    let started = Instant::now();
    match background_agents::execute_tool(&st.db, &p.session_id, &p.args) {
        Ok(content) => ToolsExecuteResult {
            tool_call_id: p.tool_call_id.clone(),
            ok: true,
            is_error: None,
            content,
            duration_ms: started.elapsed().as_millis() as u64,
            denied: None,
            error_code: None,
            command_shell_id: None,
        },
        Err(error) => {
            let code = error.code();
            failure_result(
                &p,
                code,
                error.message(),
                started.elapsed().as_millis() as u64,
            )
        }
    }
}
