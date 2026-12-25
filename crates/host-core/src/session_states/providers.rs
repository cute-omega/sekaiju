//! Plugin state resource providers (归元千树 Phase 6).
//!
//! The host owns state-tree semantics while plugin processes own their
//! out-of-directory resource snapshots. Provider callbacks are reached through
//! the Electron bridge (or a unit-test responder); headless hosts with no
//! bridge report declared providers as unmanaged and keep directory behavior.

use std::collections::{HashMap, HashSet};
use std::fs;
#[cfg(test)]
use std::future::Future;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Mutex};
use uuid::Uuid;

use super::env_overlay::{self, EnvOverlayEntry};
use super::{directory, ResourceDelta, StateResourceProviderSummary, StateRow};
use crate::db::Database;
use crate::plugins::{
    sanitize_id, state_resource_provider_key, DeclaredStateResourceProvider, PluginManager,
};
use crate::state::AppState;

pub(crate) const PROVIDER_CALL_TIMEOUT_MS: u64 = 10_000;
pub(crate) const MAX_PROVIDER_DELTA_PATHS: usize = 64;
pub(crate) const MAX_PROVIDER_UNMANAGED_ENTRIES: usize = 64;
const MAX_ITEM_CHARS: usize = 512;
const MAX_SNAPSHOT_REF_CHARS: usize = 2048;
const MAX_PROVIDER_RESULT_BYTES: usize = 1_000_000;

#[cfg(test)]
type BoxProviderFuture = Pin<Box<dyn Future<Output = std::result::Result<Value, String>> + Send>>;
#[cfg(test)]
type TestResponder = Arc<dyn Fn(Value) -> BoxProviderFuture + Send + Sync>;

#[derive(Debug, Clone)]
pub(crate) struct ActiveProvider {
    capabilities: Vec<String>,
}

impl ActiveProvider {
    fn from_declared(declared: &DeclaredStateResourceProvider) -> Self {
        Self {
            capabilities: declared.capabilities.clone(),
        }
    }

    pub(crate) fn has_capability(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|value| value == capability)
    }
}

#[derive(Debug)]
pub(super) enum ProviderCallError {
    Unavailable(String),
    Timeout(String),
    Failed(String),
    InvalidResult(String),
}

