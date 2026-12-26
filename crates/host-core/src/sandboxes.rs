//! Shared sandbox workspaces (stage 13).
//!
//! A sandbox is a host-owned directory at `<data_dir>/sandboxes/<id>/` paired
//! with an immutable initial directory snapshot. File tools of a session
//! bound to the sandbox use that directory as their workspace root; reset
//! restores it through the existing `session_states` directory snapshot
//! machinery. This is a filesystem root boundary, not a VM or process jail.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database};
use crate::session_states::directory::{self, SnapshotBudget};
use crate::session_states::ResourceDelta;
use crate::session_worktrees::git::GitRunner;
use crate::sessions::{self, SessionSummary};
use crate::state::AppState;

pub const MAX_NAME_CHARS: usize = 80;
const KV_NAMESPACE: &str = "sandbox";
const DEFAULT_NAME: &str = "Sandbox";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxError {
    pub code: String,
    pub message: String,
}

impl SandboxError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID_ARGUMENT", message)
    }

    fn not_found(id: &str) -> Self {
        Self::new("NOT_FOUND", format!("sandbox not found: {id}"))
    }

    fn internal(error: impl ToString) -> Self {
        Self::new("INTERNAL", error.to_string())
    }
}

impl std::fmt::Display for SandboxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SandboxError {}

impl From<anyhow::Error> for SandboxError {
    fn from(error: anyhow::Error) -> Self {
        Self::internal(error)
    }
}

impl From<rusqlite::Error> for SandboxError {
    fn from(error: rusqlite::Error) -> Self {
        Self::internal(error)
    }
}

