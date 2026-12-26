//! Phase 3 transactional state switching and directory restore.
//!
//! A switch is serialized by the per-session state migration lock, detects
//! managed-directory drift against the current head state, optionally saves
//! drift as a new immutable backup state, restores the directory from the
//! host snapshot git store, restores the live transcript/index from the target
//! context snapshot, and publishes the new head cursor in one SQLite step.
//! A restore journal under `state-snapshots/restore/` makes every stage
//! observable and lets startup finish an interrupted switch.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::context;
use super::directory::{self, DirectorySnapshot, SnapshotBudget};
use super::providers;
use super::{
    current_state, resolve_root, session_exists, state_by_id, ResourceDelta, ResourceSummary,
    StateResourceProviderSummary, StateRow, StateSummary,
};
use crate::db::{now_ms, Database, REMOTE_PROJECT_PREFIX};
use crate::session_worktrees::git::GitRunner;
use crate::sessions;
use crate::state::AppState;

pub(super) const JOURNAL_PREPARED: &str = "prepared";
pub(super) const JOURNAL_DIRECTORY_RESTORED: &str = "directory-restored";
pub(super) const JOURNAL_PROVIDERS_RESTORED: &str = "providers-restored";
pub(super) const JOURNAL_TRANSCRIPT_RESTORED: &str = "transcript-restored";
const DEFAULT_TRANSITION_KIND: &str = "switch-branch";

#[derive(Debug, Clone)]
pub struct StateSwitchRequest {
    pub session_id: String,
    pub state_id: String,
    pub expected_current_state_id: String,
    pub confirm_resource_restore: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSwitchResult {
    pub session_id: String,
    pub previous_state_id: Option<String>,
    pub current_state_id: String,
    pub state_id: String,
    pub restored_paths: ResourceDelta,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_state_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateConflict {
    pub kind: String,
    pub paths: Vec<String>,
    pub changed_paths: ResourceDelta,
    pub tree_hash: String,
    pub expected_tree_hash: String,
}

#[derive(Debug)]
pub enum StateSwitchError {
    NotFound(String),
    Invalid(String),
    PermissionDenied(String),
    Busy(String),
    Incomplete(String),
    ExpectedMismatch {
        expected: String,
        current: Option<String>,
    },
    Unavailable {
        code: String,
        message: String,
    },
    ResourceConflict(Box<StateConflict>),
    Internal(anyhow::Error),
}

const GIT_FAILURE_CODES: &[&str] = &["GIT_UNAVAILABLE", "GIT_TIMEOUT", "GIT_VERSION_UNSUPPORTED"];

pub(super) fn classify_git_failure(error: &anyhow::Error) -> Option<StateSwitchError> {
    let message = error.to_string();
    GIT_FAILURE_CODES
        .iter()
        .find(|code| message.starts_with(**code))
        .map(|code| StateSwitchError::Unavailable {
            code: (*code).to_string(),
            message,
        })
}

pub(super) fn git_or_internal(context: &str, error: anyhow::Error) -> StateSwitchError {
    classify_git_failure(&error)
        .unwrap_or_else(|| StateSwitchError::Internal(anyhow!("{context}: {error}")))
}

impl From<anyhow::Error> for StateSwitchError {
    fn from(error: anyhow::Error) -> Self {
        Self::Internal(error)
    }
}

fn default_journal_kind() -> String {
    "switch".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RestoreJournal {
    pub(super) session_id: String,
    pub(super) target_state_id: String,
    pub(super) target_tree_hash: String,
    pub(super) target_context_snapshot_id: String,
    pub(super) previous_state_id: Option<String>,
    pub(super) backup_state_id: Option<String>,
    pub(super) from_tree_hash: String,
    pub(super) phase: String,
    pub(super) started_at: i64,
    pub(super) updated_at: i64,
    #[serde(default = "default_journal_kind")]
    pub(super) kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) new_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) new_session_title: Option<String>,
    /// True when provider callbacks must finish before the new head is
    /// published. Startup recovery cannot invoke plugin callbacks and retains
    /// such a journal until the phase is `providers-restored`.
    #[serde(default)]
    pub(super) provider_restores: bool,
}

fn restore_dir(data_dir: &Path) -> PathBuf {
    directory::snapshots_root(data_dir).join("restore")
}

fn journal_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    // Reuse the snapshot repository id validation so a session id can never
    // escape the restore directory.
    let _ = directory::snapshot_repo_dir(data_dir, session_id)?;
    Ok(restore_dir(data_dir).join(format!("{session_id}.json")))
}