impl ProviderCallError {
    pub(crate) fn message(&self) -> String {
        match self {
            Self::Unavailable(message)
            | Self::Timeout(message)
            | Self::Failed(message)
            | Self::InvalidResult(message) => message.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct ProviderCallSpec {
    pub operation: String,
    pub session_id: String,
    pub root_key: String,
    pub workspace_path: String,
    pub storage_dir: String,
    pub target_state_id: Option<String>,
    pub parent_snapshot_ref: Option<String>,
    pub target_snapshot_ref: Option<String>,
    pub current_snapshot_ref: Option<String>,
    /// Current session environment overlay owned by this provider.
    pub environment: Vec<EnvOverlayEntry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderInvokeMessage {
    request_id: String,
    operation: String,
    provider: String,
    plugin_id: String,
    provider_id: String,
    title: String,
    capabilities: Vec<String>,
    session_id: String,
    root_key: String,
    workspace_path: String,
    storage_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_state_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_snapshot_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_snapshot_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_snapshot_ref: Option<String>,
    /// Current overlay entries, always present (empty array when none).
    environment: Vec<EnvOverlayEntry>,
    timeout_ms: u64,
}

pub(crate) enum ProviderWaiter {
    Rpc {
        request_id: String,
        rx: oneshot::Receiver<Value>,
    },
    #[cfg(test)]
    Test(BoxProviderFuture),
}

pub(crate) struct StartedProviderCall {
    pub waiter: ProviderWaiter,
    pub timeout_ms: u64,
}

pub(crate) struct StateResourceRuntime {
    rpc_tx: Option<mpsc::UnboundedSender<String>>,
    active: HashMap<String, ActiveProvider>,
    pending: HashMap<String, oneshot::Sender<Value>>,
    timeout_ms: u64,
    #[cfg(test)]
    test_responder: Option<TestResponder>,
}

impl Default for StateResourceRuntime {
    fn default() -> Self {
        Self {
            rpc_tx: None,
            active: HashMap::new(),
            pending: HashMap::new(),
            timeout_ms: PROVIDER_CALL_TIMEOUT_MS,
            #[cfg(test)]
            test_responder: None,
        }
    }
}

impl StateResourceRuntime {
    pub(crate) fn set_notifier(&mut self, tx: mpsc::UnboundedSender<String>) {
        self.rpc_tx = Some(tx);
    }

    pub(crate) fn shutdown(&mut self) {
        self.pending.clear();
        self.rpc_tx = None;
        self.active.clear();
        #[cfg(test)]
        {
            self.test_responder = None;
        }
    }

    pub(crate) fn configure(
        &mut self,
        declared: &[DeclaredStateResourceProvider],
        items: &[Value],
    ) -> std::result::Result<(Vec<String>, Vec<String>), String> {
        let mut next = HashMap::new();
        let mut accepted = Vec::new();
        let mut ignored = Vec::new();
        for item in items {
            let Some(obj) = item.as_object() else {
                return Err("providers entries must be objects".to_string());
            };
            let plugin_id = obj
                .get("pluginId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "provider pluginId is required".to_string())?;
            let provider_id = obj
                .get("providerId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "provider providerId is required".to_string())?;
            let capabilities = obj
                .get("capabilities")
                .and_then(Value::as_array)
                .ok_or_else(|| "provider capabilities must be an array".to_string())?
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_string)
                        .ok_or_else(|| "provider capabilities must be strings".to_string())
                })
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let key = state_resource_provider_key(plugin_id, provider_id);
            let Some(declared) = declared.iter().find(|candidate| candidate.key == key) else {
                ignored.push(key);
                continue;
            };
            let declared_set: HashSet<&str> =
                declared.capabilities.iter().map(String::as_str).collect();
            let runtime_set: HashSet<&str> = capabilities.iter().map(String::as_str).collect();
            if declared_set != runtime_set {
                ignored.push(key);
                continue;
            }
            next.insert(key.clone(), ActiveProvider::from_declared(declared));
            accepted.push(key);
        }
        self.active = next;
        Ok((accepted, ignored))
    }

    pub(crate) fn active_provider(&self, key: &str) -> Option<ActiveProvider> {
        self.active.get(key).cloned()
    }

    pub(crate) fn resolve(&mut self, request_id: &str, params: Value) -> bool {
        let Some(sender) = self.pending.remove(request_id) else {
            return false;
        };
        sender.send(params).is_ok()
    }

    pub(super) fn begin_invocation(
        &mut self,
        provider: &DeclaredStateResourceProvider,
        spec: &ProviderCallSpec,
    ) -> std::result::Result<StartedProviderCall, ProviderCallError> {
        if !self.active.contains_key(&provider.key) {
            return Err(ProviderCallError::Unavailable(format!(
                "state resource provider {} is unavailable",
                provider.key
            )));
        }
        let timeout_ms = self.timeout_ms;
        let request_id = Uuid::new_v4().to_string();
        let message = ProviderInvokeMessage {
            request_id: request_id.clone(),
            operation: spec.operation.clone(),
            provider: provider.key.clone(),
            plugin_id: provider.plugin_id.clone(),
            provider_id: provider.provider_id.clone(),
            title: provider.title.clone(),
            capabilities: provider.capabilities.clone(),
            session_id: spec.session_id.clone(),
            root_key: spec.root_key.clone(),
            workspace_path: spec.workspace_path.clone(),
            storage_dir: spec.storage_dir.clone(),
            target_state_id: spec.target_state_id.clone(),
            parent_snapshot_ref: spec.parent_snapshot_ref.clone(),
            target_snapshot_ref: spec.target_snapshot_ref.clone(),
            current_snapshot_ref: spec.current_snapshot_ref.clone(),
            environment: spec.environment.clone(),
            timeout_ms,
        };
        let params = serde_json::to_value(&message).map_err(|error| {
            ProviderCallError::Failed(format!("serialize provider request failed: {error}"))
        })?;
        #[cfg(test)]
        if let Some(responder) = self.test_responder.clone() {
            return Ok(StartedProviderCall {
                waiter: ProviderWaiter::Test(responder(params)),
                timeout_ms,
            });
        }
        let Some(tx) = self.rpc_tx.clone() else {
            return Err(ProviderCallError::Unavailable(format!(
                "state resource provider runtime is unavailable for {}",
                provider.key
            )));
        };
        let (reply_tx, rx) = oneshot::channel();
        self.pending.insert(request_id.clone(), reply_tx);
        let notification = json!({
            "jsonrpc": "2.0",
            "method": "stateResources.invoke",
            "params": params,
        });
        if tx.send(format!("{notification}\n")).is_err() {
            self.pending.remove(&request_id);
            return Err(ProviderCallError::Unavailable(
                "host notification transport is closed".to_string(),
            ));
        }
        Ok(StartedProviderCall {
            waiter: ProviderWaiter::Rpc { request_id, rx },
            timeout_ms,
        })
    }

    #[cfg(test)]
    pub(crate) fn install_test_bridge<F>(
        &mut self,
        declared: &[DeclaredStateResourceProvider],
        responder: F,
        timeout_ms: u64,
    ) -> Vec<String>
    where
        F: Fn(Value) -> BoxProviderFuture + Send + Sync + 'static,
    {
        self.timeout_ms = timeout_ms;
        self.test_responder = Some(Arc::new(responder));
        self.active = declared
            .iter()
            .map(|item| (item.key.clone(), ActiveProvider::from_declared(item)))
            .collect();
        self.active.keys().cloned().collect()
    }
}

async fn cleanup_pending(state: &Arc<Mutex<AppState>>, request_id: &str) {
    let mut st = state.lock().await;
    st.state_resources.pending.remove(request_id);
}

fn parse_resolve_payload(params: Value) -> std::result::Result<Value, ProviderCallError> {
    let Some(obj) = params.as_object() else {
        return Err(ProviderCallError::Failed(
            "provider response envelope must be an object".to_string(),
        ));
    };
    if obj.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(obj.get("result").cloned().unwrap_or(Value::Null));
    }
    let message = obj
        .get("error")
        .and_then(|error| {
            if let Some(text) = error.as_str() {
                return Some(text.to_string());
            }
            let object = error.as_object()?;
            let code = object.get("code").and_then(Value::as_str);
            let message = object
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("provider callback failed");
            Some(match code {
                Some(code) if !code.is_empty() => format!("{code}: {message}"),
                _ => message.to_string(),
            })
        })
        .unwrap_or_else(|| "provider callback failed".to_string());
    Err(ProviderCallError::Failed(message))
}

pub(super) async fn finish_invocation(
    state: &Arc<Mutex<AppState>>,
    started: StartedProviderCall,
) -> std::result::Result<Value, ProviderCallError> {
    let timeout_ms = started.timeout_ms.max(1);
    let timeout = Duration::from_millis(timeout_ms);
    match started.waiter {
        ProviderWaiter::Rpc { request_id, rx } => match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(params)) => parse_resolve_payload(params),
            Ok(Err(_)) => {
                cleanup_pending(state, &request_id).await;
                Err(ProviderCallError::Failed(
                    "provider callback channel closed".to_string(),
                ))
            }
            Err(_) => {
                cleanup_pending(state, &request_id).await;
                Err(ProviderCallError::Timeout(format!(
                    "provider callback timed out after {timeout_ms} ms"
                )))
            }
        },
        #[cfg(test)]
        ProviderWaiter::Test(future) => match tokio::time::timeout(timeout, future).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(message)) => Err(ProviderCallError::Failed(message)),
            Err(_) => Err(ProviderCallError::Timeout(format!(
                "provider callback timed out after {timeout_ms} ms"
            ))),
        },
    }
}

