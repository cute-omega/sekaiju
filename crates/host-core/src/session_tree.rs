//! Read model for the session tree.
//!
//! A session's transcript is linear, but a user turn owns regenerate history:
//! archived branches live in `<session>.revisions.jsonl` and in the
//! `message_revisions` index. The tree surface needs both in one response so it
//! never races `session.get` against per-turn revision reads.

use std::collections::BTreeMap;

use anyhow::Result;
use rusqlite::params;
use serde::Serialize;

use crate::db::Database;
use crate::sessions::{self, UiMessage};
use crate::transcripts::{self, MessageRecord, RevisionPayload};

/// Characters kept per node label.
const PREVIEW_CHARS: usize = 200;
/// Transcript rows returned before the response is marked truncated.
const MAX_MESSAGES: usize = 5_000;
/// Regenerate families returned (one per user turn).
const MAX_BRANCH_ROOTS: usize = 64;
/// Archived variants returned per family.
const MAX_REVISIONS_PER_ROOT: usize = 16;
/// Messages returned inside one variant.
const MAX_BRANCH_MESSAGES: usize = 80;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTreeNode {
    pub id: String,
    pub role: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    /// Regenerate family this user turn owns, when it owns one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_root_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_revision: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTreeCompaction {
    pub id: String,
    pub created_at: String,
    pub summary: String,
    pub through_message_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTreeRevision {
    pub index: i64,
    pub is_active: bool,
    pub created_at: String,
    pub message_count: i64,
    /// True when the payload is the live transcript suffix, not an archived copy.
    pub live: bool,
    pub messages: Vec<SessionTreeNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTreeBranch {
    pub root_user_id: String,
    pub revisions: Vec<SessionTreeRevision>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTree {
    pub session_id: String,
    /// Last transcript row: where the session would continue today.
    pub leaf_id: Option<String>,
    /// A running turn owns the session; the UI must not switch branches.
    pub running: bool,
    pub messages: Vec<SessionTreeNode>,
    pub compactions: Vec<SessionTreeCompaction>,
    pub branches: Vec<SessionTreeBranch>,
    /// Any cap above dropped data.
    pub truncated: bool,
}

/// Build the tree for one session, or `None` when the session is unknown.
pub fn build(db: &Database, session_id: &str) -> Result<Option<SessionTree>> {
    let Some(detail) = sessions::get_session(db, session_id)? else {
        return Ok(None);
    };
    let running = sessions::session_has_running_turn(db, session_id).unwrap_or(false);

    let mut truncated = false;
    let mut nodes = Vec::new();
    for message in &detail.messages {
        if nodes.len() >= MAX_MESSAGES {
            truncated = true;
            break;
        }
        nodes.push(ui_node(message));
    }
    let leaf_id = nodes.last().map(|node| node.id.clone());

    let compactions = detail
        .compactions
        .iter()
        .map(|compaction| SessionTreeCompaction {
            id: compaction.id.clone(),
            created_at: compaction.created_at.clone(),
            summary: truncate(&compaction.summary, PREVIEW_CHARS),
            through_message_id: compaction.through_message_id.clone(),
        })
        .collect();

    let mut branches = Vec::new();
    for (root_user_id, summaries) in session_revisions(db, session_id)? {
        if branches.len() >= MAX_BRANCH_ROOTS {
            truncated = true;
            break;
        }
        let mut revisions = Vec::new();
        for (position, summary) in summaries.into_iter().enumerate() {
            if position >= MAX_REVISIONS_PER_ROOT {
                truncated = true;
                break;
            }
            let (live, mut messages) = match transcripts::read_revision(
                db.data_dir(),
                session_id,
                &root_user_id,
                summary.revision_index,
            )? {
                Some(RevisionPayload::Stored(record)) => (
                    false,
                    record.messages.iter().map(record_node).collect::<Vec<_>>(),
                ),
                // A live branch is the transcript suffix rooted at the user
                // turn; materialize it from the messages already read.
                Some(RevisionPayload::Live(_)) => {
                    (true, live_suffix(&detail.messages, &root_user_id))
                }
                None => (false, Vec::new()),
            };
            if messages.len() > MAX_BRANCH_MESSAGES {
                messages.truncate(MAX_BRANCH_MESSAGES);
                truncated = true;
            }
            revisions.push(SessionTreeRevision {
                index: summary.revision_index,
                is_active: summary.is_active,
                created_at: summary.created_at,
                message_count: summary.message_count,
                live,
                messages,
            });
        }
        branches.push(SessionTreeBranch {
            root_user_id,
            revisions,
        });
    }

    Ok(Some(SessionTree {
        session_id: session_id.to_string(),
        leaf_id,
        running,
        messages: nodes,
        compactions,
        branches,
        truncated,
    }))
}

/// Every regenerate family of one session, ordered by root then revision.
fn session_revisions(
    db: &Database,
    session_id: &str,
) -> Result<BTreeMap<String, Vec<sessions::MessageRevisionSummary>>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT root_user_id, revision_index, is_active, created_at, message_count
         FROM message_revisions
         WHERE session_id = ?1
         ORDER BY root_user_id ASC, revision_index ASC",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            sessions::MessageRevisionSummary {
                revision_index: row.get(1)?,
                is_active: row.get::<_, i64>(2)? != 0,
                created_at: crate::db::ms_to_ts(row.get(3)?),
                message_count: row.get(4)?,
            },
        ))
    })?;
    let mut out: BTreeMap<String, Vec<sessions::MessageRevisionSummary>> = BTreeMap::new();
    for row in rows {
        let (root, summary) = row?;
        out.entry(root).or_default().push(summary);
    }
    Ok(out)
}

