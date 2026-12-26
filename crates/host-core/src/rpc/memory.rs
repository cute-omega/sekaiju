//! Long-term memory RPC methods and tool result shaping.
//!
//! Storage and validation live in `crate::memory`; this module only maps the
//! JSON-RPC/settings wire shapes and `tools.execute` outcomes.

use std::time::Instant;

use serde_json::{json, Value};

use super::{rpc_err, AppState, JsonRpcError};
use crate::memory::{self, MemoryError, MemoryFilter, SaveMemoryInput};
use crate::sessions;
use crate::tools::{ToolsExecuteParams, ToolsExecuteResult};

fn memory_rpc_err(error: MemoryError) -> JsonRpcError {
    let code = error.code();
    let rpc_code = match code {
        "INVALID_ARGUMENT" | "LIMIT_EXCEEDED" => 1002,
        "TOOL_DENIED" => 1003,
        "NOT_FOUND" => 1007,
        "CAPABILITY_UNAVAILABLE" => 1002,
        _ => 1000,
    };
    rpc_err(rpc_code, error.message(), code)
}

fn invalid_params(message: impl Into<String>) -> JsonRpcError {
    rpc_err(1002, message, "INVALID_PARAMS")
}

fn optional_string<'a>(params: &'a Value, key: &str) -> Result<Option<&'a str>, JsonRpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid_params(format!("{key} must be a string"))),
    }
}

fn optional_bool(params: &Value, key: &str) -> Result<Option<bool>, JsonRpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(invalid_params(format!("{key} must be a boolean"))),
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

fn project_path_param(params: &Value) -> Result<Option<&str>, JsonRpcError> {
    let path = optional_string(params, "projectPath")?;
    let legacy = optional_string(params, "project")?;
    if path.is_some() && legacy.is_some() && path != legacy {
        return Err(invalid_params(
            "project and projectPath must name the same project",
        ));
    }
    Ok(path.or(legacy))
}

fn handle_list(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let scope = optional_string(params, "scope")?
        .map(memory::normalize_scope)
        .transpose()
        .map_err(memory_rpc_err)?
        .map(|value| value.to_string());
    let project = project_path_param(params)?;
    let session_id = optional_string(params, "sessionId")?
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let mut filter_scope: Option<String> = None;
    let mut filter_project: Option<String> = None;
    let mut filter_session: Option<String> = None;
    match scope.as_deref() {
        Some("global") => filter_scope = Some("global".into()),
        Some("project") => {
            let path =
                project.ok_or_else(|| invalid_params("projectPath required for project scope"))?;
            let key = memory::canonical_project_key(path).map_err(memory_rpc_err)?;
            filter_scope = Some("project".into());
            filter_project = Some(key);
        }
        Some("session") => {
            let sid =
                session_id.ok_or_else(|| invalid_params("sessionId required for session scope"))?;
            filter_scope = Some("session".into());
            filter_session = Some(sid);
        }
        Some(_) => return Err(invalid_params("invalid memory scope")),
        None => {
            if let Some(path) = project {
                let key = memory::canonical_project_key(path).map_err(memory_rpc_err)?;
                filter_scope = Some("project".into());
                filter_project = Some(key);
            } else if let Some(sid) = session_id {
                filter_scope = Some("session".into());
                filter_session = Some(sid);
            }
        }
    }
    let entries = memory::list_entries(
        &st.db,
        MemoryFilter {
            scope: filter_scope.as_deref(),
            project_key: filter_project.as_deref(),
            session_id: filter_session.as_deref(),
        },
    )
    .map_err(memory_rpc_err)?;
    Ok(json!({ "entries": entries }))
}

fn handle_save(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("text required"))?;
    let kind = optional_string(params, "kind")?;
    let project = project_path_param(params)?;
    let session_id = optional_string(params, "sessionId")?
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let scope = match optional_string(params, "scope")?
        .map(memory::normalize_scope)
        .transpose()
        .map_err(memory_rpc_err)?
    {
        Some(value) => value,
        None if project.is_some() => "project".to_string(),
        None => "global".to_string(),
    };
    let project_key = if scope == "project" {
        let path =
            project.ok_or_else(|| invalid_params("projectPath required for project scope"))?;
        Some(memory::canonical_project_key(path).map_err(memory_rpc_err)?)
    } else {
        None
    };
    let session_key = if scope == "session" {
        Some(
            session_id
                .ok_or_else(|| invalid_params("sessionId required for session scope"))?
                .to_string(),
        )
    } else {
        None
    };
    let pinned = optional_bool(params, "pinned")?.unwrap_or(false);
    let outcome = memory::save(
        &st.db,
        SaveMemoryInput {
            text,
            kind,
            scope: &scope,
            project_key: project_key.as_deref(),
            session_id: session_key.as_deref(),
            pinned,
            source: Some("user"),
        },
        None,
    )
    .map_err(memory_rpc_err)?;
    Ok(json!({
        "entry": outcome.entry,
        "deduplicated": outcome.deduplicated,
    }))
}

fn handle_update(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let id = require_id(params)?;
    let text = optional_string(params, "text")?;
    let pinned = optional_bool(params, "pinned")?;
    if text.is_none() && pinned.is_none() {
        return Err(invalid_params("text or pinned required"));
    }
    let entry = memory::update(&st.db, id, text, pinned, None).map_err(memory_rpc_err)?;
    Ok(json!({ "entry": entry }))
}

fn handle_delete(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let id = require_id(params)?;
    let removed = memory::forget(&st.db, id, None).map_err(memory_rpc_err)?;
    Ok(json!({ "ok": true, "id": removed.id }))
}

fn handle_prompt(st: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_params("sessionId required"))?;
    let prompt = memory::prompt_section(&st.db, session_id).map_err(memory_rpc_err)?;
    Ok(json!({ "prompt": prompt }))
}

/// Dispatch the additive `memory.*` RPC namespace.
pub fn handle(st: &AppState, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    match method {
        "memory.list" => handle_list(st, &params),
        "memory.save" => handle_save(st, &params),
        "memory.update" => handle_update(st, &params),
        "memory.delete" => handle_delete(st, &params),
        "memory.prompt" => handle_prompt(st, &params),
        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}

fn failure_result(
    p: &ToolsExecuteParams,
    code: &str,
    message: String,
    duration_ms: u64,
    denied: bool,
) -> ToolsExecuteResult {
    ToolsExecuteResult {
        tool_call_id: p.tool_call_id.clone(),
        ok: false,
        is_error: Some(true),
        content: json!({ "error": message, "code": code }),
        duration_ms,
        denied: denied.then_some(true),
        error_code: Some(code.to_string()),
        command_shell_id: None,
    }
}

pub fn disabled_result(p: &ToolsExecuteParams, started: Instant) -> ToolsExecuteResult {
    failure_result(
        p,
        "CAPABILITY_UNAVAILABLE",
        "Memory is disabled in Settings".into(),
        started.elapsed().as_millis() as u64,
        false,
    )
}

/// Execute one `Memory` tool call against host-owned storage.
pub fn execute_tool(st: &AppState, p: &ToolsExecuteParams) -> ToolsExecuteResult {
    let started = Instant::now();
    let project_key = sessions::session_summary(&st.db, &p.session_id)
        .ok()
        .flatten()
        .and_then(|summary| summary.project_path)
        .and_then(|path| crate::db::canonical_project_path(&path));
    match memory::execute_tool(&st.db, &p.session_id, project_key.as_deref(), &p.args) {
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
                p,
                code,
                error.message(),
                started.elapsed().as_millis() as u64,
                code == "TOOL_DENIED",
            )
        }
    }
}