/// Truncate a string by character count without exposing oversized payloads.
fn bounded_text(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    value.chars().take(max_chars).collect()
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedProviderResult {
    pub managed: bool,
    pub changed: bool,
    pub snapshot_ref: Option<String>,
    pub delta: ResourceDelta,
    pub unmanaged: super::ProviderUnmanagedSummary,
    /// Present only when restore returned an explicit replacement overlay.
    pub environment: Option<Vec<EnvOverlayEntry>>,
}

fn parse_path_list(
    object: &serde_json::Map<String, Value>,
    field: &str,
    provider: &str,
) -> std::result::Result<(Vec<String>, usize, bool), String> {
    let Some(value) = object.get(field) else {
        return Ok((Vec::new(), 0, false));
    };
    if value.is_null() {
        return Ok((Vec::new(), 0, false));
    }
    let entries = value
        .as_array()
        .ok_or_else(|| format!("provider {provider} delta.{field} must be an array"))?;
    let count = entries.len();
    let mut out = Vec::new();
    for entry in entries.iter().take(MAX_PROVIDER_DELTA_PATHS) {
        let text = entry
            .as_str()
            .ok_or_else(|| format!("provider {provider} delta.{field} entries must be strings"))?;
        out.push(bounded_text(text, MAX_ITEM_CHARS));
    }
    Ok((out, count, count > MAX_PROVIDER_DELTA_PATHS))
}

fn parse_delta(
    value: Option<&Value>,
    provider: &str,
) -> std::result::Result<ResourceDelta, String> {
    let Some(value) = value else {
        return Ok(ResourceDelta::default());
    };
    if value.is_null() {
        return Ok(ResourceDelta::default());
    }
    let object = value
        .as_object()
        .ok_or_else(|| format!("provider {provider} delta must be an object"))?;
    let (added, added_count, added_truncated) = parse_path_list(object, "added", provider)?;
    let (modified, modified_count, modified_truncated) =
        parse_path_list(object, "modified", provider)?;
    let (deleted, deleted_count, deleted_truncated) = parse_path_list(object, "deleted", provider)?;
    let truncated = object.get("truncated").and_then(Value::as_bool) == Some(true)
        || added_truncated
        || modified_truncated
        || deleted_truncated;
    Ok(ResourceDelta {
        added,
        modified,
        deleted,
        added_count,
        modified_count,
        deleted_count,
        truncated,
    })
}

fn parse_unmanaged(
    value: Option<&Value>,
    provider: &str,
) -> std::result::Result<super::ProviderUnmanagedSummary, String> {
    let Some(value) = value else {
        return Ok(Default::default());
    };
    if value.is_null() {
        return Ok(Default::default());
    }
    let object = value
        .as_object()
        .ok_or_else(|| format!("provider {provider} unmanaged must be an object"))?;
    let (entries, count, truncated) = match object.get("entries") {
        None | Some(Value::Null) => (Vec::new(), 0, false),
        Some(Value::Array(items)) => {
            let count = items.len();
            let mut entries = Vec::new();
            for item in items.iter().take(MAX_PROVIDER_UNMANAGED_ENTRIES) {
                let text = item.as_str().ok_or_else(|| {
                    format!("provider {provider} unmanaged.entries must be strings")
                })?;
                entries.push(bounded_text(text, MAX_ITEM_CHARS));
            }
            (entries, count, count > MAX_PROVIDER_UNMANAGED_ENTRIES)
        }
        Some(_) => {
            return Err(format!(
                "provider {provider} unmanaged.entries must be an array"
            ))
        }
    };
    let note = match object.get("note") {
        None | Some(Value::Null) => None,
        Some(Value::String(note)) => Some(bounded_text(note, MAX_ITEM_CHARS)),
        Some(_) => {
            return Err(format!(
                "provider {provider} unmanaged.note must be a string"
            ))
        }
    };
    Ok(super::ProviderUnmanagedSummary {
        entries,
        count,
        truncated: object.get("truncated").and_then(Value::as_bool) == Some(true) || truncated,
        note,
    })
}

pub(crate) fn parse_provider_result(
    value: &Value,
    provider: &str,
) -> std::result::Result<ParsedProviderResult, String> {
    let encoded_len = serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    if encoded_len > MAX_PROVIDER_RESULT_BYTES {
        return Err(format!(
            "provider {provider} result exceeds {MAX_PROVIDER_RESULT_BYTES} bytes"
        ));
    }
    let object = value
        .as_object()
        .ok_or_else(|| format!("provider {provider} result must be an object"))?;
    let managed = object
        .get("managed")
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("provider {provider} result.managed must be a boolean"))?;
    let changed = object
        .get("changed")
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("provider {provider} result.changed must be a boolean"))?;
    let snapshot_ref = match object.get("snapshotRef") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > MAX_SNAPSHOT_REF_CHARS
                || trimmed.chars().any(|ch| matches!(ch, '\0' | '\n' | '\r'))
            {
                return Err(format!(
                    "provider {provider} snapshotRef is invalid or too long"
                ));
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => {
            return Err(format!(
                "provider {provider} result.snapshotRef must be a string or null"
            ))
        }
    };
    if managed && snapshot_ref.is_none() {
        return Err(format!(
            "provider {provider} result managed=true requires snapshotRef"
        ));
    }
    let delta = parse_delta(object.get("delta"), provider)?;
    let unmanaged = parse_unmanaged(object.get("unmanaged"), provider)?;
    let environment = match object.get("environment") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            env_overlay::parse_env_overlay_entries(
                value,
                &format!("provider {provider} result environment"),
            )
            .map_err(|message| format!("provider {provider} result invalid: {message}"))?,
        ),
    };
    Ok(ParsedProviderResult {
        managed,
        changed,
        snapshot_ref,
        delta,
        unmanaged,
        environment,
    })
}

