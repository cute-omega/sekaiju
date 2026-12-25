//! Lazy import for sessions created before the state tree existed.
//!
//! The first `session.states.list` or `session.states.switch` on a legacy
//! session creates a root state from the current transcript and managed
//! directory. Archived regenerate variants (`message_revisions`) are mapped
//! to context children of that root so old branches remain switchable.

use std::sync::Arc;

use anyhow::Result;
use rusqlite::params;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::context::{self, ContextConfig};
use super::directory::SnapshotBudget;
use super::{
    capture_node, current_state, session_exists, ResourceDelta, ResourceSummary, StateSummary,
};
use crate::db::now_ms;
use crate::sessions::{self, UiMessage};
use crate::state::AppState;
use crate::transcripts::{self, CompactionRecord, RevisionPayload};

/// Bound on legacy regenerate variants imported on first touch.
pub const MAX_LEGACY_REVISION_STATES: usize = 64;

/// Ensure an existing session has at least its root state. Idempotent and
/// serialized by the per-session state migration lock; returns `true` only when
/// this call created the root.
pub async fn ensure_initial_state(state: &Arc<Mutex<AppState>>, session_id: &str) -> Result<bool> {
    let lock = {
        let mut st = state.lock().await;
        st.state_tree_locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let _guard = lock.lock_owned().await;
    {
        let st = state.lock().await;
        if !session_exists(&st.db, session_id)? {
            return Ok(false);
        }
        let has_state: i64 = st.db.conn().query_row(
            "SELECT
                (SELECT COUNT(*) FROM session_states WHERE session_id = ?1) +
                (SELECT COUNT(*) FROM session_state_heads WHERE session_id = ?1)",
            params![session_id],
            |row| row.get(0),
        )?;
        if has_state > 0 {
            return Ok(false);
        }
    }
    capture_node(state, session_id, None, "root", SnapshotBudget::default()).await?;
    if let Err(error) = import_legacy_revision_variants(state, session_id).await {
        tracing::warn!(%session_id, %error, "legacy revision variant import failed");
    }
    Ok(true)
}

fn live_branch_start(messages: &[UiMessage], root_user_id: &str) -> Option<usize> {
    messages
        .iter()
        .position(|message| message.id == root_user_id)
        .or_else(|| {
            messages.iter().position(|message| {
                message.role == "user" && message.revision_root_id.as_deref() == Some(root_user_id)
            })
        })
}

fn valid_compactions(
    compactions: &[CompactionRecord],
    records: &[crate::transcripts::MessageRecord],
) -> Vec<CompactionRecord> {
    compactions
        .iter()
        .filter(|compaction| {
            let Some(through_index) = records
                .iter()
                .position(|record| record.id == compaction.through_message_id)
            else {
                return false;
            };
            compaction.first_kept_message_id.as_ref().is_none_or(|id| {
                records
                    .iter()
                    .position(|record| &record.id == id)
                    .is_some_and(|index| index <= through_index)
            })
        })
        .cloned()
        .collect()
}

/// Map stored archived regenerate variants onto context-edge children of the
/// freshly imported root. Best-effort: individual malformed variants are
/// skipped and never block the root import.
async fn import_legacy_revision_variants(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
) -> Result<()> {
    let (data_dir, root, live_messages, compactions, revisions) = {
        let st = state.lock().await;
        let Some(root) = current_state(&st.db, session_id)? else {
            return Ok(());
        };
        if root.capture_status != "complete" || root.resource_snapshot_id.is_empty() {
            return Ok(());
        }
        let existing_variants: i64 = st.db.conn().query_row(
            "SELECT COUNT(*) FROM session_states
             WHERE session_id = ?1 AND parent_state_id = ?2 AND transition_kind = 'switch-branch'",
            params![session_id, root.id],
            |row| row.get(0),
        )?;
        if existing_variants > 0 {
            return Ok(());
        }
        let Some(detail) = sessions::get_session(&st.db, session_id)? else {
            return Ok(());
        };
        let mut stmt = st.db.conn().prepare_cached(
            "SELECT root_user_id, revision_index
             FROM message_revisions
             WHERE session_id = ?1
             ORDER BY root_user_id ASC, revision_index ASC
             LIMIT ?2",
        )?;
        let revisions = stmt
            .query_map(
                params![session_id, MAX_LEGACY_REVISION_STATES as i64],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        (
            st.data_dir.clone(),
            root,
            detail.messages,
            detail.compactions,
            revisions,
        )
    };

    let config = ContextConfig {
        provider_id: root.summary.context.provider_id.clone(),
        model_id: root.summary.context.model_id.clone(),
        thinking_level: root.summary.context.thinking_level.clone(),
        mode: root.summary.context.mode.clone(),
    };
    let mut pending = Vec::new();
    for (root_user_id, revision_index) in revisions {
        let Some(prefix_start) = live_branch_start(&live_messages, &root_user_id) else {
            continue;
        };
        let prefix = &live_messages[..prefix_start];
        let payload = match transcripts::read_revision(
            &data_dir,
            session_id,
            &root_user_id,
            revision_index,
        ) {
            Ok(Some(payload)) => payload,
            Ok(None) => continue,
            Err(error) => {
                tracing::warn!(%session_id, %root_user_id, revision_index, %error, "skip unreadable legacy revision");
                continue;
            }
        };
        let branch_records = match payload {
            RevisionPayload::Stored(record) => record.messages,
            // A live reference is the same suffix already captured in root.
            RevisionPayload::Live(_) => continue,
        };
        let mut combined: Vec<UiMessage> = prefix.to_vec();
        combined.extend(branch_records.into_iter().map(sessions::record_to_ui));
        let records: Vec<_> = combined
            .iter()
            .map(|message| sessions::ui_to_record(message).0)
            .collect();
        let filtered_compactions = valid_compactions(&compactions, &records);
        let capture = match context::capture_context(
            &data_dir,
            session_id,
            &records,
            &filtered_compactions,
            &config,
            Some(&root.summary.context),
        ) {
            Ok(capture) => capture,
            Err(error) => {
                tracing::warn!(%session_id, %root_user_id, revision_index, %error, "capture legacy revision context failed");
                continue;
            }
        };
        pending.push(capture);
    }
    if pending.is_empty() {
        return Ok(());
    }
    let st = state.lock().await;
    if !session_exists(&st.db, session_id)? {
        return Ok(());
    }
    let tx = st.db.conn().unchecked_transaction()?;
    let now = now_ms();
    for (index, capture) in pending.into_iter().enumerate() {
        let summary = StateSummary {
            transition_kind: "switch-branch".to_string(),
            context: capture.summary,
            resource: ResourceSummary {
                changed: false,
                delta: ResourceDelta::default(),
                unmanaged: root.summary.resource.unmanaged.clone(),
                providers: Vec::new(),
            },
            capture_error: None,
            origin: None,
        };
        let summary_json = serde_json::to_string(&summary)?;
        // Keep imported variants after the root in chronological list order.
        let created = now + 1 + index as i64;
        tx.execute(
            "INSERT INTO session_states
                (id, session_id, parent_state_id, edge_kind, resource_depth,
                 context_snapshot_id, resource_snapshot_id, resource_tree_hash,
                 capture_status, transition_kind, summary_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                Uuid::new_v4().to_string(),
                session_id,
                root.id,
                "context",
                root.resource_depth,
                capture.snapshot_id,
                root.resource_snapshot_id,
                root.resource_tree_hash,
                "complete",
                "switch-branch",
                summary_json,
                created
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}