pub(super) fn write_journal(data_dir: &Path, journal: &RestoreJournal) -> Result<()> {
    let path = journal_path(data_dir, &journal.session_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(journal)?;
    let write_result = (|| -> Result<()> {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(error).with_context(|| format!("publish restore journal {}", path.display()));
    }
    Ok(())
}

pub(super) fn remove_journal(data_dir: &Path, session_id: &str) -> Result<()> {
    let path = journal_path(data_dir, session_id)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("remove {}", path.display())),
    }
}

pub(super) fn update_journal(
    data_dir: &Path,
    journal: &mut RestoreJournal,
    phase: &str,
) -> Result<()> {
    journal.phase = phase.to_string();
    journal.updated_at = now_ms();
    write_journal(data_dir, journal)
}

pub(super) fn validate_request_id(value: &str, label: &str) -> Result<(), StateSwitchError> {
    if value.trim().is_empty()
        || value.len() > 512
        || value
            .chars()
            .any(|ch| ch == '\0' || ch == '\n' || ch == '\r')
    {
        return Err(StateSwitchError::Invalid(format!("{label} is invalid")));
    }
    Ok(())
}

pub(super) struct TargetRow {
    pub(super) state: StateRow,
    pub(super) resource_provider: String,
    pub(super) resource_root_key: String,
    pub(super) resource_commit: String,
    pub(super) resource_tree: String,
    pub(super) resource_unmanaged: directory::UnmanagedReport,
    pub(super) owner_session_id: String,
}