pub(crate) fn provider_storage_dir(data_dir: &Path, plugin_id: &str, provider_id: &str) -> PathBuf {
    directory::snapshots_root(data_dir)
        .join("providers")
        .join(sanitize_id(plugin_id))
        .join(sanitize_id(provider_id))
}

fn unmanaged_summary(
    declared: &DeclaredStateResourceProvider,
    note: &str,
) -> StateResourceProviderSummary {
    StateResourceProviderSummary {
        provider: declared.key.clone(),
        plugin_id: declared.plugin_id.clone(),
        provider_id: declared.provider_id.clone(),
        title: declared.title.clone(),
        capabilities: declared.capabilities.clone(),
        status: "unmanaged".to_string(),
        managed: false,
        changed: false,
        snapshot_ref: None,
        delta: ResourceDelta::default(),
        unmanaged: super::ProviderUnmanagedSummary {
            entries: Vec::new(),
            count: 0,
            truncated: false,
            note: Some(note.to_string()),
        },
        error: None,
    }
}

fn incomplete_summary(
    declared: &DeclaredStateResourceProvider,
    message: String,
) -> StateResourceProviderSummary {
    StateResourceProviderSummary {
        provider: declared.key.clone(),
        plugin_id: declared.plugin_id.clone(),
        provider_id: declared.provider_id.clone(),
        title: declared.title.clone(),
        capabilities: declared.capabilities.clone(),
        status: "incomplete".to_string(),
        managed: false,
        changed: false,
        snapshot_ref: None,
        delta: ResourceDelta::default(),
        unmanaged: Default::default(),
        error: Some(bounded_text(&message, 1024)),
    }
}

fn summary_from_result(
    declared: &DeclaredStateResourceProvider,
    parsed: ParsedProviderResult,
    is_root: bool,
) -> StateResourceProviderSummary {
    if !parsed.managed {
        return StateResourceProviderSummary {
            provider: declared.key.clone(),
            plugin_id: declared.plugin_id.clone(),
            provider_id: declared.provider_id.clone(),
            title: declared.title.clone(),
            capabilities: declared.capabilities.clone(),
            status: "unmanaged".to_string(),
            managed: false,
            changed: false,
            snapshot_ref: None,
            delta: ResourceDelta::default(),
            unmanaged: parsed.unmanaged,
            error: None,
        };
    }
    StateResourceProviderSummary {
        provider: declared.key.clone(),
        plugin_id: declared.plugin_id.clone(),
        provider_id: declared.provider_id.clone(),
        title: declared.title.clone(),
        capabilities: declared.capabilities.clone(),
        status: "complete".to_string(),
        managed: true,
        changed: !is_root && parsed.changed,
        snapshot_ref: parsed.snapshot_ref,
        delta: parsed.delta,
        unmanaged: parsed.unmanaged,
        error: None,
    }
}

pub(crate) fn declared_providers(plugins: &PluginManager) -> Vec<DeclaredStateResourceProvider> {
    plugins.declared_state_resource_providers()
}

