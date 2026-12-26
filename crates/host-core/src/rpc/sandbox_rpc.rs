//! `sandbox.*` RPC methods: shared workspace lifecycle and session binding.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{rpc_err, JsonRpcError};
use crate::sandboxes::{self, OpenSessionOptions, SandboxError};
use crate::state::AppState;

pub(super) fn to_rpc(error: SandboxError) -> JsonRpcError {
    let rpc_code = match error.code.as_str() {
        "INVALID_ARGUMENT" => 1002,
        "NOT_FOUND" => 1007,
        "SANDBOX_ARCHIVED" | "SANDBOX_BUSY" | "SANDBOX_CONFIRMATION_REQUIRED" => 1008,
        _ => 1000,
    };
    rpc_err(rpc_code, error.message, &error.code)
}

fn invalid_params(message: impl Into<String>) -> JsonRpcError {
    rpc_err(1002, message, "INVALID_PARAMS")
}

fn sandbox_id_param(params: &Value) -> Result<&str, JsonRpcError> {
    params
        .get("sandboxId")
        .and_then(Value::as_str)
        .or_else(|| params.get("id").and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_params("sandboxId required"))
}

fn optional_str<'a>(params: &'a Value, key: &str) -> Result<Option<&'a str>, JsonRpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid_params(format!("{key} must be a string"))),
    }
}

pub(super) async fn handle(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "sandbox.list" => {
            let st = state.lock().await;
            let sandboxes = sandboxes::list(&st.db).map_err(to_rpc)?;
            Ok(json!({ "sandboxes": sandboxes }))
        }
        "sandbox.create" => {
            let name = optional_str(&params, "name")?.map(str::to_string);
            let sandbox = sandboxes::create(state, name.as_deref())
                .await
                .map_err(to_rpc)?;
            Ok(json!({ "sandbox": sandbox }))
        }
        "sandbox.rename" => {
            let id = sandbox_id_param(&params)?;
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid_params("name required"))?;
            let st = state.lock().await;
            let sandbox = sandboxes::rename(&st.db, id, name).map_err(to_rpc)?;
            Ok(json!({ "sandbox": sandbox }))
        }
        "sandbox.reset" => {
            let id = sandbox_id_param(&params)?;
            let confirmed = params
                .get("confirmed")
                .and_then(Value::as_bool)
                .or_else(|| params.get("confirm").and_then(Value::as_bool))
                .unwrap_or(false);
            let outcome = sandboxes::reset(state, id, confirmed)
                .await
                .map_err(to_rpc)?;
            serde_json::to_value(outcome).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
        }
        "sandbox.archive" => {
            let id = sandbox_id_param(&params)?;
            let st = state.lock().await;
            let sandbox = sandboxes::archive(&st.db, id).map_err(to_rpc)?;
            Ok(json!({ "sandbox": sandbox }))
        }
        "sandbox.openSession" => {
            let id = sandbox_id_param(&params)?;
            let options = OpenSessionOptions {
                title: optional_str(&params, "title")?.map(str::to_string),
                provider_id: optional_str(&params, "providerId")?.map(str::to_string),
                model_id: optional_str(&params, "modelId")?.map(str::to_string),
                mode: optional_str(&params, "mode")?.map(str::to_string),
                thinking_level: optional_str(&params, "thinkingLevel")?.map(str::to_string),
                permission_mode: optional_str(&params, "permissionMode")?.map(str::to_string),
            };
            let st = state.lock().await;
            let session = sandboxes::open_session(&st.db, id, options).map_err(to_rpc)?;
            Ok(json!({ "session": session }))
        }
        "sandbox.location" => {
            if let Some(session_id) = params.get("sessionId").and_then(Value::as_str) {
                let st = state.lock().await;
                let root = sandboxes::tool_root(&st.db, &st.data_dir, session_id)
                    .map_err(to_rpc)?
                    .ok_or_else(|| {
                        to_rpc(SandboxError::new(
                            "NOT_FOUND",
                            "session is not bound to a sandbox",
                        ))
                    })?;
                return Ok(json!({ "path": root }));
            }
            let id = sandbox_id_param(&params)?;
            let data_dir = state.lock().await.data_dir.clone();
            let root = sandboxes::root_path_for(&data_dir, id);
            if !root.is_dir() {
                return Err(to_rpc(SandboxError::new(
                    "SANDBOX_ROOT_MISSING",
                    "the sandbox workspace folder no longer exists",
                )));
            }
            Ok(json!({ "path": root }))
        }
        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}
