//! Phase 5: derive an independent session from any immutable state.
//!
//! The new session's root state directly references the target state's
//! immutable context/resource snapshots and records its `origin`; the source
//! session's transcript and head cursor are never moved. Directory drift is
//! compared against the target tree, can be confirmed into a source-session
//! backup state, and is restored with the same host primitives as switch.

#[cfg(test)]
use std::path::Path;
use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use rusqlite::params;
use serde::Serialize;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::context::{self, LoadedContext};
use super::directory::{self, SnapshotBudget};
use super::providers;
use super::restore::{
    classify_git_failure, create_backup_state, git_or_internal, load_target_resource,
    remove_journal, update_journal, validate_request_id, verify_target_objects, write_journal,
    RestoreJournal, StateSwitchError, TargetRow, JOURNAL_DIRECTORY_RESTORED, JOURNAL_PREPARED,
    JOURNAL_PROVIDERS_RESTORED,
};
use super::{
    current_state, resolve_root, session_exists, state_by_id, ResourceDelta, ResourceSummary,
    StateOrigin, StateSummary,
};
use crate::db::{ms_to_ts, now_ms, REMOTE_PROJECT_PREFIX};
use crate::session_worktrees::git::GitRunner;
use crate::sessions;
use crate::state::AppState;
use crate::transcripts;

const FORK_TRANSITION_KIND: &str = "fork";

#[derive(Debug, Clone)]
pub struct StateForkRequest {
    pub session_id: String,
    pub state_id: String,
    pub confirm_resource_restore: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateForkResult {
    /// Newly created session id.
    pub session_id: String,
    /// Root state id of the new session.
    pub state_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_state_id: Option<String>,
}

/// Simple language-neutral stored title rule: source title + " (branch)",
/// matching the existing session-fork convention.
fn forked_session_title(source_title: &str) -> String {
    let base = source_title.trim();
    let base = if base.is_empty() { "New task" } else { base };
    format!("{base} (branch)")
}

fn session_row_exists(db: &crate::db::Database, session_id: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?)
}