/// Persist each provider result as a resource row plus a state link. Returns
/// the summaries unchanged so callers can fold them into the state summary.
pub(crate) fn insert_provider_summaries(
    conn: &Connection,
    state_id: &str,
    session_id: &str,
    root_key: &str,
    summaries: &[StateResourceProviderSummary],
    now: i64,
) -> Result<()> {
    if summaries.is_empty() {
        return Ok(());
    }
    for summary in summaries {
        let resource_id = Uuid::new_v4().to_string();
        let summary_json = serde_json::to_string(summary)?;
        conn.execute(
            "INSERT INTO session_state_resources
                (id, session_id, provider, root_key, commit_hash, tree_hash, created_at,
                 snapshot_ref, status, summary_json)
             VALUES (?1, ?2, ?3, ?4, '', '', ?5, ?6, ?7, ?8)",
            params![
                resource_id,
                session_id,
                summary.provider,
                root_key,
                now,
                summary.snapshot_ref.as_deref().unwrap_or(""),
                summary.status,
                summary_json
            ],
        )?;
        conn.execute(
            "INSERT INTO session_state_provider_resources
                (state_id, provider, resource_snapshot_id)
             VALUES (?1, ?2, ?3)",
            params![state_id, summary.provider, resource_id],
        )?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub(super) struct StoredProviderResource {
    pub provider: String,
    pub snapshot_ref: String,
    pub status: String,
    pub summary: StateResourceProviderSummary,
}

pub(super) fn list_provider_resources(
    conn: &Connection,
    state_id: &str,
) -> Result<Vec<StoredProviderResource>> {
    let mut stmt = conn.prepare_cached(
        "SELECT r.provider, r.snapshot_ref, r.status, r.summary_json
         FROM session_state_provider_resources l
         JOIN session_state_resources r ON r.id = l.resource_snapshot_id
         WHERE l.state_id = ?1
         ORDER BY r.provider",
    )?;
    let rows = stmt.query_map(params![state_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (provider, snapshot_ref, status, summary_json) = row?;
        let summary: StateResourceProviderSummary = serde_json::from_str(&summary_json)
            .with_context(|| format!("decode stored provider summary for {provider}"))?;
        out.push(StoredProviderResource {
            provider,
            snapshot_ref,
            status,
            summary,
        });
    }
    Ok(out)
}

/// Copy immutable provider resource references into a new state (fork root).
pub(super) fn copy_provider_links(
    conn: &Connection,
    source_state_id: &str,
    target_state_id: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO session_state_provider_resources
            (state_id, provider, resource_snapshot_id)
         SELECT ?2, provider, resource_snapshot_id
         FROM session_state_provider_resources WHERE state_id = ?1",
        params![source_state_id, target_state_id],
    )?;
    Ok(())
}

/// Summaries for a fork root: preserve provider identity and snapshot facts,
/// but a root has no parent transition so changed/delta are reset.
pub(super) fn fork_root_provider_summaries(
    conn: &Connection,
    target_state_id: &str,
) -> Result<Vec<StateResourceProviderSummary>> {
    Ok(list_provider_resources(conn, target_state_id)?
        .into_iter()
        .map(|stored| {
            let mut summary = stored.summary;
            summary.changed = false;
            summary.delta = ResourceDelta::default();
            summary
        })
        .collect())
}

pub(super) fn nearest_provider_snapshot(
    db: &Database,
    session_id: &str,
    parent: Option<&StateRow>,
    provider: &str,
) -> Result<Option<String>> {
    let mut current = parent.cloned();
    while let Some(row) = current {
        let snapshot: Option<String> = db
            .conn()
            .prepare_cached(
                "SELECT r.snapshot_ref
                 FROM session_state_provider_resources l
                 JOIN session_state_resources r ON r.id = l.resource_snapshot_id
                 WHERE l.state_id = ?1 AND l.provider = ?2
                   AND r.status = 'complete' AND r.snapshot_ref != ''
                 LIMIT 1",
            )?
            .query_row(params![row.id, provider], |row| row.get(0))
            .ok();
        if snapshot.is_some() {
            return Ok(snapshot);
        }
        current = match row.parent_state_id.as_deref() {
            Some(parent_id) => super::state_by_id(db, session_id, parent_id)?,
            None => None,
        };
    }
    Ok(None)
}

pub(super) struct CaptureProvidersInput<'a> {
    pub state: &'a Arc<Mutex<AppState>>,
    pub session_id: &'a str,
    pub new_state_id: &'a str,
    pub data_dir: &'a Path,
    pub root_key: &'a str,
    pub workspace_path: &'a str,
    pub parent: Option<&'a StateRow>,
    pub is_root: bool,
}

/// Capture every declared provider. Unavailable providers become explicit
/// unmanaged summaries; active callback failures become incomplete summaries
/// and are returned as capture errors without aborting the state row.
pub(super) async fn capture_providers(
    input: CaptureProvidersInput<'_>,
) -> (Vec<StateResourceProviderSummary>, Vec<String>) {
    let declared = {
        let st = input.state.lock().await;
        declared_providers(&st.plugins)
    };
    if declared.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let declared_keys: Vec<String> = declared.iter().map(|item| item.key.clone()).collect();
    let mut summaries: Vec<Option<StateResourceProviderSummary>> = vec![None; declared.len()];
    let mut capture_errors = Vec::new();
    let mut pending_calls: Vec<(usize, DeclaredStateResourceProvider, ProviderCallSpec)> =
        Vec::new();
    for (index, declared) in declared.into_iter().enumerate() {
        if input.root_key.is_empty() || input.workspace_path.is_empty() {
            summaries[index] = Some(unmanaged_summary(
                &declared,
                "workspace directory is unavailable",
            ));
            continue;
        }
        let active = {
            let st = input.state.lock().await;
            st.state_resources.active_provider(&declared.key)
        };
        let Some(active) = active else {
            summaries[index] = Some(unmanaged_summary(
                &declared,
                "plugin resource provider runtime is unavailable",
            ));
            continue;
        };
        if !active.has_capability("capture") {
            summaries[index] = Some(unmanaged_summary(
                &declared,
                "provider does not declare capture capability",
            ));
            continue;
        }
        let (parent_snapshot_ref, environment) = {
            let st = input.state.lock().await;
            let parent = match nearest_provider_snapshot(
                &st.db,
                input.session_id,
                input.parent,
                &declared.key,
            ) {
                Ok(value) => value,
                Err(error) => {
                    let message = format!("read parent provider snapshot failed: {error}");
                    summaries[index] = Some(incomplete_summary(&declared, message.clone()));
                    capture_errors.push(format!("provider {}: {message}", declared.key));
                    continue;
                }
            };
            let environment = match env_overlay::provider_env_overlay(
                st.db.conn(),
                input.session_id,
                &declared.key,
            ) {
                Ok(entries) => entries,
                Err(error) => {
                    let message = format!("read provider environment overlay failed: {error}");
                    summaries[index] = Some(incomplete_summary(&declared, message.clone()));
                    capture_errors.push(format!("provider {}: {message}", declared.key));
                    continue;
                }
            };
            (parent, environment)
        };
        let storage_dir =
            provider_storage_dir(input.data_dir, &declared.plugin_id, &declared.provider_id);
        if let Err(error) = fs::create_dir_all(&storage_dir) {
            let message = format!("create provider storage directory failed: {error}");
            summaries[index] = Some(incomplete_summary(&declared, message.clone()));
            capture_errors.push(format!("provider {}: {message}", declared.key));
            continue;
        }
        pending_calls.push((
            index,
            declared,
            ProviderCallSpec {
                operation: "capture".to_string(),
                session_id: input.session_id.to_string(),
                root_key: input.root_key.to_string(),
                workspace_path: input.workspace_path.to_string(),
                storage_dir: storage_dir.to_string_lossy().to_string(),
                target_state_id: Some(input.new_state_id.to_string()),
                parent_snapshot_ref,
                target_snapshot_ref: None,
                current_snapshot_ref: None,
                environment,
            },
        ));
    }

    let mut started = Vec::new();
    for (index, declared, spec) in pending_calls {
        let begin = {
            let mut st = input.state.lock().await;
            st.state_resources.begin_invocation(&declared, &spec)
        };
        match begin {
            Ok(call) => started.push((index, declared, call)),
            Err(error) => {
                let summary = match error {
                    ProviderCallError::Unavailable(message) => {
                        unmanaged_summary(&declared, &message)
                    }
                    other => {
                        let message = other.message();
                        capture_errors.push(format!("provider {}: {message}", declared.key));
                        incomplete_summary(&declared, message)
                    }
                };
                summaries[index] = Some(summary);
            }
        }
    }

    let mut tasks = tokio::task::JoinSet::new();
    for (index, declared, call) in started {
        let state = input.state.clone();
        tasks.spawn(async move {
            let outcome = finish_invocation(&state, call).await;
            (index, declared, outcome)
        });
    }
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok((index, declared, outcome)) => match outcome {
                Ok(value) => match parse_provider_result(&value, &declared.key) {
                    Ok(parsed) => {
                        summaries[index] =
                            Some(summary_from_result(&declared, parsed, input.is_root));
                    }
                    Err(message) => {
                        capture_errors.push(format!("provider {}: {message}", declared.key));
                        summaries[index] = Some(incomplete_summary(&declared, message));
                    }
                },
                Err(error) => match error {
                    ProviderCallError::Unavailable(message) => {
                        summaries[index] = Some(unmanaged_summary(&declared, &message));
                    }
                    other => {
                        let message = other.message();
                        capture_errors.push(format!("provider {}: {message}", declared.key));
                        summaries[index] = Some(incomplete_summary(&declared, message));
                    }
                },
            },
            Err(error) => {
                capture_errors.push(format!("provider capture task failed: {error}"));
            }
        }
    }

    let mut out = Vec::new();
    for item in summaries.into_iter().flatten() {
        out.push(item);
    }
    let mut final_order = Vec::with_capacity(out.len());
    // Keep stable declared order via provider keys.
    for key in declared_keys {
        if let Some(position) = out.iter().position(|summary| summary.provider == key) {
            final_order.push(out.remove(position));
        }
    }
    final_order.extend(out);
    (final_order, capture_errors)
}