fn live_suffix(messages: &[UiMessage], root_user_id: &str) -> Vec<SessionTreeNode> {
    let Some(start) = messages
        .iter()
        .position(|message| message.id == root_user_id)
    else {
        return Vec::new();
    };
    messages[start..].iter().map(ui_node).collect()
}

fn ui_node(message: &UiMessage) -> SessionTreeNode {
    SessionTreeNode {
        id: message.id.clone(),
        role: message.role.clone(),
        created_at: message.created_at.clone(),
        text: Some(truncate(&message.content, PREVIEW_CHARS)),
        tool_name: message.tool_name.clone(),
        is_error: message.is_error,
        revision_root_id: message.revision_root_id.clone(),
        revision_count: message.revision_count,
        active_revision: message.active_revision,
    }
}

fn record_node(record: &MessageRecord) -> SessionTreeNode {
    SessionTreeNode {
        id: record.id.clone(),
        role: record.role.clone(),
        created_at: record.created_at.clone(),
        text: Some(truncate(&block_text(&record.blocks), PREVIEW_CHARS)),
        tool_name: record.tool_name.clone(),
        is_error: record.is_error.then_some(true),
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
    }
}

/// First readable text of a canonical block array, without copying the rest.
fn block_text(blocks: &serde_json::Value) -> String {
    let Some(items) = blocks.as_array() else {
        return String::new();
    };
    for block in items {
        match block.get("type").and_then(|kind| kind.as_str()) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(|text| text.as_str()) {
                    if !text.trim().is_empty() {
                        return text.to_string();
                    }
                }
            }
            Some("thinking") => {
                if let Some(text) = block.get("thinking").and_then(|text| text.as_str()) {
                    if !text.trim().is_empty() {
                        return text.to_string();
                    }
                }
            }
            Some("tool_call") | Some("toolCall") => {
                if let Some(name) = block.get("name").and_then(|name| name.as_str()) {
                    return name.to_string();
                }
            }
            _ => {}
        }
        // Tolerant fallback for blocks written by newer providers.
        if let Some(text) = block.get("text").and_then(|text| text.as_str()) {
            if !text.trim().is_empty() {
                return text.to_string();
            }
        }
    }
    String::new()
}