impl From<serde_json::Error> for SandboxError {
    fn from(error: serde_json::Error) -> Self {
        Self::internal(error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxSummary {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetOutcome {
    pub sandbox: SandboxSummary,
    pub delta: ResourceDelta,
}

#[derive(Debug, Clone, Default)]
pub struct OpenSessionOptions {
    pub title: Option<String>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub mode: Option<String>,
    pub thinking_level: Option<String>,
    pub permission_mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSandbox {
    pub id: String,
    pub name: String,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InitialSnapshot {
    commit: String,
    tree: String,
}

pub fn sandboxes_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("sandboxes")
}

pub fn root_path_for(data_dir: &Path, id: &str) -> PathBuf {
    sandboxes_dir(data_dir).join(id)
}

fn snapshot_key(id: &str) -> String {
    format!("sandbox-{id}")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

pub fn normalize_name(raw: Option<&str>) -> Result<String, SandboxError> {
    let name = raw.unwrap_or(DEFAULT_NAME).trim();
    if name.is_empty() {
        return Err(SandboxError::invalid("sandbox name must not be empty"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(SandboxError::invalid(format!(
            "sandbox name must be at most {MAX_NAME_CHARS} characters"
        )));
    }
    if name
        .chars()
        .any(|ch| ch == '\0' || ch == '\n' || ch == '\r')
    {
        return Err(SandboxError::invalid(
            "sandbox name must not contain control characters",
        ));
    }
    Ok(name.to_string())
}

fn row_to_sandbox(row: &rusqlite::Row<'_>) -> rusqlite::Result<SandboxSummary> {
    let created_at: i64 = row.get(3)?;
    let updated_at: i64 = row.get(4)?;
    let archived_at: Option<i64> = row.get(5)?;
    Ok(SandboxSummary {
        id: row.get(0)?,
        name: row.get(1)?,
        root_path: row.get(2)?,
        created_at: ms_to_ts(created_at),
        updated_at: ms_to_ts(updated_at),
        archived_at: archived_at.map(ms_to_ts),
    })
}

const SANDBOX_COLUMNS: &str = "id, name, root_path, created_at, updated_at, archived_at";

pub fn list(db: &Database) -> Result<Vec<SandboxSummary>, SandboxError> {
    let sql = format!(
        "SELECT {SANDBOX_COLUMNS} FROM sandboxes
         ORDER BY (archived_at IS NOT NULL) ASC, updated_at DESC, id DESC"
    );
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt.query_map([], row_to_sandbox)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn get(db: &Database, id: &str) -> Result<Option<SandboxSummary>, SandboxError> {
    if !valid_id(id) {
        return Ok(None);
    }
    let sql = format!("SELECT {SANDBOX_COLUMNS} FROM sandboxes WHERE id = ?1");
    Ok(db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![id], row_to_sandbox)
        .optional()?)
}

fn require_sandbox(db: &Database, id: &str) -> Result<SandboxSummary, SandboxError> {
    get(db, id)?.ok_or_else(|| SandboxError::not_found(id))
}

pub async fn create(
    state: &Arc<Mutex<AppState>>,
    raw_name: Option<&str>,
) -> Result<SandboxSummary, SandboxError> {
    let name = normalize_name(raw_name)?;
    let data_dir = {
        let st = state.lock().await;
        st.data_dir.clone()
    };
    let id = Uuid::new_v4().to_string();
    fs::create_dir_all(sandboxes_dir(&data_dir)).map_err(SandboxError::internal)?;
    let root = root_path_for(&data_dir, &id);
    fs::create_dir(&root).map_err(SandboxError::internal)?;
    let canonical = crate::workspace::simple_canonicalize(&root).unwrap_or_else(|_| root.clone());
    let key = snapshot_key(&id);
    let git = GitRunner::default();
    let snapshot = match directory::snapshot_directory(
        &git,
        &data_dir,
        &key,
        &canonical,
        SnapshotBudget::default(),
    )
    .await
    {
        Ok(snapshot) => snapshot,
        Err(error) => {
            let _ = fs::remove_dir_all(&root);
            directory::remove_session_repo(&data_dir, &key);
            return Err(SandboxError::internal(error));
        }
    };
    let initial = InitialSnapshot {
        commit: snapshot.commit_hash,
        tree: snapshot.tree_hash,
    };
    let now = now_ms();
    let root_text = canonical.to_string_lossy().into_owned();
    let summary = {
        let st = state.lock().await;
        let insert = (|| -> Result<SandboxSummary, SandboxError> {
            st.db
                .conn()
                .prepare_cached(
                    "INSERT INTO sandboxes
                        (id, name, root_path, created_at, updated_at, archived_at)
                     VALUES (?1, ?2, ?3, ?4, ?4, NULL)",
                )?
                .execute(params![id, name, root_text, now])?;
            st.db.kv_set(
                KV_NAMESPACE,
                &format!("initial:{id}"),
                &serde_json::to_value(&initial)?,
            )?;
            Ok(SandboxSummary {
                id: id.clone(),
                name,
                root_path: root_text,
                created_at: ms_to_ts(now),
                updated_at: ms_to_ts(now),
                archived_at: None,
            })
        })();
        match insert {
            Ok(summary) => summary,
            Err(error) => {
                drop(st);
                let _ = fs::remove_dir_all(&root);
                directory::remove_session_repo(&data_dir, &key);
                return Err(error);
            }
        }
    };
    Ok(summary)
}

pub fn rename(db: &Database, id: &str, raw_name: &str) -> Result<SandboxSummary, SandboxError> {
    let existing = require_sandbox(db, id)?;
    if existing.archived_at.is_some() {
        return Err(SandboxError::new(
            "SANDBOX_ARCHIVED",
            "the sandbox is archived",
        ));
    }
    let name = normalize_name(Some(raw_name))?;
    db.conn()
        .prepare_cached("UPDATE sandboxes SET name = ?2, updated_at = ?3 WHERE id = ?1")?
        .execute(params![id, name, now_ms()])?;
    require_sandbox(db, id)
}

pub fn archive(db: &Database, id: &str) -> Result<SandboxSummary, SandboxError> {
    let existing = require_sandbox(db, id)?;
    if existing.archived_at.is_some() {
        return Ok(existing);
    }
    let now = now_ms();
    db.conn()
        .prepare_cached(
            "UPDATE sandboxes SET archived_at = ?2, updated_at = ?2
             WHERE id = ?1 AND archived_at IS NULL",
        )?
        .execute(params![id, now])?;
    require_sandbox(db, id)
}

fn initial_snapshot(db: &Database, id: &str) -> Result<InitialSnapshot, SandboxError> {
    let value = db
        .kv_get(KV_NAMESPACE, &format!("initial:{id}"))?
        .ok_or_else(|| {
            SandboxError::new(
                "SANDBOX_SNAPSHOT_MISSING",
                "the sandbox initial snapshot is missing",
            )
        })?;
    serde_json::from_value(value).map_err(|error| {
        SandboxError::new(
            "SANDBOX_SNAPSHOT_MISSING",
            format!("the sandbox initial snapshot is unreadable: {error}"),
        )
    })
}

fn remove_root_entry(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        #[cfg(windows)]
        {
            if fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false) {
                fs::remove_dir(path)?;
            } else {
                fs::remove_file(path)?;
            }
        }
        #[cfg(not(windows))]
        {
            fs::remove_file(path)?;
        }
        return Ok(());
    }
    if meta.is_dir() {
        fs::remove_dir_all(path)?;
        return Ok(());
    }
    #[cfg(windows)]
    if meta.permissions().readonly() {
        #[allow(clippy::permissions_set_readonly_false)]
        {
            let mut permissions = meta.permissions();
            permissions.set_readonly(false);
            let _ = fs::set_permissions(path, permissions);
        }
    }
    fs::remove_file(path)?;
    Ok(())
}

fn clear_root(root: &Path) -> Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        remove_root_entry(&entry.path())?;
    }
    Ok(())
}

pub async fn reset(
    state: &Arc<Mutex<AppState>>,
    id: &str,
    confirmed: bool,
) -> Result<ResetOutcome, SandboxError> {
    if !confirmed {
        return Err(SandboxError::new(
            "SANDBOX_CONFIRMATION_REQUIRED",
            "resetting a sandbox requires confirmation",
        ));
    }
    let (data_dir, snapshot) = {
        let st = state.lock().await;
        let sandbox = require_sandbox(&st.db, id)?;
        if sandbox.archived_at.is_some() {
            return Err(SandboxError::new(
                "SANDBOX_ARCHIVED",
                "the sandbox is archived",
            ));
        }
        let busy: bool = st.db.conn().query_row(
            "SELECT EXISTS(
                SELECT 1 FROM turns t
                JOIN sessions s ON s.id = t.session_id
                WHERE s.sandbox_id = ?1 AND t.status = 'running'
             )",
            params![id],
            |row| row.get(0),
        )?;
        if busy {
            return Err(SandboxError::new(
                "SANDBOX_BUSY",
                "a session in this sandbox is still running",
            ));
        }
        let snapshot = initial_snapshot(&st.db, id)?;
        (st.data_dir.clone(), snapshot)
    };
    let root = root_path_for(&data_dir, id);
    if !root.exists() {
        fs::create_dir_all(&root).map_err(SandboxError::internal)?;
    }
    let canonical = crate::workspace::simple_canonicalize(&root).unwrap_or(root);
    let key = snapshot_key(id);
    let git = GitRunner::default();
    let current =
        directory::current_tree_hash(&git, &data_dir, &key, &canonical, SnapshotBudget::default())
            .await
            .map_err(SandboxError::internal)?;
    let delta =
        directory::restore_tree(&git, &data_dir, &key, &canonical, &current, &snapshot.tree)
            .await
            .map_err(SandboxError::internal)?;
    // The initial snapshot is empty by contract. `restore_tree` deliberately
    // leaves ignored and untracked `.git` entries alone, so an explicit reset
    // clears what remains and verifies the working tree against the snapshot.
    clear_root(&canonical).map_err(SandboxError::internal)?;
    let verified =
        directory::current_tree_hash(&git, &data_dir, &key, &canonical, SnapshotBudget::default())
            .await
            .map_err(SandboxError::internal)?;
    if verified != snapshot.tree {
        return Err(SandboxError::new(
            "SANDBOX_RESET_FAILED",
            format!(
                "sandbox root does not match its initial snapshot after reset (commit {})",
                snapshot.commit
            ),
        ));
    }
    let updated = {
        let st = state.lock().await;
        st.db
            .conn()
            .prepare_cached("UPDATE sandboxes SET updated_at = ?2 WHERE id = ?1")?
            .execute(params![id, now_ms()])?;
        require_sandbox(&st.db, id)?
    };
    Ok(ResetOutcome {
        sandbox: updated,
        delta,
    })
}

pub fn open_session(
    db: &Database,
    id: &str,
    options: OpenSessionOptions,
) -> Result<SessionSummary, SandboxError> {
    let sandbox = require_sandbox(db, id)?;
    if sandbox.archived_at.is_some() {
        return Err(SandboxError::new(
            "SANDBOX_ARCHIVED",
            "the sandbox is archived",
        ));
    }
    let title = options
        .title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| sandbox.name.clone());
    let title: String = title.chars().take(80).collect();
    let session = sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            title: Some(title),
            mode: options.mode,
            provider_id: options.provider_id,
            model_id: options.model_id,
            project_path: None,
            thinking_level: options.thinking_level,
            permission_mode: options.permission_mode,
        },
    )?;
    db.conn()
        .prepare_cached("UPDATE sessions SET sandbox_id = ?2 WHERE id = ?1")?
        .execute(params![session.id, id])?;
    sessions::session_summary(db, &session.id)?
        .ok_or_else(|| SandboxError::new("INTERNAL", "created sandbox session is missing"))
}