/// Run one provider operation (diff or restore) for switch/fork.
pub(super) async fn invoke_single_provider(
    state: &Arc<Mutex<AppState>>,
    declared: &DeclaredStateResourceProvider,
    spec: ProviderCallSpec,
) -> std::result::Result<ParsedProviderResult, ProviderCallError> {
    let started = {
        let mut st = state.lock().await;
        st.state_resources.begin_invocation(declared, &spec)?
    };
    let value = finish_invocation(state, started).await?;
    parse_provider_result(&value, &declared.key).map_err(ProviderCallError::InvalidResult)
}

pub(super) fn declaration_for_key(
    plugins: &PluginManager,
    key: &str,
) -> Option<DeclaredStateResourceProvider> {
    declared_providers(plugins)
        .into_iter()
        .find(|item| item.key == key)
}

pub(super) fn ensure_provider_storage(
    data_dir: &Path,
    plugin_id: &str,
    provider_id: &str,
) -> Result<PathBuf> {
    let dir = provider_storage_dir(data_dir, plugin_id, provider_id);
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[derive(Debug, Clone)]
pub(super) struct ProviderDrift {
    pub provider: String,
    pub snapshot_ref: String,
    pub changed: bool,
    pub delta: ResourceDelta,
}

/// Compare each managed provider snapshot in the target state with the live
/// resource via the provider's `diff` callback.
pub(super) async fn check_target_provider_drift(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    data_dir: &Path,
    target_state_id: &str,
    root_key: &str,
    workspace_path: &str,
    current_head: &StateRow,
) -> std::result::Result<Vec<ProviderDrift>, super::restore::StateSwitchError> {
    let (target_refs, current_refs, declared) = {
        let st = state.lock().await;
        let target_refs = list_provider_resources(st.db.conn(), target_state_id)
            .map_err(|error| super::restore::StateSwitchError::Internal(error))?;
        let current_refs = list_provider_resources(st.db.conn(), &current_head.id)
            .map_err(|error| super::restore::StateSwitchError::Internal(error))?;
        let declared = declared_providers(&st.plugins);
        (target_refs, current_refs, declared)
    };
    let mut drifts = Vec::new();
    for stored in target_refs {
        if stored.status != "complete" || !stored.summary.managed || stored.snapshot_ref.is_empty()
        {
            continue;
        }
        let Some(declared) = declared
            .iter()
            .find(|candidate| candidate.key == stored.provider)
            .cloned()
        else {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} is unavailable",
                stored.provider
            )));
        };
        let active = {
            let st = state.lock().await;
            st.state_resources.active_provider(&declared.key)
        };
        let Some(active) = active else {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} is unavailable",
                declared.key
            )));
        };
        if !active.has_capability("diff") {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} does not support diff",
                declared.key
            )));
        }
        let storage_dir =
            ensure_provider_storage(data_dir, &declared.plugin_id, &declared.provider_id).map_err(
                |error| {
                    super::restore::StateSwitchError::Incomplete(format!(
                        "state resource provider {} storage unavailable: {error}",
                        declared.key
                    ))
                },
            )?;
        let current_snapshot_ref = current_refs
            .iter()
            .find(|resource| {
                resource.provider == stored.provider
                    && resource.status == "complete"
                    && !resource.snapshot_ref.is_empty()
            })
            .map(|resource| resource.snapshot_ref.clone());
        let environment = {
            let st = state.lock().await;
            env_overlay::provider_env_overlay(st.db.conn(), session_id, &declared.key).map_err(
                |error| {
                    super::restore::StateSwitchError::Incomplete(format!(
                        "state resource provider {} environment unavailable: {error}",
                        declared.key
                    ))
                },
            )?
        };
        let spec = ProviderCallSpec {
            operation: "diff".to_string(),
            session_id: session_id.to_string(),
            root_key: root_key.to_string(),
            workspace_path: workspace_path.to_string(),
            storage_dir: storage_dir.to_string_lossy().to_string(),
            target_state_id: Some(target_state_id.to_string()),
            parent_snapshot_ref: None,
            target_snapshot_ref: Some(stored.snapshot_ref.clone()),
            current_snapshot_ref,
            environment,
        };
        let parsed = invoke_single_provider(state, &declared, spec)
            .await
            .map_err(|error| {
                super::restore::StateSwitchError::Incomplete(format!(
                    "state resource provider {} diff failed: {}",
                    declared.key,
                    error.message()
                ))
            })?;
        let changed = if parsed.managed { parsed.changed } else { true };
        drifts.push(ProviderDrift {
            provider: stored.provider,
            snapshot_ref: stored.snapshot_ref,
            changed,
            delta: parsed.delta,
        });
    }
    Ok(drifts)
}