fn truncate(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_string();
    }
    value.chars().take(limit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::{append_message, create_session, save_message_revision};

    fn test_db() -> Database {
        let dir =
            std::env::temp_dir().join(format!("pi-desktop-tree-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Database::open(&dir.join("test.sqlite")).unwrap()
    }

    fn ui_message(id: &str, role: &str, content: &str, created_at: &str) -> UiMessage {
        UiMessage {
            id: id.into(),
            role: role.into(),
            content: content.into(),
            command: None,
            skill_mentions: None,
            attachments: None,
            voice_origin: None,

            background_source: None,
            steering: None,
            interjection: None,
            created_at: created_at.into(),
            thinking: None,
            status: None,
            model_id: None,
            provider_id: None,
            usage: None,
            response_duration_ms: None,
            response_output_tokens: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            nested_parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            model_system: None,
            session_message: None,
        }
    }

    #[test]
    fn an_unknown_session_has_no_tree() {
        let db = test_db();
        assert!(build(&db, "missing").unwrap().is_none());
    }

    #[test]
    fn a_plain_session_is_a_linear_chain() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &ui_message("u1", "user", "Build me a REST API", "2026-10-19T10:00:01Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &ui_message("a1", "assistant", "Creating routes", "2026-10-19T10:00:02Z"),
            None,
        )
        .unwrap();

        let tree = build(&db, &session.id).unwrap().unwrap();
        assert_eq!(tree.session_id, session.id);
        assert_eq!(tree.messages.len(), 2);
        assert_eq!(tree.leaf_id.as_deref(), Some("a1"));
        assert_eq!(tree.messages[0].role, "user");
        assert_eq!(
            tree.messages[0].text.as_deref(),
            Some("Build me a REST API")
        );
        assert!(tree.branches.is_empty());
        assert!(!tree.truncated);
        assert!(!tree.running);
    }

    #[test]
    fn an_archived_revision_becomes_a_branch_with_its_payload() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &ui_message("u1", "user", "Build me a REST API", "2026-10-19T10:00:01Z"),
            None,
        )
        .unwrap();
        let archived = ui_message(
            "a2",
            "assistant",
            "Alternative answer",
            "2026-10-19T10:00:03Z",
        );
        save_message_revision(&db, &session.id, "u1", &[archived], false).unwrap();

        let tree = build(&db, &session.id).unwrap().unwrap();
        assert_eq!(tree.branches.len(), 1);
        let branch = &tree.branches[0];
        assert_eq!(branch.root_user_id, "u1");
        assert_eq!(branch.revisions.len(), 1);
        let revision = &branch.revisions[0];
        assert_eq!(revision.index, 1);
        assert!(!revision.live);
        assert_eq!(revision.messages.len(), 1);
        assert_eq!(revision.messages[0].id, "a2");
        assert_eq!(
            revision.messages[0].text.as_deref(),
            Some("Alternative answer")
        );
    }

    #[test]
    fn revision_cap_marks_the_tree_truncated() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &ui_message("u1", "user", "Build me a REST API", "2026-10-19T10:00:01Z"),
            None,
        )
        .unwrap();
        for index in 0..=MAX_REVISIONS_PER_ROOT {
            let id = format!("a{index}");
            let content = format!("Alternative answer {index}");
            let archived = ui_message(&id, "assistant", &content, "2026-10-19T10:00:03Z");
            save_message_revision(&db, &session.id, "u1", &[archived], false).unwrap();
        }

        let tree = build(&db, &session.id).unwrap().unwrap();
        assert!(tree.truncated);
        assert_eq!(tree.branches.len(), 1);
        assert_eq!(
            tree.branches[0].revisions.len(),
            MAX_REVISIONS_PER_ROOT,
            "the response keeps at most MAX_REVISIONS_PER_ROOT variants"
        );
    }

    #[test]
    fn a_long_message_is_truncated_for_the_panel() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let long = "x".repeat(PREVIEW_CHARS * 2);
        append_message(
            &db,
            &session.id,
            &ui_message("u1", "user", &long, "2026-10-19T10:00:01Z"),
            None,
        )
        .unwrap();
        let tree = build(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            tree.messages[0].text.as_deref().unwrap().chars().count(),
            PREVIEW_CHARS
        );
    }
}