/// Resolve the sandbox bound to a session, including archived sandboxes.
pub fn session_sandbox(
    db: &Database,
    session_id: &str,
) -> Result<Option<SessionSandbox>, SandboxError> {
    Ok(db
        .conn()
        .prepare_cached(
            "SELECT sb.id, sb.name, sb.archived_at
             FROM sessions s JOIN sandboxes sb ON sb.id = s.sandbox_id
             WHERE s.id = ?1",
        )?
        .query_row(params![session_id], |row| {
            Ok(SessionSandbox {
                id: row.get(0)?,
                name: row.get(1)?,
                archived: row.get::<_, Option<i64>>(2)?.is_some(),
            })
        })
        .optional()?)
}

/// Active sandbox binding for Browser tool gating; archived sandboxes are
/// intentionally absent so a new browser action cannot reopen them.
pub fn active_sandbox_for_session(
    db: &Database,
    session_id: &str,
) -> Result<Option<SessionSandbox>, SandboxError> {
    Ok(session_sandbox(db, session_id)?.filter(|sandbox| !sandbox.archived))
}

/// Workspace root of a sandbox-bound session, or `None` for ordinary sessions.
pub fn tool_root(
    db: &Database,
    data_dir: &Path,
    session_id: &str,
) -> Result<Option<PathBuf>, SandboxError> {
    let Some(sandbox) = session_sandbox(db, session_id)? else {
        return Ok(None);
    };
    let root = root_path_for(data_dir, &sandbox.id);
    if !root.is_dir() {
        return Err(SandboxError::new(
            "SANDBOX_ROOT_MISSING",
            "the sandbox workspace folder no longer exists",
        ));
    }
    Ok(Some(root))
}

#[cfg(test)]
mod tests;