fn merge_delta(target: &mut ResourceDelta, source: &ResourceDelta, provider_key: Option<&str>) {
    fn append_list(
        target: &mut Vec<String>,
        count: &mut usize,
        entries: &[String],
        truncated: &mut bool,
    ) {
        for entry in entries {
            if target.len() >= super::MAX_DELTA_PATHS {
                *truncated = true;
                break;
            }
            if !target.contains(entry) {
                target.push(entry.clone());
            }
        }
        *count += entries.len();
    }
    append_list(
        &mut target.added,
        &mut target.added_count,
        &source.added,
        &mut target.truncated,
    );
    append_list(
        &mut target.modified,
        &mut target.modified_count,
        &source.modified,
        &mut target.truncated,
    );
    append_list(
        &mut target.deleted,
        &mut target.deleted_count,
        &source.deleted,
        &mut target.truncated,
    );
    if source.added.is_empty() && source.modified.is_empty() && source.deleted.is_empty() {
        if let Some(key) = provider_key {
            if target.modified.len() < super::MAX_DELTA_PATHS {
                if !target.modified.contains(&key.to_string()) {
                    target.modified.push(key.to_string());
                }
            } else {
                target.truncated = true;
            }
            target.modified_count += 1;
        }
    }
    target.truncated |= source.truncated;
}