pub(super) fn load_target_resource(
    db: &Database,
    _session_id: &str,
    state: StateRow,
) -> Result<TargetRow, StateSwitchError> {
    if state.capture_status != "complete" {
        return Err(StateSwitchError::Incomplete(
            "target state capture is incomplete".to_string(),
        ));
    }
    if state.context_snapshot_id.is_empty() {
        return Err(StateSwitchError::Incomplete(
            "target state context snapshot is missing".to_string(),
        ));
    }
    let row = db
        .conn()
        .prepare_cached(
            "SELECT session_id, provider, root_key, commit_hash, tree_hash
             FROM session_state_resources
             WHERE id = ?1",
        )
        .and_then(|mut stmt| {
            stmt.query_row(params![state.resource_snapshot_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .optional()
        })
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
    let Some((owner_session_id, provider, root_key, commit_hash, tree_hash)) = row else {
        return Err(StateSwitchError::Incomplete(
            "target state resource snapshot is missing".to_string(),
        ));
    };
    if provider != directory::PROVIDER {
        return Err(StateSwitchError::Incomplete(format!(
            "unsupported state resource provider {provider}"
        )));
    }
    if tree_hash != state.resource_tree_hash {
        return Err(StateSwitchError::Incomplete(
            "target state tree hash does not match its resource snapshot".to_string(),
        ));
    }
    let unmanaged = state.summary.resource.unmanaged.clone();
    Ok(TargetRow {
        state,
        resource_provider: provider,
        resource_root_key: root_key,
        resource_commit: commit_hash,
        resource_tree: tree_hash,
        resource_unmanaged: unmanaged,
        owner_session_id,
    })
}

pub(super) async fn verify_target_objects(
    git: &GitRunner,
    git_dir: &Path,
    target: &TargetRow,
) -> Result<(), StateSwitchError> {
    if !git_dir.join("HEAD").is_file() {
        return Err(StateSwitchError::Incomplete(
            "state snapshot repository is missing".to_string(),
        ));
    }
    for (expected_kind, oid) in [
        ("commit", target.resource_commit.as_str()),
        ("tree", target.resource_tree.as_str()),
    ] {
        let actual = git
            .run_git_dir(git_dir, &["cat-file", "-t", oid])
            .await
            .map_err(|error| {
                StateSwitchError::Incomplete(format!(
                    "target snapshot {expected_kind} is unavailable: {error}"
                ))
            })?;
        if actual.trim() != expected_kind {
            return Err(StateSwitchError::Incomplete(format!(
                "target snapshot object {oid} is not a {expected_kind}"
            )));
        }
    }
    Ok(())
}

pub(super) async fn create_backup_state(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    backup_id: &str,
    head: &StateRow,
    snapshot: DirectorySnapshot,
    delta: ResourceDelta,
    actual_tree_hash: &str,
    advance_head: bool,
    provider_summaries: &[StateResourceProviderSummary],
) -> Result<String, StateSwitchError> {
    let resource_id = Uuid::new_v4().to_string();
    let now = now_ms();
    let root_key = snapshot.root_key.clone();
    let mut context_summary = head.summary.context.clone();
    context_summary.message_delta = 0;
    context_summary.compaction_delta = 0;
    let summary = StateSummary {
        transition_kind: DEFAULT_TRANSITION_KIND.to_string(),
        context: context_summary,
        resource: ResourceSummary {
            changed: true,
            delta,
            unmanaged: snapshot.unmanaged.clone(),
            providers: provider_summaries.to_vec(),
        },
        capture_error: None,
        origin: None,
    };
    let summary_json = serde_json::to_string(&summary).map_err(|error| {
        StateSwitchError::Internal(anyhow!("serialize backup state summary: {error}"))
    })?;
    let st = state.lock().await;
    let tx = st
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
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
    )
    .map_err(|error| StateSwitchError::Internal(error.into()))?;
    tx.execute(
        "INSERT INTO session_states
            (id, session_id, parent_state_id, edge_kind, resource_depth,
             context_snapshot_id, resource_snapshot_id, resource_tree_hash,
             capture_status, transition_kind, summary_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            backup_id,
            session_id,
            head.id,
            "resources",
            head.resource_depth + 1,
            head.context_snapshot_id,
            resource_id,
            actual_tree_hash,
            "complete",
            DEFAULT_TRANSITION_KIND,
            summary_json,
            now
        ],
    )
    .map_err(|error| StateSwitchError::Internal(error.into()))?;
    providers::insert_provider_summaries(
        &tx,
        backup_id,
        session_id,
        &root_key,
        provider_summaries,
        now,
    )
    .map_err(StateSwitchError::Internal)?;
    if advance_head {
        let updated = tx
            .execute(
                "UPDATE session_state_heads
                 SET current_state_id = ?2, updated_at = ?3
                 WHERE session_id = ?1 AND current_state_id = ?4",
                params![session_id, backup_id, now, head.id],
            )
            .map_err(|error| StateSwitchError::Internal(error.into()))?;
        if updated != 1 {
            return Err(StateSwitchError::Internal(anyhow!(
                "session state head changed while saving the drift backup"
            )));
        }
        crate::session_events::append_in_tx(
            &tx,
            session_id,
            crate::session_events::KIND_STATE_SWITCHED,
            None,
            serde_json::json!({
                "op": "driftBackup",
                "previousStateId": head.id,
                "currentStateId": backup_id,
            }),
        )
        .map_err(StateSwitchError::Internal)?;
    }
    tx.commit()
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
    Ok(backup_id.to_string())
}

async fn publish_head(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    from_head_id: &str,
    target_state_id: &str,
    config: &context::ContextConfig,
) -> Result<(), StateSwitchError> {
    let st = state.lock().await;
    let tx = st
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
    let now = now_ms();
    let updated = tx
        .execute(
            "UPDATE session_state_heads
             SET current_state_id = ?2, updated_at = ?3
             WHERE session_id = ?1 AND current_state_id = ?4",
            params![session_id, target_state_id, now, from_head_id],
        )
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
    if updated != 1 {
        return Err(StateSwitchError::Internal(anyhow!(
            "session state head changed before the switch could publish"
        )));
    }
    // Context configuration travels with the state; permission and security
    // policy deliberately stay at the session's current values.
    tx.execute(
        "UPDATE sessions
         SET mode = COALESCE(?2, mode),
             provider_id = COALESCE(?3, provider_id),
             model_id = COALESCE(?4, model_id),
             thinking_level = COALESCE(?5, thinking_level),
             updated_at = ?6
         WHERE id = ?1",
        params![
            session_id,
            config.mode.as_deref(),
            config.provider_id.as_deref(),
            config.model_id.as_deref(),
            config.thinking_level.as_deref(),
            now
        ],
    )
    .map_err(|error| StateSwitchError::Internal(error.into()))?;
    crate::session_events::append_in_tx(
        &tx,
        session_id,
        crate::session_events::KIND_STATE_SWITCHED,
        None,
        serde_json::json!({
            "op": "switch",
            "previousStateId": from_head_id,
            "currentStateId": target_state_id,
        }),
    )
    .map_err(StateSwitchError::Internal)?;
    tx.commit()
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
    Ok(())
}

fn noop_result(result: StateSwitchResult) -> StateSwitchResult {
    result
}

/// Transactional switch: validate, lock, classify drift, journal, restore the
/// managed directory and transcript, then publish the head cursor.
pub async fn switch(
    state: &Arc<Mutex<AppState>>,
    request: StateSwitchRequest,
) -> Result<StateSwitchResult, StateSwitchError> {
    validate_request_id(&request.session_id, "sessionId")?;
    validate_request_id(&request.state_id, "stateId")?;
    validate_request_id(&request.expected_current_state_id, "expectedCurrentStateId")?;
    let session_id = request.session_id.clone();
    let target_state_id = request.state_id.clone();
    let expected = request.expected_current_state_id.clone();
    // Legacy sessions get their root state on first switch touch too.
    super::ensure_initial_state(state, &session_id)
        .await
        .map_err(StateSwitchError::Internal)?;

    let lock = {
        let mut st = state.lock().await;
        st.state_tree_locks
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let _migration_guard = lock.lock().await;
    {
        // Snapshot/Read/Edit caches are tied to the pre-switch directory bytes.
        let st = state.lock().await;
        st.hashline.drop_session(&session_id);
    }

    let (data_dir, current, target) = {
        let st = state.lock().await;
        let Some(summary) =
            sessions::session_summary(&st.db, &session_id).map_err(StateSwitchError::Internal)?
        else {
            return Err(StateSwitchError::NotFound("session not found".to_string()));
        };
        let remote = session_id.starts_with("remote:")
            || summary
                .project_path
                .as_deref()
                .is_some_and(|path| path.starts_with(REMOTE_PROJECT_PREFIX));
        if remote {
            return Err(StateSwitchError::PermissionDenied(
                "remote session is read-only; state switching is unavailable".to_string(),
            ));
        }
        if sessions::session_has_running_turn(&st.db, &session_id)
            .map_err(StateSwitchError::Internal)?
        {
            return Err(StateSwitchError::Busy(
                "a turn is running; state switching is unavailable".to_string(),
            ));
        }
        let current = current_state(&st.db, &session_id).map_err(StateSwitchError::Internal)?;
        let current_id = current.as_ref().map(|row| row.id.clone());
        if current_id.as_deref() != Some(expected.as_str()) {
            return Err(StateSwitchError::ExpectedMismatch {
                expected,
                current: current_id,
            });
        }
        let Some(current) = current else {
            return Err(StateSwitchError::NotFound(
                "session has no current state".to_string(),
            ));
        };
        let Some(target) = state_by_id(&st.db, &session_id, &target_state_id)
            .map_err(StateSwitchError::Internal)?
        else {
            return Err(StateSwitchError::NotFound("state not found".to_string()));
        };
        let target = load_target_resource(&st.db, &session_id, target)?;
        (st.data_dir.clone(), current, target)
    };

    if target.state.id == current.id && !request.confirm_resource_restore {
        return Ok(noop_result(StateSwitchResult {
            session_id,
            previous_state_id: Some(current.id.clone()),
            current_state_id: current.id,
            state_id: target.state.id,
            restored_paths: ResourceDelta::default(),
            backup_state_id: None,
        }));
    }

    let summary = {
        let st = state.lock().await;
        sessions::session_summary(&st.db, &session_id)
            .map_err(StateSwitchError::Internal)?
            .ok_or_else(|| StateSwitchError::NotFound("session not found".to_string()))?
    };
    let root = {
        let st = state.lock().await;
        resolve_root(&st, &session_id, &summary)
            .map_err(|reason| StateSwitchError::Internal(anyhow!(reason)))?
    };
    let canonical = crate::workspace::simple_canonicalize(&root)
        .with_context(|| format!("resolve managed directory {}", root.display()))
        .map_err(StateSwitchError::Internal)?;
    let root_key = directory::root_key_for_path(&canonical);
    if root_key != target.resource_root_key {
        return Err(StateSwitchError::Invalid(
            "state snapshot belongs to a different managed directory".to_string(),
        ));
    }

    let loaded_context = context::load_context(&data_dir, &target.state.context_snapshot_id)
        .map_err(|error| {
            StateSwitchError::Incomplete(format!("target context snapshot unavailable: {error}"))
        })?;
    let git = GitRunner::default();
    let git_dir =
        directory::snapshot_repo_dir(&data_dir, &session_id).map_err(StateSwitchError::Internal)?;
    directory::ensure_snapshot_git(&git)
        .await
        .map_err(|error| git_or_internal("git unavailable", error))?;
    if target.owner_session_id != session_id {
        directory::ensure_shared_objects(&git, &data_dir, &session_id, &target.owner_session_id)
            .await
            .map_err(|error| git_or_internal("link shared snapshot objects", error))?;
    }
    verify_target_objects(&git, &git_dir, &target).await?;

    let actual_tree = directory::current_tree_hash(
        &git,
        &data_dir,
        &session_id,
        &canonical,
        SnapshotBudget::default(),
    )
    .await
    .map_err(|error| git_or_internal("scan managed directory failed", error))?;
    let expected_head_tree = current.resource_tree_hash.clone();
    let directory_drift = actual_tree != expected_head_tree;
    let directory_delta = if directory_drift && !expected_head_tree.is_empty() {
        directory::diff_trees(
            &git,
            &data_dir,
            &session_id,
            &expected_head_tree,
            &actual_tree,
        )
        .await
        .unwrap_or_default()
    } else {
        ResourceDelta::default()
    };
    let workspace_path = canonical.to_string_lossy().to_string();
    let provider_drifts = providers::check_target_provider_drift(
        state,
        &session_id,
        &data_dir,
        &target.state.id,
        &root_key,
        &workspace_path,
        &current,
    )
    .await?;
    let provider_drifted = provider_drifts.iter().any(|drift| drift.changed);
    let mut backup_state_id: Option<String> = None;
    let mut new_head_id = current.id.clone();
    let mut from_tree = expected_head_tree.clone();

    if directory_drift || provider_drifted {
        if !request.confirm_resource_restore {
            let conflict = providers::build_provider_conflict(
                if directory_drift {
                    Some(directory_delta)
                } else {
                    None
                },
                actual_tree,
                expected_head_tree,
                &provider_drifts,
            )
            .expect("directory or provider drift produces a conflict");
            return Err(StateSwitchError::ResourceConflict(Box::new(conflict)));
        }
        let backup_id = Uuid::new_v4().to_string();
        let (backup_providers, backup_errors) =
            providers::capture_providers(providers::CaptureProvidersInput {
                state,
                session_id: &session_id,
                new_state_id: &backup_id,
                data_dir: &data_dir,
                root_key: &root_key,
                workspace_path: &workspace_path,
                parent: Some(&current),
                is_root: false,
            })
            .await;
        if !backup_errors.is_empty() {
            return Err(StateSwitchError::Incomplete(format!(
                "could not back up drifted resource providers: {}",
                backup_errors.join("; ")
            )));
        }
        let snapshot = directory::snapshot_directory(
            &git,
            &data_dir,
            &session_id,
            &canonical,
            SnapshotBudget::default(),
        )
        .await
        .map_err(|error| git_or_internal("capture drift backup failed", error))?;
        if snapshot.tree_hash != actual_tree {
            // The workspace changed between the scan and the backup capture.
            // Return a fresh conflict instead of overwriting either version.
            let delta = directory::diff_trees(
                &git,
                &data_dir,
                &session_id,
                &expected_head_tree,
                &snapshot.tree_hash,
            )
            .await
            .unwrap_or_default();
            let conflict = providers::build_provider_conflict(
                Some(delta),
                snapshot.tree_hash,
                expected_head_tree,
                &provider_drifts,
            )
            .expect("fresh directory drift produces a conflict");
            return Err(StateSwitchError::ResourceConflict(Box::new(conflict)));
        }
        let backup_delta = if directory_drift {
            directory_delta.clone()
        } else {
            ResourceDelta::default()
        };
        create_backup_state(
            state,
            &session_id,
            &backup_id,
            &current,
            snapshot,
            backup_delta,
            &actual_tree,
            true,
            &backup_providers,
        )
        .await?;
        backup_state_id = Some(backup_id.clone());
        new_head_id = backup_id;
        from_tree = actual_tree.clone();
    }

    let now = now_ms();
    let mut journal = RestoreJournal {
        session_id: session_id.clone(),
        target_state_id: target.state.id.clone(),
        target_tree_hash: target.resource_tree.clone(),
        target_context_snapshot_id: target.state.context_snapshot_id.clone(),
        previous_state_id: Some(current.id.clone()),
        backup_state_id: backup_state_id.clone(),
        from_tree_hash: from_tree.clone(),
        phase: JOURNAL_PREPARED.to_string(),
        started_at: now,
        updated_at: now,
        kind: "switch".to_string(),
        new_session_id: None,
        new_session_title: None,
        provider_restores: provider_drifted,
    };
    write_journal(&data_dir, &journal).map_err(StateSwitchError::Internal)?;

    let restored_paths = directory::restore_tree(
        &git,
        &data_dir,
        &session_id,
        &canonical,
        &from_tree,
        &target.resource_tree,
    )
    .await
    .map_err(|error| match classify_git_failure(&error) {
        Some(failure) => failure,
        None => StateSwitchError::Internal(anyhow!(
            "restore managed directory failed (recovery journal retained): {error}"
        )),
    })?;
    update_journal(&data_dir, &mut journal, JOURNAL_DIRECTORY_RESTORED)
        .map_err(StateSwitchError::Internal)?;

    if provider_drifted {
        if let Err(error) = providers::restore_providers(
            state,
            &session_id,
            &data_dir,
            &target.state.id,
            &root_key,
            &workspace_path,
            &provider_drifts,
        )
        .await
        {
            let _ = remove_journal(&data_dir, &session_id);
            return Err(error);
        }
        update_journal(&data_dir, &mut journal, JOURNAL_PROVIDERS_RESTORED)
            .map_err(StateSwitchError::Internal)?;
    }

    {
        let st = state.lock().await;
        sessions::restore_transcript_from_snapshot(
            &st.db,
            &session_id,
            &loaded_context.records,
            &loaded_context.compactions,
        )
        .map_err(|error| {
            StateSwitchError::Internal(anyhow!(
                "restore transcript failed (recovery journal retained): {error}"
            ))
        })?;
    }
    update_journal(&data_dir, &mut journal, JOURNAL_TRANSCRIPT_RESTORED)
        .map_err(StateSwitchError::Internal)?;

    publish_head(
        state,
        &session_id,
        &new_head_id,
        &target.state.id,
        &loaded_context.config,
    )
    .await?;
    if let Err(error) = remove_journal(&data_dir, &session_id) {
        tracing::warn!(%session_id, %error, "state restore journal cleanup failed");
    }

    Ok(StateSwitchResult {
        session_id,
        previous_state_id: Some(current.id),
        current_state_id: target.state.id.clone(),
        state_id: target.state.id,
        restored_paths,
        backup_state_id,
    })
}

async fn recover_one(state: &Arc<Mutex<AppState>>, journal: &RestoreJournal) -> Result<()> {
    if journal.kind == "fork" {
        return super::fork::recover_fork_journal(state, journal).await;
    }
    recover_switch_one(state, journal).await
}

async fn recover_switch_one(state: &Arc<Mutex<AppState>>, journal: &RestoreJournal) -> Result<()> {
    let session_id = journal.session_id.clone();
    let data_dir = {
        let st = state.lock().await;
        if !session_exists(&st.db, &session_id)? {
            return Ok(());
        }
        let Some(target) = state_by_id(&st.db, &session_id, &journal.target_state_id)? else {
            return Ok(());
        };
        if target.capture_status != "complete" {
            return Ok(());
        }
        st.data_dir.clone()
    };
    let (head, summary, target) = {
        let st = state.lock().await;
        let head = current_state(&st.db, &session_id)?;
        let Some(head) = head else {
            return Ok(());
        };
        let summary = sessions::session_summary(&st.db, &session_id)?
            .ok_or_else(|| anyhow!("session disappeared during recovery"))?;
        let Some(target) = state_by_id(&st.db, &session_id, &journal.target_state_id)? else {
            return Ok(());
        };
        let target = load_target_resource(&st.db, &session_id, target)
            .map_err(|error| anyhow!("load target state: {error:?}"))?;
        (head, summary, target)
    };

    // If the journal was written before drift backup committed, nothing in
    // the session moved yet: abandon it rather than overwrite unbacked drift.
    if journal.phase == JOURNAL_PREPARED
        && journal.backup_state_id.is_none()
        && Some(head.id.as_str()) == journal.previous_state_id.as_deref()
    {
        let (data_dir, session_id) = {
            let st = state.lock().await;
            (st.data_dir.clone(), session_id.clone())
        };
        remove_journal(&data_dir, &session_id)?;
        return Ok(());
    }
    if journal.provider_restores
        && !matches!(
            journal.phase.as_str(),
            JOURNAL_PROVIDERS_RESTORED | JOURNAL_TRANSCRIPT_RESTORED
        )
    {
        return Err(anyhow!(
            "provider restore journal requires the live plugin provider runtime; journal retained"
        ));
    }

    let root = {
        let st = state.lock().await;
        resolve_root(&st, &session_id, &summary).map_err(|reason| anyhow!(reason))?
    };
    let canonical = crate::workspace::simple_canonicalize(&root)?;
    let loaded_context = context::load_context(&data_dir, &target.state.context_snapshot_id)?;
    let git = GitRunner::default();
    let git_dir = directory::snapshot_repo_dir(&data_dir, &session_id)?;
    if target.owner_session_id != session_id {
        directory::ensure_shared_objects(&git, &data_dir, &session_id, &target.owner_session_id)
            .await?;
    }
    verify_target_objects(&git, &git_dir, &target)
        .await
        .map_err(|error| anyhow!("verify target snapshot objects: {error:?}"))?;
    let actual_tree = directory::current_tree_hash(
        &git,
        &data_dir,
        &session_id,
        &canonical,
        SnapshotBudget::default(),
    )
    .await?;
    if actual_tree != target.resource_tree {
        directory::restore_tree(
            &git,
            &data_dir,
            &session_id,
            &canonical,
            &actual_tree,
            &target.resource_tree,
        )
        .await?;
    }
    {
        let st = state.lock().await;
        sessions::restore_transcript_from_snapshot(
            &st.db,
            &session_id,
            &loaded_context.records,
            &loaded_context.compactions,
        )?;
    }
    if head.id != target.state.id {
        publish_head(
            state,
            &session_id,
            &head.id,
            &target.state.id,
            &loaded_context.config,
        )
        .await
        .map_err(|error| anyhow!("publish recovered head: {error:?}"))?;
    }
    let _ = target.resource_unmanaged;
    let _ = target.resource_provider;
    remove_journal(&data_dir, &session_id)?;
    tracing::info!(%session_id, target = %target.state.id, phase = %journal.phase, "rolled forward state restore journal");
    Ok(())
}

/// Startup recovery: roll any interrupted state switch forward before the
/// host serves requests. Individual failures stay journaled for the next boot.
pub async fn recover(state: &Arc<Mutex<AppState>>) {
    let data_dir = {
        let st = state.lock().await;
        st.data_dir.clone()
    };
    let dir = restore_dir(&data_dir);
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let mut journals: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("json"))
        .collect();
    journals.sort();
    for path in journals {
        let journal: RestoreJournal = match fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        {
            Some(journal) => journal,
            None => {
                tracing::warn!(path = %path.display(), "skipping invalid state restore journal");
                continue;
            }
        };
        match recover_one(state, &journal).await {
            Ok(()) => {
                // A deleted session's journal is also cleaned up by recover_one.
                let _ = fs::remove_file(&path);
            }
            Err(error) => {
                tracing::warn!(
                    session_id = %journal.session_id,
                    %error,
                    "state restore journal recovery failed; journal retained"
                );
            }
        }
    }
}

// Keep the helper exported for tests that simulate a crash between stages.
#[cfg(test)]
pub(crate) fn journal_file_path(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    journal_path(data_dir, session_id)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_journal_for_test(
    data_dir: &Path,
    session_id: &str,
    target_state_id: &str,
    target_tree_hash: &str,
    target_context_snapshot_id: &str,
    previous_state_id: Option<&str>,
    from_tree_hash: &str,
    phase: &str,
) -> Result<()> {
    let now = now_ms();
    let journal = RestoreJournal {
        session_id: session_id.to_string(),
        target_state_id: target_state_id.to_string(),
        target_tree_hash: target_tree_hash.to_string(),
        target_context_snapshot_id: target_context_snapshot_id.to_string(),
        previous_state_id: previous_state_id.map(str::to_string),
        backup_state_id: None,
        from_tree_hash: from_tree_hash.to_string(),
        phase: phase.to_string(),
        started_at: now,
        updated_at: now,
        kind: "switch".to_string(),
        new_session_id: None,
        new_session_title: None,
        provider_restores: false,
    };
    write_journal(data_dir, &journal)
}