/// Create the forked session, its transcript/index, root state, and head
/// atomically. The transcript file lands first; a failed DB transaction removes
/// it again so callers never see half a session.
async fn create_fork_session(
    state: &Arc<Mutex<AppState>>,
    source_session_id: &str,
    target: &TargetRow,
    loaded_context: &LoadedContext,
    new_session_id: &str,
    title: &str,
) -> Result<String, StateSwitchError> {
    let (data_dir, root_provider_summaries) = {
        let st = state.lock().await;
        let summaries = providers::fork_root_provider_summaries(st.db.conn(), &target.state.id)
            .map_err(StateSwitchError::Internal)?;
        (st.data_dir.clone(), summaries)
    };
    let now = now_ms();
    let created_at = ms_to_ts(now);
    transcripts::write_transcript_with_compactions(
        &data_dir,
        new_session_id,
        &created_at,
        &loaded_context.records,
        &loaded_context.compactions,
    )
    .map_err(|error| {
        StateSwitchError::Internal(anyhow!("write forked session transcript failed: {error}"))
    })?;
    let texts: Vec<Option<String>> = loaded_context
        .records
        .iter()
        .map(sessions::record_index_text)
        .collect();
    let root_state_id = Uuid::new_v4().to_string();
    let mut context_summary = target.state.summary.context.clone();
    context_summary.message_delta = loaded_context.records.len() as i64;
    context_summary.compaction_delta = loaded_context.compactions.len() as i64;
    let summary = StateSummary {
        transition_kind: FORK_TRANSITION_KIND.to_string(),
        context: context_summary,
        resource: ResourceSummary {
            changed: false,
            delta: ResourceDelta::default(),
            unmanaged: target.state.summary.resource.unmanaged.clone(),
            providers: root_provider_summaries,
        },
        capture_error: None,
        origin: Some(StateOrigin {
            kind: FORK_TRANSITION_KIND.to_string(),
            session_id: source_session_id.to_string(),
            state_id: target.state.id.clone(),
        }),
    };
    let summary_json = serde_json::to_string(&summary).map_err(|error| {
        transcripts::remove_session_files(&data_dir, new_session_id);
        StateSwitchError::Internal(anyhow!("serialize fork root summary: {error}"))
    })?;

    let result = async {
        let st = state.lock().await;
        let tx = st
            .db
            .conn()
            .unchecked_transaction()
            .map_err(|error| StateSwitchError::Internal(error.into()))?;
        // Same project binding as the source (the project path is the
        // workspace cwd); target context config overrides model/mode fields
        // while the current source permission policy is carried over.
        let inserted = tx
            .execute(
                "INSERT INTO sessions (
                    id, title, project_id, provider_id, model_id, mode, thinking_level,
                    permission_mode, source, pinned, last_seq, created_at, updated_at
                 )
                 SELECT ?1, ?2, project_id,
                        COALESCE(?3, provider_id),
                        COALESCE(?4, model_id),
                        COALESCE(?5, mode),
                        COALESCE(?6, thinking_level),
                        permission_mode, NULL, 0, ?7, ?8, ?8
                 FROM sessions WHERE id = ?9",
                params![
                    new_session_id,
                    title,
                    loaded_context.config.provider_id.as_deref(),
                    loaded_context.config.model_id.as_deref(),
                    loaded_context.config.mode.as_deref(),
                    loaded_context.config.thinking_level.as_deref(),
                    loaded_context.records.len() as i64,
                    now,
                    source_session_id
                ],
            )
            .map_err(|error| StateSwitchError::Internal(error.into()))?;
        if inserted != 1 {
            return Err(StateSwitchError::Internal(anyhow!(
                "source session disappeared before fork could be created"
            )));
        }
        for (seq, record) in loaded_context.records.iter().enumerate() {
            sessions::insert_index_row(
                &tx,
                new_session_id,
                seq as i64,
                None,
                record,
                texts.get(seq).and_then(|value| value.as_deref()),
            )
            .map_err(StateSwitchError::Internal)?;
        }
        tx.execute(
            "INSERT INTO session_states
                (id, session_id, parent_state_id, edge_kind, resource_depth,
                 context_snapshot_id, resource_snapshot_id, resource_tree_hash,
                 capture_status, transition_kind, summary_json, created_at)
             VALUES (?1, ?2, NULL, 'root', 0, ?3, ?4, ?5,
                     'complete', ?6, ?7, ?8)",
            params![
                root_state_id,
                new_session_id,
                target.state.context_snapshot_id,
                target.state.resource_snapshot_id,
                target.resource_tree,
                FORK_TRANSITION_KIND,
                summary_json,
                now
            ],
        )
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
        providers::copy_provider_links(&tx, &target.state.id, &root_state_id)
            .map_err(StateSwitchError::Internal)?;
        super::env_overlay::copy_session_env_overlays(&tx, source_session_id, new_session_id, now)
            .map_err(StateSwitchError::Internal)?;
        tx.execute(
            "INSERT INTO session_state_heads (session_id, current_state_id, updated_at)
             VALUES (?1, ?2, ?3)",
            params![new_session_id, root_state_id, now],
        )
        .map_err(|error| StateSwitchError::Internal(error.into()))?;
        tx.commit()
            .map_err(|error| StateSwitchError::Internal(error.into()))?;
        Ok(root_state_id)
    }
    .await;
    if result.is_err() {
        transcripts::remove_session_files(&data_dir, new_session_id);
    }
    result
}

