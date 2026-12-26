//! 归元千树 Phase 1: immutable session state recorder and read model.
//!
//! A state pairs an immutable context manifest with a `directory-git` snapshot
//! of the session workspace directory. Capture happens at durable RPC message /
//! compaction boundaries; inspection is read-only through `list` / `preview`.

pub mod context;
pub mod directory;
pub(crate) mod env_overlay;
mod fork;
mod gc;
mod legacy_import;
pub(crate) mod providers;
mod restore;

pub use fork::{fork, StateForkRequest};
pub use legacy_import::ensure_initial_state;
pub use restore::{switch, StateSwitchError, StateSwitchRequest};

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, OwnedMutexGuard};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database};
use crate::session_worktrees::git::GitRunner;
use crate::sessions::{self, SessionSummary};
use crate::state::AppState;
use crate::transcripts::{self, CompactionRecord, MessageRecord};

use context::{ContextConfig, ContextSummary};
use directory::{DirectorySnapshot, SnapshotBudget, UnmanagedReport};

pub const MAX_LIST_STATES: usize = 1000;
pub const MAX_DELTA_PATHS: usize = 128;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceDelta {
    #[serde(default)]
    pub added: Vec<String>,
    #[serde(default)]
    pub modified: Vec<String>,
    #[serde(default)]
    pub deleted: Vec<String>,
    #[serde(default)]
    pub added_count: usize,
    #[serde(default)]
    pub modified_count: usize,
    #[serde(default)]
    pub deleted_count: usize,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUnmanagedSummary {
    #[serde(default)]
    pub entries: Vec<String>,
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StateResourceProviderSummary {
    /// Stable host key: `plugin:<pluginId>:<providerId>`.
    pub provider: String,
    pub plugin_id: String,
    pub provider_id: String,
    pub title: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// `complete` (managed snapshot captured), `unmanaged` (runtime absent or
    /// provider reported managed=false), or `incomplete` (active provider failed).
    pub status: String,
    pub managed: bool,
    pub changed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_ref: Option<String>,
    #[serde(default)]
    pub delta: ResourceDelta,
    #[serde(default)]
    pub unmanaged: ProviderUnmanagedSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSummary {
    #[serde(default)]
    pub changed: bool,
    #[serde(default)]
    pub delta: ResourceDelta,
    #[serde(default)]
    pub unmanaged: UnmanagedReport,
    /// Non-directory resources captured by plugin providers; omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub providers: Vec<StateResourceProviderSummary>,
}

/// Where a state came from when a state row is created by an explicit
/// cross-session operation (currently `fork`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StateOrigin {
    pub kind: String,
    pub session_id: String,
    pub state_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSummary {
    pub transition_kind: String,
    pub context: ContextSummary,
    pub resource: ResourceSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<StateOrigin>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub edge_kind: String,
    pub resource_depth: i64,
    pub capture_status: String,
    pub created_at: String,
    pub summary: StateSummary,
}

/// Switching guards derived from live host state so the isolated state-tree
/// window can disable switching without touching the main renderer store.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StateSwitchGuard {
    pub can_switch: bool,
    pub running: bool,
    pub remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateList {
    pub session_id: String,
    pub current_state_id: Option<String>,
    pub states: Vec<StateNode>,
    pub truncated: bool,
    pub switch_guard: StateSwitchGuard,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatePreview {
    pub session_id: String,
    pub state_id: String,
    pub parent_id: Option<String>,
    pub edge_kind: String,
    pub resource_depth: i64,
    pub capture_status: String,
    pub created_at: String,
    pub transition_kind: String,
    pub context: ContextSummary,
    pub resource: ResourceSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_error: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct StateRow {
    id: String,
    parent_state_id: Option<String>,
    edge_kind: String,
    resource_depth: i64,
    context_snapshot_id: String,
    resource_snapshot_id: String,
    resource_tree_hash: String,
    capture_status: String,
    summary: StateSummary,
    created_at: i64,
}

#[derive(Debug)]
struct CaptureInput {
    remote: bool,
    root: std::result::Result<PathBuf, String>,
    records: Vec<MessageRecord>,
    compactions: Vec<CompactionRecord>,
    config: ContextConfig,
}

fn row_to_state(row: &Row<'_>) -> rusqlite::Result<StateRow> {
    let summary_json: String = row.get(8)?;
    let summary: StateSummary = serde_json::from_str(&summary_json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(StateRow {
        id: row.get(0)?,
        parent_state_id: row.get(1)?,
        edge_kind: row.get(2)?,
        resource_depth: row.get(3)?,
        context_snapshot_id: row.get(4)?,
        resource_snapshot_id: row.get(5)?,
        resource_tree_hash: row.get(6)?,
        capture_status: row.get(7)?,
        summary,
        created_at: row.get(9)?,
    })
}

const STATE_COLUMNS: &str = "id, parent_state_id, edge_kind, resource_depth,
    context_snapshot_id, resource_snapshot_id, resource_tree_hash,
    capture_status, summary_json, created_at";

fn current_state(db: &Database, session_id: &str) -> Result<Option<StateRow>> {
    let sql = format!(
        "SELECT {STATE_COLUMNS} FROM session_states s
         JOIN session_state_heads h ON h.current_state_id = s.id
         WHERE s.session_id = ?1 AND h.session_id = ?1"
    );
    Ok(db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![session_id], row_to_state)
        .optional()?)
}

/// Current state-tree head id for replay/projection comparisons.
pub fn current_state_id(db: &Database, session_id: &str) -> Result<Option<String>> {
    Ok(current_state(db, session_id)?.map(|row| row.id))
}

pub(super) fn state_by_id(
    db: &Database,
    session_id: &str,
    state_id: &str,
) -> Result<Option<StateRow>> {
    let sql =
        format!("SELECT {STATE_COLUMNS} FROM session_states WHERE session_id = ?1 AND id = ?2");
    Ok(db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![session_id, state_id], row_to_state)
        .optional()?)
}

fn session_exists(db: &Database, session_id: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?)
}

fn nearest_complete_resource(
    db: &Database,
    session_id: &str,
    from: Option<&StateRow>,
) -> Result<Option<(String, String, i64)>> {
    let mut current = from.cloned();
    while let Some(row) = current {
        if row.capture_status == "complete" && !row.resource_tree_hash.is_empty() {
            return Ok(Some((
                row.resource_snapshot_id.clone(),
                row.resource_tree_hash.clone(),
                row.resource_depth,
            )));
        }
        current = match row.parent_state_id.as_deref() {
            Some(parent_id) => state_by_id(db, session_id, parent_id)?,
            None => None,
        };
    }
    Ok(None)
}

fn read_capture_input(st: &AppState, session_id: &str) -> Result<Option<CaptureInput>> {
    let Some(summary) = sessions::session_summary(&st.db, session_id)? else {
        return Ok(None);
    };
    let remote = summary
        .project_path
        .as_deref()
        .is_some_and(|path| path.starts_with(crate::db::REMOTE_PROJECT_PREFIX));
    let root = if remote {
        Err("remote session is read-only; directory snapshot is unavailable".into())
    } else {
        resolve_root(st, session_id, &summary)
    };
    let transcript = transcripts::read_transcript_with_compactions(st.db.data_dir(), session_id)?;
    Ok(Some(CaptureInput {
        remote,
        root,
        records: transcript.messages,
        compactions: transcript.compactions,
        config: ContextConfig {
            provider_id: summary.provider_id.clone(),
            model_id: summary.model_id.clone(),
            thinking_level: Some(summary.thinking_level.clone()),
            mode: Some(summary.mode.clone()),
        },
    }))
}

fn resolve_root(
    st: &AppState,
    session_id: &str,
    summary: &SessionSummary,
) -> std::result::Result<PathBuf, String> {
    match crate::session_worktrees::lifecycle::tool_root(&st.db, session_id) {
        Ok(Some(root)) => return Ok(root),
        Ok(None) => {}
        Err(error) => return Err(error.to_string()),
    }
    match crate::sandboxes::tool_root(&st.db, &st.data_dir, session_id) {
        Ok(Some(root)) => return Ok(root),
        Ok(None) => {}
        Err(error) => return Err(error.to_string()),
    }
    if let Some(project_path) = summary.project_path.as_deref() {
        return Ok(PathBuf::from(project_path));
    }
    let scratch = crate::scratch::session_dir(&st.data_dir, session_id)
        .ok_or_else(|| "temporary session has an invalid id".to_string())?;
    std::fs::create_dir_all(&scratch)
        .map_err(|error| format!("create session scratch directory: {error}"))?;
    Ok(scratch)
}

/// Acquire the per-session state transition lock and ensure the root state
/// exists before a durable mutation. Capture failures are logged; they never
/// block the underlying session mutation.
pub async fn begin_transition(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
) -> OwnedMutexGuard<()> {
    let lock = {
        let mut st = state.lock().await;
        st.state_tree_locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let guard = lock.lock_owned().await;
    if let Err(error) = ensure_root_locked(state, session_id).await {
        tracing::warn!(%session_id, %error, "state tree root capture failed");
    }
    guard
}

#[cfg(test)]
pub(crate) async fn begin_transition_with_budget(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    budget: SnapshotBudget,
) -> (OwnedMutexGuard<()>, Result<()>) {
    let lock = {
        let mut st = state.lock().await;
        st.state_tree_locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let guard = lock.lock_owned().await;
    let result = ensure_root_with_budget(state, session_id, budget).await;
    (guard, result)
}

async fn ensure_root_locked(state: &Arc<Mutex<AppState>>, session_id: &str) -> Result<()> {
    ensure_root_with_budget(state, session_id, SnapshotBudget::default()).await
}

async fn ensure_root_with_budget(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    budget: SnapshotBudget,
) -> Result<()> {
    {
        let st = state.lock().await;
        if current_state(&st.db, session_id)?.is_some() || !session_exists(&st.db, session_id)? {
            return Ok(());
        }
    }
    capture_node(state, session_id, None, "root", budget).await?;
    Ok(())
}

/// Capture the durable state after a message or compaction commit.
pub async fn finish_transition(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    transition_kind: &str,
) -> Result<()> {
    finish_transition_with_budget(
        state,
        session_id,
        transition_kind,
        SnapshotBudget::default(),
    )
    .await
}

pub(crate) async fn finish_transition_with_budget(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    transition_kind: &str,
    budget: SnapshotBudget,
) -> Result<()> {
    let parent = {
        let st = state.lock().await;
        current_state(&st.db, session_id)?
    };
    capture_node(state, session_id, parent.as_ref(), transition_kind, budget).await?;
    Ok(())
}

async fn capture_node(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    parent: Option<&StateRow>,
    transition_kind: &str,
    budget: SnapshotBudget,
) -> Result<()> {
    let (data_dir, input) = {
        let st = state.lock().await;
        let Some(input) = read_capture_input(&st, session_id)? else {
            return Ok(());
        };
        (st.data_dir.clone(), input)
    };
    let parent_context = parent.map(|row| &row.summary.context);
    let context_result = context::capture_context(
        &data_dir,
        session_id,
        &input.records,
        &input.compactions,
        &input.config,
        parent_context,
    );
    let (context_snapshot_id, context_summary, context_error) = match context_result {
        Ok(capture) => (capture.snapshot_id, capture.summary, None),
        Err(error) => (
            String::new(),
            ContextSummary {
                message_count: input.records.len(),
                compaction_count: input.compactions.len(),
                ..Default::default()
            },
            Some(format!("context snapshot failed: {error}")),
        ),
    };

    // A replayed/duplicate append produces no new context and no transition.
    if let Some(parent) = parent {
        if context_error.is_none() && parent.context_snapshot_id == context_snapshot_id {
            return Ok(());
        }
    }

    let is_root = parent.is_none();
    let state_id = Uuid::new_v4().to_string();
    let root_result = input.root;
    let (workspace_path, root_key) = match root_result.as_ref() {
        Ok(root) => {
            let canonical =
                crate::workspace::simple_canonicalize(root).unwrap_or_else(|_| root.clone());
            (
                canonical.to_string_lossy().to_string(),
                directory::root_key_for_path(&canonical),
            )
        }
        Err(_) => (String::new(), String::new()),
    };
    let snapshot_result = if input.remote {
        Err("remote session is read-only; directory snapshot is unavailable".to_string())
    } else {
        match root_result {
            Err(reason) => Err(reason),
            Ok(root) => {
                let git = GitRunner::default();
                directory::snapshot_directory(&git, &data_dir, session_id, &root, budget)
                    .await
                    .map_err(|error| error.to_string())
            }
        }
    };
    let mut capture_errors: Vec<String> = Vec::new();
    if let Some(error) = context_error {
        capture_errors.push(error);
    }
    let mut new_resource: Option<DirectorySnapshot> = None;
    let mut directory_changed = false;
    let mut edge_kind = if is_root { "root" } else { "context" }.to_string();
    let mut resource_depth = parent.map(|row| row.resource_depth).unwrap_or(0);
    let mut resource_snapshot_id = parent
        .map(|row| row.resource_snapshot_id.clone())
        .unwrap_or_default();
    let mut resource_tree_hash = parent
        .map(|row| row.resource_tree_hash.clone())
        .unwrap_or_default();
    let mut resource_summary = ResourceSummary::default();

    match snapshot_result {
        Ok(snapshot) => {
            let base = {
                let st = state.lock().await;
                nearest_complete_resource(&st.db, session_id, parent)?
            };
            if is_root {
                resource_tree_hash = snapshot.tree_hash.clone();
                new_resource = Some(snapshot);
                resource_summary.unmanaged = new_resource
                    .as_ref()
                    .map(|snapshot| snapshot.unmanaged.clone())
                    .unwrap_or_default();
                resource_summary.changed = false;
            } else {
                let changed = base
                    .as_ref()
                    .is_none_or(|(_, base_tree, _)| base_tree != &snapshot.tree_hash);
                resource_summary.unmanaged = snapshot.unmanaged.clone();
                if changed {
                    directory_changed = true;
                    resource_tree_hash = snapshot.tree_hash.clone();
                    if let Some((_, base_tree, _)) = &base {
                        let git = GitRunner::default();
                        if let Ok(delta) = directory::diff_trees(
                            &git,
                            &data_dir,
                            session_id,
                            base_tree,
                            &snapshot.tree_hash,
                        )
                        .await
                        {
                            resource_summary.delta = delta;
                        }
                    }
                    new_resource = Some(snapshot);
                } else if let Some((snapshot_id, tree_hash, base_depth)) = base {
                    resource_snapshot_id = snapshot_id;
                    resource_tree_hash = tree_hash;
                    resource_depth = base_depth;
                    edge_kind = "context".to_string();
                }
            }
        }
        Err(reason) => {
            capture_errors.push(reason.clone());
            resource_summary.unmanaged.note = Some(reason);
            // Keep the last complete resource reference so later complete
            // captures compare against the nearest verified ancestor.
            if let Some((snapshot_id, tree_hash, base_depth)) = {
                let st = state.lock().await;
                nearest_complete_resource(&st.db, session_id, parent)?
            } {
                resource_snapshot_id = snapshot_id;
                resource_tree_hash = tree_hash;
                resource_depth = base_depth;
            }
        }
    }

    let (provider_summaries, provider_errors) =
        providers::capture_providers(providers::CaptureProvidersInput {
            state,
            session_id,
            new_state_id: &state_id,
            data_dir: &data_dir,
            root_key: &root_key,
            workspace_path: &workspace_path,
            parent,
            is_root,
        })
        .await;
    capture_errors.extend(provider_errors);
    let provider_changed = provider_summaries
        .iter()
        .any(|provider| provider.managed && provider.changed);
    if !is_root && (directory_changed || provider_changed) {
        edge_kind = "resources".to_string();
        resource_depth = parent.map(|row| row.resource_depth).unwrap_or(0) + 1;
    }
    resource_summary.changed = !is_root && (directory_changed || provider_changed);
    resource_summary.providers = provider_summaries;

    let capture_error = if capture_errors.is_empty() {
        None
    } else {
        Some(capture_errors.join("; "))
    };
    let capture_status = if capture_error.is_none() {
        "complete".to_string()
    } else {
        "incomplete".to_string()
    };
    let summary = StateSummary {
        transition_kind: transition_kind.to_string(),
        context: context_summary,
        resource: resource_summary,
        capture_error,
        origin: None,
    };
    let summary_json = serde_json::to_string(&summary)?;
    let now = now_ms();

    let st = state.lock().await;
    if !session_exists(&st.db, session_id)? {
        return Ok(());
    }
    let tx = st.db.conn().unchecked_transaction()?;
    if let Some(snapshot) = new_resource {
        let resource_id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO session_state_resources
                (id, session_id, provider, root_key, commit_hash, tree_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                resource_id,
                session_id,
                directory::PROVIDER,
                snapshot.root_key,
                snapshot.commit_hash,
                snapshot.tree_hash,
                now
            ],
        )?;
        resource_snapshot_id = resource_id;
    }
    tx.execute(
        "INSERT INTO session_states
            (id, session_id, parent_state_id, edge_kind, resource_depth,
             context_snapshot_id, resource_snapshot_id, resource_tree_hash,
             capture_status, transition_kind, summary_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            state_id,
            session_id,
            parent.map(|row| row.id.clone()),
            edge_kind,
            resource_depth,
            context_snapshot_id,
            resource_snapshot_id,
            resource_tree_hash,
            capture_status,
            transition_kind,
            summary_json,
            now
        ],
    )?;
    providers::insert_provider_summaries(
        &tx,
        &state_id,
        session_id,
        &root_key,
        &summary.resource.providers,
        now,
    )?;
    tx.execute(
        "INSERT INTO session_state_heads (session_id, current_state_id, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(session_id) DO UPDATE SET
           current_state_id = excluded.current_state_id,
           updated_at = excluded.updated_at",
        params![session_id, state_id, now],
    )?;
    crate::session_events::append_in_tx(
        &tx,
        session_id,
        crate::session_events::KIND_STATE_SWITCHED,
        None,
        serde_json::json!({
            "op": "capture",
            "previousStateId": parent.map(|row| row.id.clone()),
            "currentStateId": state_id,
            "transitionKind": transition_kind,
        }),
    )?;
    tx.commit()?;
    Ok(())
}

/// List immutable states for one session. Returns `None` for an unknown session.
pub fn list(db: &Database, session_id: &str) -> Result<Option<StateList>> {
    let Some(summary) = sessions::session_summary(db, session_id)? else {
        return Ok(None);
    };
    let running = sessions::session_has_running_turn(db, session_id)?;
    let remote = session_id.starts_with("remote:")
        || summary
            .project_path
            .as_deref()
            .is_some_and(|path| path.starts_with(crate::db::REMOTE_PROJECT_PREFIX));
    let read_only_reason = if running {
        Some("running".to_string())
    } else if remote {
        Some("remote".to_string())
    } else {
        None
    };
    let switch_guard = StateSwitchGuard {
        can_switch: read_only_reason.is_none(),
        running,
        remote,
        read_only_reason,
    };
    let current_state_id = current_state(db, session_id)?.map(|row| row.id);
    let sql = format!(
        "SELECT {STATE_COLUMNS} FROM session_states
         WHERE session_id = ?1
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?2"
    );
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt
        .query_map(
            params![session_id, (MAX_LIST_STATES + 1) as i64],
            row_to_state,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let truncated = rows.len() > MAX_LIST_STATES;
    let mut rows = rows;
    rows.truncate(MAX_LIST_STATES);
    rows.reverse();
    let states = rows
        .into_iter()
        .map(|row| StateNode {
            id: row.id,
            parent_id: row.parent_state_id,
            edge_kind: row.edge_kind,
            resource_depth: row.resource_depth,
            capture_status: row.capture_status,
            created_at: ms_to_ts(row.created_at),
            summary: row.summary,
        })
        .collect();
    Ok(Some(StateList {
        session_id: session_id.to_string(),
        current_state_id,
        states,
        truncated,
        switch_guard,
    }))
}

/// Preview one immutable state within a session; `None` when the state is not
/// in that session. A missing session is reported as `None` too.
pub fn preview(db: &Database, session_id: &str, state_id: &str) -> Result<Option<StatePreview>> {
    let Some(row) = state_by_id(db, session_id, state_id)? else {
        return Ok(None);
    };
    Ok(Some(StatePreview {
        session_id: session_id.to_string(),
        state_id: row.id,
        parent_id: row.parent_state_id,
        edge_kind: row.edge_kind,
        resource_depth: row.resource_depth,
        capture_status: row.capture_status,
        created_at: ms_to_ts(row.created_at),
        transition_kind: row.summary.transition_kind.clone(),
        context: row.summary.context,
        resource: row.summary.resource,
        capture_error: row.summary.capture_error,
    }))
}

pub fn session_context_ids(db: &Database, session_id: &str) -> Result<Vec<String>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT DISTINCT context_snapshot_id FROM session_states
         WHERE session_id = ?1 AND context_snapshot_id != ''",
    )?;
    let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Remove per-session snapshot files after the session row is gone without
/// destroying data still reachable from a forked session. Context manifests
/// are removed only when no remaining state references them, and the snapshot
/// repository is retained while another session's state still references a
/// resource row captured by this session.
pub fn remove_session_files(db: &Database, session_id: &str, context_ids: &[String]) {
    let data_dir = db.data_dir();
    let mut unreferenced_contexts = Vec::new();
    for context_id in context_ids {
        // On a lookup failure keep the file: startup GC is safer than data loss.
        let referenced = db
            .conn()
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM session_states
                               WHERE context_snapshot_id = ?1)",
            )
            .and_then(|mut stmt| stmt.query_row(params![context_id], |row| row.get::<_, bool>(0)))
            .unwrap_or(true);
        if !referenced {
            unreferenced_contexts.push(context_id.clone());
        }
    }
    let repo_referenced = db
        .conn()
        .prepare_cached(
            "SELECT EXISTS(
               SELECT 1 FROM session_state_resources r
               WHERE r.session_id = ?1
                 AND EXISTS(SELECT 1 FROM session_states s
                            WHERE s.resource_snapshot_id = r.id)
             )",
        )
        .and_then(|mut stmt| stmt.query_row(params![session_id], |row| row.get::<_, bool>(0)))
        .unwrap_or(true);
    if !repo_referenced {
        directory::remove_session_repo(data_dir, session_id);
    }
    context::remove_context_files(data_dir, &unreferenced_contexts);
    if let Err(error) = db.conn().execute(
        "DELETE FROM session_state_resources
         WHERE session_id = ?1
           AND NOT EXISTS(SELECT 1 FROM session_states s
                          WHERE s.resource_snapshot_id = session_state_resources.id)
           AND NOT EXISTS(SELECT 1 FROM session_state_provider_resources l
                          WHERE l.resource_snapshot_id = session_state_resources.id)",
        params![session_id],
    ) {
        tracing::warn!(%session_id, %error, "state resource row cleanup skipped");
    }
}

/// Startup recovery: remove unreachable snapshot data and roll any interrupted
/// state restore journal forward before the host starts serving requests.
pub async fn recover(state: &Arc<Mutex<AppState>>) {
    gc::collect_garbage(state).await;
    restore::recover(state).await;
}

/// Startup cleanup for snapshot scratch files (synchronous part).
/// Published snapshot objects and repositories are intentionally retained.
pub fn reconcile(data_dir: &Path) {
    directory::clean_temp_files(data_dir);
    let _ = std::fs::create_dir_all(context::objects_dir(data_dir));
    let _ = std::fs::create_dir_all(context::contexts_dir(data_dir));
}

#[cfg(test)]
pub(crate) fn snapshot_repo_dir(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    directory::snapshot_repo_dir(data_dir, session_id)
}

#[cfg(test)]
mod tests;