pub(super) fn build_provider_conflict(
    directory_delta: Option<ResourceDelta>,
    actual_tree_hash: String,
    expected_tree_hash: String,
    drifts: &[ProviderDrift],
) -> Option<super::restore::StateConflict> {
    let provider_conflict = drifts.iter().any(|drift| drift.changed);
    if directory_delta.is_none() && !provider_conflict {
        return None;
    }
    let mut changed_paths = ResourceDelta::default();
    let mut paths: Vec<String> = Vec::new();
    let mut paths_truncated = false;
    fn push_path(paths: &mut Vec<String>, value: &str, truncated: &mut bool) {
        if paths.len() >= super::MAX_DELTA_PATHS {
            *truncated = true;
            return;
        }
        if !paths.iter().any(|existing| existing == value) {
            paths.push(value.to_string());
        }
    }
    if let Some(delta) = directory_delta {
        for path in delta
            .added
            .iter()
            .chain(delta.modified.iter())
            .chain(delta.deleted.iter())
        {
            push_path(&mut paths, path, &mut paths_truncated);
        }
        merge_delta(&mut changed_paths, &delta, None);
    }
    for drift in drifts.iter().filter(|drift| drift.changed) {
        push_path(&mut paths, &drift.provider, &mut paths_truncated);
        for path in drift
            .delta
            .added
            .iter()
            .chain(drift.delta.modified.iter())
            .chain(drift.delta.deleted.iter())
        {
            push_path(&mut paths, path, &mut paths_truncated);
        }
        merge_delta(&mut changed_paths, &drift.delta, Some(&drift.provider));
    }
    changed_paths.truncated |= paths_truncated;
    Some(super::restore::StateConflict {
        kind: "resource_drift".to_string(),
        paths,
        changed_paths,
        tree_hash: actual_tree_hash,
        expected_tree_hash,
    })
}

pub(super) async fn restore_providers(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    data_dir: &Path,
    target_state_id: &str,
    root_key: &str,
    workspace_path: &str,
    drifts: &[ProviderDrift],
) -> std::result::Result<(), super::restore::StateSwitchError> {
    let mut environment_replacements: Vec<(String, Vec<EnvOverlayEntry>)> = Vec::new();
    for drift in drifts.iter().filter(|drift| drift.changed) {
        let declared = {
            let st = state.lock().await;
            declaration_for_key(&st.plugins, &drift.provider)
        };
        let Some(declared) = declared else {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} is unavailable",
                drift.provider
            )));
        };
        let active = {
            let st = state.lock().await;
            st.state_resources.active_provider(&declared.key)
        };
        let Some(active) = active else {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} is unavailable",
                declared.key
            )));
        };
        if !active.has_capability("restore") {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} does not support restore",
                declared.key
            )));
        }
        let storage_dir =
            ensure_provider_storage(data_dir, &declared.plugin_id, &declared.provider_id).map_err(
                |error| {
                    super::restore::StateSwitchError::Incomplete(format!(
                        "state resource provider {} storage unavailable: {error}",
                        declared.key
                    ))
                },
            )?;
        let environment = {
            let st = state.lock().await;
            env_overlay::provider_env_overlay(st.db.conn(), session_id, &declared.key).map_err(
                |error| {
                    super::restore::StateSwitchError::Incomplete(format!(
                        "state resource provider {} environment unavailable: {error}",
                        declared.key
                    ))
                },
            )?
        };
        let spec = ProviderCallSpec {
            operation: "restore".to_string(),
            session_id: session_id.to_string(),
            root_key: root_key.to_string(),
            workspace_path: workspace_path.to_string(),
            storage_dir: storage_dir.to_string_lossy().to_string(),
            target_state_id: Some(target_state_id.to_string()),
            parent_snapshot_ref: None,
            target_snapshot_ref: Some(drift.snapshot_ref.clone()),
            current_snapshot_ref: None,
            environment,
        };
        let parsed = invoke_single_provider(state, &declared, spec)
            .await
            .map_err(|error| {
                super::restore::StateSwitchError::Incomplete(format!(
                    "state resource provider {} restore failed: {}",
                    declared.key,
                    error.message()
                ))
            })?;
        if !parsed.managed {
            return Err(super::restore::StateSwitchError::Incomplete(format!(
                "state resource provider {} restore reported an unmanaged resource",
                declared.key
            )));
        }
        if let Some(entries) = parsed.environment {
            environment_replacements.push((declared.key.clone(), entries));
        }
    }
    if !environment_replacements.is_empty() {
        let st = state.lock().await;
        env_overlay::replace_provider_env_overlays(
            st.db.conn(),
            session_id,
            &environment_replacements,
        )
        .map_err(|error| {
            super::restore::StateSwitchError::Incomplete(format!(
                "replace state resource provider environment overlay failed: {error}"
            ))
        })?;
    }
    Ok(())
}