/// Derive a new independent session from one complete immutable state of the
/// source session. Holds the source session's state migration lock throughout.
pub async fn fork(
    state: &Arc<Mutex<AppState>>,
    request: StateForkRequest,
) -> Result<StateForkResult, StateSwitchError> {
    validate_request_id(&request.session_id, "sessionId")?;
    validate_request_id(&request.state_id, "stateId")?;
    let source_session_id = request.session_id.clone();
    let target_state_id = request.state_id.clone();

    let lock = {
        let mut st = state.lock().await;
        st.state_tree_locks
            .entry(source_session_id.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let _migration_guard = lock.lock_owned().await;
    {
        let st = state.lock().await;
        st.hashline.drop_session(&source_session_id);
    }

    let (data_dir, source_summary, current_head, target) = {
        let st = state.lock().await;
        let Some(summary) = sessions::session_summary(&st.db, &source_session_id)
            .map_err(StateSwitchError::Internal)?
        else {
            return Err(StateSwitchError::NotFound("session not found".to_string()));
        };
        let remote = source_session_id.starts_with("remote:")
            || summary
                .project_path
                .as_deref()
                .is_some_and(|path| path.starts_with(REMOTE_PROJECT_PREFIX));
        if remote {
            return Err(StateSwitchError::PermissionDenied(
                "remote session is read-only; forking a state is unavailable".to_string(),
            ));
        }
        if sessions::session_has_running_turn(&st.db, &source_session_id)
            .map_err(StateSwitchError::Internal)?
        {
            return Err(StateSwitchError::Busy(
                "a turn is running; forking a state is unavailable".to_string(),
            ));
        }
        let Some(target_row) = state_by_id(&st.db, &source_session_id, &target_state_id)
            .map_err(StateSwitchError::Internal)?
        else {
            return Err(StateSwitchError::NotFound("state not found".to_string()));
        };
        let target = load_target_resource(&st.db, &source_session_id, target_row)?;
        let Some(current_head) =
            current_state(&st.db, &source_session_id).map_err(StateSwitchError::Internal)?
        else {
            return Err(StateSwitchError::NotFound(
                "source session has no current state".to_string(),
            ));
        };
        (st.data_dir.clone(), summary, current_head, target)
    };

    let root = {
        let st = state.lock().await;
        resolve_root(&st, &source_session_id, &source_summary)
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
    let git_dir = directory::snapshot_repo_dir(&data_dir, &source_session_id)
        .map_err(StateSwitchError::Internal)?;
    directory::ensure_snapshot_git(&git)
        .await
        .map_err(|error| git_or_internal("git unavailable", error))?;
    if target.owner_session_id != source_session_id {
        directory::ensure_shared_objects(
            &git,
            &data_dir,
            &source_session_id,
            &target.owner_session_id,
        )
        .await
        .map_err(|error| git_or_internal("link shared snapshot objects", error))?;
    }
    verify_target_objects(&git, &git_dir, &target).await?;

    let actual_tree = directory::current_tree_hash(
        &git,
        &data_dir,
        &source_session_id,
        &canonical,
        SnapshotBudget::default(),
    )
    .await
    .map_err(|error| git_or_internal("scan managed directory failed", error))?;
    let target_tree = target.resource_tree.clone();
    let new_session_id = Uuid::new_v4().to_string();
    let title = forked_session_title(&source_summary.title);
    let workspace_path = canonical.to_string_lossy().to_string();
    let directory_drift = actual_tree != target_tree;
    let provider_drifts = providers::check_target_provider_drift(
        state,
        &source_session_id,
        &data_dir,
        &target.state.id,
        &root_key,
        &workspace_path,
        &current_head,
    )
    .await?;
    let provider_drifted = provider_drifts.iter().any(|drift| drift.changed);
    let mut backup_state_id: Option<String> = None;

    if !directory_drift && !provider_drifted {
        // No directory or provider restore needed, but journal the creation so
        // a crash between transcript write and DB publication rolls forward.
        let now = now_ms();
        let journal = RestoreJournal {
            session_id: source_session_id.clone(),
            target_state_id: target.state.id.clone(),
            target_tree_hash: target_tree.clone(),
            target_context_snapshot_id: target.state.context_snapshot_id.clone(),
            previous_state_id: Some(current_head.id.clone()),
            backup_state_id: None,
            from_tree_hash: actual_tree.clone(),
            phase: JOURNAL_PREPARED.to_string(),
            started_at: now,
            updated_at: now,
            kind: "fork".to_string(),
            new_session_id: Some(new_session_id.clone()),
            new_session_title: Some(title.clone()),
            provider_restores: false,
        };
        write_journal(&data_dir, &journal).map_err(StateSwitchError::Internal)?;
        let root_state_id = match create_fork_session(
            state,
            &source_session_id,
            &target,
            &loaded_context,
            &new_session_id,
            &title,
        )
        .await
        {
            Ok(root_state_id) => root_state_id,
            Err(error) => {
                let _ = remove_journal(&data_dir, &source_session_id);
                return Err(error);
            }
        };
        if let Err(error) = remove_journal(&data_dir, &source_session_id) {
            tracing::warn!(%source_session_id, %error, "fork journal cleanup failed");
        }
        return Ok(StateForkResult {
            session_id: new_session_id,
            state_id: root_state_id,
            backup_state_id,
        });
    }

    let conflict_delta = if directory_drift {
        directory::diff_trees(
            &git,
            &data_dir,
            &source_session_id,
            &target_tree,
            &actual_tree,
        )
        .await
        .unwrap_or_default()
    } else {
        ResourceDelta::default()
    };
    if !request.confirm_resource_restore {
        let conflict = providers::build_provider_conflict(
            if directory_drift {
                Some(conflict_delta)
            } else {
                None
            },
            actual_tree,
            target_tree,
            &provider_drifts,
        )
        .expect("directory or provider drift produces a conflict");
        return Err(StateSwitchError::ResourceConflict(Box::new(conflict)));
    }

    let backup_id = Uuid::new_v4().to_string();
    let (backup_providers, backup_errors) =
        providers::capture_providers(providers::CaptureProvidersInput {
            state,
            session_id: &source_session_id,
            new_state_id: &backup_id,
            data_dir: &data_dir,
            root_key: &root_key,
            workspace_path: &workspace_path,
            parent: Some(&current_head),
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
        &source_session_id,
        &canonical,
        SnapshotBudget::default(),
    )
    .await
    .map_err(|error| git_or_internal("capture drift backup failed", error))?;
    if snapshot.tree_hash != actual_tree {
        let fresh_delta = directory::diff_trees(
            &git,
            &data_dir,
            &source_session_id,
            &target_tree,
            &snapshot.tree_hash,
        )
        .await
        .unwrap_or_default();
        let conflict = providers::build_provider_conflict(
            Some(fresh_delta),
            snapshot.tree_hash,
            target_tree,
            &provider_drifts,
        )
        .expect("fresh directory drift produces a conflict");
        return Err(StateSwitchError::ResourceConflict(Box::new(conflict)));
    }
    let head_tree = current_head.resource_tree_hash.clone();
    let backup_delta = if head_tree.is_empty() {
        ResourceDelta::default()
    } else {
        directory::diff_trees(
            &git,
            &data_dir,
            &source_session_id,
            &head_tree,
            &actual_tree,
        )
        .await
        .unwrap_or_default()
    };
    create_backup_state(
        state,
        &source_session_id,
        &backup_id,
        &current_head,
        snapshot,
        backup_delta,
        &actual_tree,
        false,
        &backup_providers,
    )
    .await?;
    backup_state_id = Some(backup_id.clone());

    let now = now_ms();
    let mut journal = RestoreJournal {
        session_id: source_session_id.clone(),
        target_state_id: target.state.id.clone(),
        target_tree_hash: target_tree.clone(),
        target_context_snapshot_id: target.state.context_snapshot_id.clone(),
        previous_state_id: Some(current_head.id.clone()),
        backup_state_id: Some(backup_id),
        from_tree_hash: actual_tree.clone(),
        phase: JOURNAL_PREPARED.to_string(),
        started_at: now,
        updated_at: now,
        kind: "fork".to_string(),
        new_session_id: Some(new_session_id.clone()),
        new_session_title: Some(title.clone()),
        provider_restores: provider_drifted,
    };
    write_journal(&data_dir, &journal).map_err(StateSwitchError::Internal)?;
    if directory_drift {
        directory::restore_tree(
            &git,
            &data_dir,
            &source_session_id,
            &canonical,
            &actual_tree,
            &target_tree,
        )
        .await
        .map_err(|error| match classify_git_failure(&error) {
            Some(failure) => failure,
            None => StateSwitchError::Internal(anyhow!(
                "restore managed directory failed (fork journal retained): {error}"
            )),
        })?;
    }
    update_journal(&data_dir, &mut journal, JOURNAL_DIRECTORY_RESTORED)
        .map_err(StateSwitchError::Internal)?;
    if provider_drifted {
        if let Err(error) = providers::restore_providers(
            state,
            &source_session_id,
            &data_dir,
            &target.state.id,
            &root_key,
            &workspace_path,
            &provider_drifts,
        )
        .await
        {
            let _ = remove_journal(&data_dir, &source_session_id);
            return Err(error);
        }
        update_journal(&data_dir, &mut journal, JOURNAL_PROVIDERS_RESTORED)
            .map_err(StateSwitchError::Internal)?;
    }

    let root_state_id = match create_fork_session(
        state,
        &source_session_id,
        &target,
        &loaded_context,
        &new_session_id,
        &title,
    )
    .await
    {
        Ok(root_state_id) => root_state_id,
        Err(error) => {
            let _ = remove_journal(&data_dir, &source_session_id);
            return Err(error);
        }
    };
    if let Err(error) = remove_journal(&data_dir, &source_session_id) {
        tracing::warn!(%source_session_id, %error, "fork journal cleanup failed");
    }
    Ok(StateForkResult {
        session_id: new_session_id,
        state_id: root_state_id,
        backup_state_id,
    })
}

/// Roll an interrupted fork journal forward: restore the directory to the
/// target tree if needed, then finish creating the forked session. The source
/// session's head cursor and transcript are never changed.
pub(super) async fn recover_fork_journal(
    state: &Arc<Mutex<AppState>>,
    journal: &RestoreJournal,
) -> Result<()> {
    let source_session_id = journal.session_id.clone();
    let data_dir = {
        let st = state.lock().await;
        st.data_dir.clone()
    };
    let Some(new_session_id) = journal.new_session_id.clone() else {
        remove_journal(&data_dir, &source_session_id)?;
        return Ok(());
    };
    let target = {
        let st = state.lock().await;
        if !session_exists(&st.db, &source_session_id)? {
            let exists = session_row_exists(&st.db, &new_session_id)?;
            if !exists {
                transcripts::remove_session_files(&data_dir, &new_session_id);
            }
            remove_journal(&data_dir, &source_session_id)?;
            return Ok(());
        }
        let Some(target_row) = state_by_id(&st.db, &source_session_id, &journal.target_state_id)?
        else {
            let exists = session_row_exists(&st.db, &new_session_id)?;
            if !exists {
                transcripts::remove_session_files(&data_dir, &new_session_id);
            }
            remove_journal(&data_dir, &source_session_id)?;
            return Ok(());
        };
        load_target_resource(&st.db, &source_session_id, target_row)
            .map_err(|error| anyhow!("load fork target state: {error:?}"))?
    };

    let new_exists = {
        let st = state.lock().await;
        session_row_exists(&st.db, &new_session_id)?
    };
    if new_exists {
        remove_journal(&data_dir, &source_session_id)?;
        return Ok(());
    }
    if journal.provider_restores && journal.phase != JOURNAL_PROVIDERS_RESTORED {
        return Err(anyhow!(
            "fork provider restore journal requires the live plugin provider runtime; journal retained"
        ));
    }

    let summary = {
        let st = state.lock().await;
        sessions::session_summary(&st.db, &source_session_id)?
            .ok_or_else(|| anyhow!("source session disappeared during fork recovery"))?
    };
    let root = {
        let st = state.lock().await;
        resolve_root(&st, &source_session_id, &summary).map_err(|reason| anyhow!(reason))?
    };
    let canonical = crate::workspace::simple_canonicalize(&root)?;
    let loaded_context = context::load_context(&data_dir, &target.state.context_snapshot_id)?;
    let git = GitRunner::default();
    let git_dir = directory::snapshot_repo_dir(&data_dir, &source_session_id)?;
    if target.owner_session_id != source_session_id {
        directory::ensure_shared_objects(
            &git,
            &data_dir,
            &source_session_id,
            &target.owner_session_id,
        )
        .await?;
    }
    verify_target_objects(&git, &git_dir, &target)
        .await
        .map_err(|error| anyhow!("verify fork target snapshot objects: {error:?}"))?;
    let actual_tree = directory::current_tree_hash(
        &git,
        &data_dir,
        &source_session_id,
        &canonical,
        SnapshotBudget::default(),
    )
    .await?;
    if actual_tree != target.resource_tree {
        directory::restore_tree(
            &git,
            &data_dir,
            &source_session_id,
            &canonical,
            &actual_tree,
            &target.resource_tree,
        )
        .await?;
    }
    let title = journal
        .new_session_title
        .clone()
        .unwrap_or_else(|| forked_session_title(&summary.title));
    create_fork_session(
        state,
        &source_session_id,
        &target,
        &loaded_context,
        &new_session_id,
        &title,
    )
    .await
    .map_err(|error| anyhow!("create recovered forked session: {error:?}"))?;
    remove_journal(&data_dir, &source_session_id)?;
    tracing::info!(%source_session_id, new_session_id = %new_session_id, target = %target.state.id, "rolled forward forked session journal");
    Ok(())
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_fork_journal_for_test(
    data_dir: &Path,
    source_session_id: &str,
    target_state_id: &str,
    target_tree_hash: &str,
    target_context_snapshot_id: &str,
    previous_state_id: Option<&str>,
    backup_state_id: Option<&str>,
    from_tree_hash: &str,
    new_session_id: &str,
    new_session_title: &str,
    phase: &str,
) -> Result<()> {
    let now = now_ms();
    let journal = RestoreJournal {
        session_id: source_session_id.to_string(),
        target_state_id: target_state_id.to_string(),
        target_tree_hash: target_tree_hash.to_string(),
        target_context_snapshot_id: target_context_snapshot_id.to_string(),
        previous_state_id: previous_state_id.map(str::to_string),
        backup_state_id: backup_state_id.map(str::to_string),
        from_tree_hash: from_tree_hash.to_string(),
        phase: phase.to_string(),
        started_at: now,
        updated_at: now,
        kind: "fork".to_string(),
        new_session_id: Some(new_session_id.to_string()),
        new_session_title: Some(new_session_title.to_string()),
        provider_restores: false,
    };
    write_journal(data_dir, &journal)
}
