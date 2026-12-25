//! Retention-window hygiene and startup garbage collection for the state
//! snapshot stores.
//!
//! GC removes only unreachable data: context manifests/objects not referenced
//! by any state row, snapshot repositories for deleted sessions, unreferenced
//! orphan resource rows, and snapshot commits no longer referenced by a
//! resource row of a live session. Everything reachable from a state row or
//! the live head is preserved.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use anyhow::Result;
use tokio::sync::Mutex;

use crate::db::Database;
use crate::session_worktrees::git::GitRunner;
use crate::state::AppState;

use super::context;
use super::directory;

fn gc_context_store(db: &Database, data_dir: &Path) -> Result<()> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT DISTINCT context_snapshot_id FROM session_states
         WHERE context_snapshot_id != ''",
    )?;
    let referenced: HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .collect();

    let contexts = context::contexts_dir(data_dir);
    let mut keep_objects: HashSet<String> = HashSet::new();
    let mut conservative = false;
    if let Ok(entries) = fs::read_dir(&contexts) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
                continue;
            };
            if !referenced.contains(stem) {
                if let Err(error) = fs::remove_file(&path) {
                    tracing::warn!(path = %path.display(), %error, "state context GC failed");
                }
                continue;
            }
            let parsed = fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
            let Some(manifest) = parsed else {
                conservative = true;
                continue;
            };
            let Some(entries) = manifest.get("entries").and_then(|value| value.as_array()) else {
                conservative = true;
                continue;
            };
            for entry in entries {
                if let Some(hash) = entry.get("hash").and_then(|value| value.as_str()) {
                    keep_objects.insert(hash.to_string());
                } else {
                    conservative = true;
                }
            }
        }
    } else if !referenced.is_empty() {
        // Referenced contexts exist in the DB but the directory is gone.
        conservative = true;
    }
    if conservative {
        return Ok(());
    }
    let objects = context::objects_dir(data_dir);
    if let Ok(entries) = fs::read_dir(&objects) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if keep_objects.contains(name) {
                continue;
            }
            if let Err(error) = fs::remove_file(&path) {
                tracing::warn!(path = %path.display(), %error, "state object GC failed");
            }
        }
    }
    Ok(())
}

fn gc_orphan_repos(data_dir: &Path, live_sessions: &HashSet<String>) {
    let git_root = directory::snapshots_root(data_dir).join("git");
    if let Ok(entries) = fs::read_dir(&git_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Some(session_id) = name.strip_suffix(".git") else {
                continue;
            };
            if !live_sessions.contains(session_id) {
                if let Err(error) = fs::remove_dir_all(&path) {
                    tracing::warn!(
                        path = %path.display(),
                        %error,
                        "orphan state snapshot repository GC failed"
                    );
                }
            }
        }
    }
}

type SessionCommits = HashMap<String, HashSet<String>>;

fn load_retention_state(
    db: &Database,
) -> Result<(HashSet<String>, HashSet<String>, SessionCommits)> {
    let mut sessions_stmt = db.conn().prepare_cached("SELECT id FROM sessions")?;
    let live_sessions: HashSet<String> = sessions_stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .collect();
    // A fork's states can reference resource rows captured by another session,
    // and the fork repository reaches those objects through an alternate. Keep
    // the owner's repository and its snapshot refs for as long as any state
    // still references those rows.
    let mut commits_stmt = db.conn().prepare_cached(
        "SELECT r.session_id, r.commit_hash
         FROM session_state_resources r
         WHERE r.commit_hash != ''
           AND EXISTS(SELECT 1 FROM session_states s
                      WHERE s.resource_snapshot_id = r.id)",
    )?;
    let mut commits: HashMap<String, HashSet<String>> = HashMap::new();
    let mut owner_sessions: HashSet<String> = HashSet::new();
    for row in commits_stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (owner_session_id, commit_hash) = row?;
        owner_sessions.insert(owner_session_id.clone());
        if !commit_hash.is_empty() {
            commits
                .entry(owner_session_id)
                .or_default()
                .insert(commit_hash);
        }
    }
    Ok((live_sessions, owner_sessions, commits))
}

async fn gc_snapshot_refs(
    data_dir: &Path,
    repositories: &HashSet<String>,
    commits: &HashMap<String, HashSet<String>>,
) {
    let git = GitRunner::default();
    if directory::ensure_snapshot_git(&git).await.is_err() {
        tracing::warn!("git unavailable; skipping state snapshot repository GC");
        return;
    }
    for session_id in repositories {
        let Ok(repo) = directory::snapshot_repo_dir(data_dir, session_id) else {
            continue;
        };
        if !repo.join("HEAD").is_file() {
            continue;
        }
        let Ok(listing) = git
            .run_git_dir(
                &repo,
                &[
                    "for-each-ref",
                    "--format=%(refname) %(objectname)",
                    "refs/pi-desktop/snapshots/",
                ],
            )
            .await
        else {
            continue;
        };
        let referenced = commits.get(session_id);
        let mut removed = false;
        for line in listing.lines() {
            let Some((refname, oid)) = line.trim().split_once(' ') else {
                continue;
            };
            let keep = referenced.is_some_and(|set| set.contains(oid));
            if keep {
                continue;
            }
            if git
                .run_git_dir(&repo, &["update-ref", "-d", refname])
                .await
                .is_ok()
            {
                removed = true;
            }
        }
        if removed {
            if let Err(error) = git
                .run_git_dir(&repo, &["gc", "--prune=now", "--quiet"])
                .await
            {
                tracing::warn!(%session_id, %error, "state snapshot repository gc failed");
            }
        }
    }
}

/// Collect unreachable state snapshot data at startup. Failures are logged and
/// never block host startup or delete reachable state.
pub(super) async fn collect_garbage(state: &Arc<Mutex<AppState>>) {
    let (data_dir, live_sessions, owner_sessions, commits) = {
        let st = state.lock().await;
        let data_dir = st.data_dir.clone();
        directory::clean_temp_files(&data_dir);
        if let Err(error) = gc_context_store(&st.db, &data_dir) {
            tracing::warn!(%error, "state context GC skipped");
        }
        match st.db.conn().execute(
            "DELETE FROM session_state_resources
             WHERE id NOT IN (
               SELECT resource_snapshot_id FROM session_states
               WHERE resource_snapshot_id != ''
             )
             AND id NOT IN (
               SELECT resource_snapshot_id FROM session_state_provider_resources
             )",
            [],
        ) {
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "orphan state resource GC skipped"),
        }
        let (live_sessions, owner_sessions, commits) = match load_retention_state(&st.db) {
            Ok(loaded) => loaded,
            Err(error) => {
                tracing::warn!(%error, "state retention query failed; skipping repository GC");
                return;
            }
        };
        (data_dir, live_sessions, owner_sessions, commits)
    };
    let mut protected_repos = live_sessions;
    protected_repos.extend(owner_sessions);
    gc_orphan_repos(&data_dir, &protected_repos);
    gc_snapshot_refs(&data_dir, &protected_repos, &commits).await;
}

#[cfg(test)]
pub(crate) async fn gc_for_test(state: &Arc<Mutex<AppState>>) {
    collect_garbage(state).await;
}
