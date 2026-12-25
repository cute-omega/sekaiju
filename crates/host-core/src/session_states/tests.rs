use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::sync::Mutex;

use super::context::{self, ContextConfig};
use super::directory::{self, SnapshotBudget};
use super::*;
use crate::session_worktrees::git::GitRunner;
use crate::sessions::{self, SessionCreateOptions, UiMessage};
use crate::state::AppState;
use crate::transcripts::CompactionRecord;

fn message(id: &str, role: &str, content: &str, status: Option<&str>) -> UiMessage {
    let mut value = json!({
        "id": id,
        "role": role,
        "content": content,
        "createdAt": "2026-12-25T00:00:00.000Z",
    });
    if let Some(status) = status {
        value["status"] = json!(status);
    }
    serde_json::from_value(value).unwrap()
}

async fn setup_local() -> (tempfile::TempDir, Arc<Mutex<AppState>>, String, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let project = dir.path().join("project");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("README.md"), "hello\n").unwrap();
    let mut app = AppState::open(&data_dir).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let session_id = {
        let st = state.lock().await;
        sessions::create_session_with_options(
            &st.db,
            SessionCreateOptions {
                title: Some("State tree test".into()),
                project_path: Some(project.to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .unwrap()
        .id
    };
    (dir, state, session_id, project)
}

async fn append_message(
    state: &Arc<Mutex<AppState>>,
    session_id: &str,
    msg: UiMessage,
    kind: &str,
) {
    let _guard = begin_transition(state, session_id).await;
    {
        let st = state.lock().await;
        sessions::append_message(&st.db, session_id, &msg, None).unwrap();
    }
    finish_transition(state, session_id, kind).await.unwrap();
}

async fn append_compaction(state: &Arc<Mutex<AppState>>, session_id: &str) {
    let _guard = begin_transition(state, session_id).await;
    {
        let st = state.lock().await;
        let compaction = CompactionRecord {
            id: "cp1".into(),
            summary: "compacted".into(),
            first_kept_message_id: None,
            through_message_id: "u1".into(),
            tokens_before: 10,
            usage: None,
            retained_tail: None,
            details: None,
            provider_id: None,
            model_id: None,
            created_at: "2026-12-25T00:00:05.000Z".into(),
        };
        sessions::append_compaction(&st.db, session_id, &compaction).unwrap();
    }
    finish_transition(state, session_id, "compaction")
        .await
        .unwrap();
}

async fn list(state: &Arc<Mutex<AppState>>, session_id: &str) -> StateList {
    let st = state.lock().await;
    list_states(&st.db, session_id).unwrap().unwrap()
}

fn list_states(db: &Database, session_id: &str) -> Result<Option<StateList>> {
    super::list(db, session_id)
}

#[test]
fn context_snapshots_are_deterministic_and_share_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let msg = |id: &str, role: &str, text: &str| {
        let record: MessageRecord = {
            let ui = message(id, role, text, Some("complete"));
            let (record, _) = sessions::ui_to_record(&ui);
            record
        };
        record
    };
    let compaction = CompactionRecord {
        id: "cp1".into(),
        summary: "summary".into(),
        first_kept_message_id: None,
        through_message_id: "u1".into(),
        tokens_before: 12,
        usage: None,
        retained_tail: None,
        details: None,
        provider_id: None,
        model_id: None,
        created_at: "2026-12-25T00:00:01.000Z".into(),
    };
    let config = ContextConfig {
        provider_id: Some("provider".into()),
        model_id: Some("model".into()),
        thinking_level: Some("off".into()),
        mode: Some("agent".into()),
    };
    let records = vec![
        msg("u1", "user", "hello"),
        msg("a1", "assistant", "hi there"),
    ];
    let compactions = std::slice::from_ref(&compaction);
    let first =
        context::capture_context(&data_dir, "s1", &records, compactions, &config, None).unwrap();
    let again =
        context::capture_context(&data_dir, "s1", &records, compactions, &config, None).unwrap();
    assert_eq!(first.snapshot_id, again.snapshot_id);
    assert_eq!(first.summary.message_count, 2);
    assert_eq!(first.summary.compaction_count, 1);
    assert_eq!(first.summary.last_user_preview.as_deref(), Some("hello"));
    assert_eq!(
        first.summary.last_assistant_preview.as_deref(),
        Some("hi there")
    );
    let objects_before = fs::read_dir(context::objects_dir(&data_dir))
        .unwrap()
        .flatten()
        .count();
    assert_eq!(objects_before, 3);

    let mut more = records.clone();
    more.push(msg("u2", "user", "next"));
    let second = context::capture_context(
        &data_dir,
        "s1",
        &more,
        compactions,
        &config,
        Some(&first.summary),
    )
    .unwrap();
    assert_ne!(first.snapshot_id, second.snapshot_id);
    assert_eq!(second.summary.message_delta, 1);
    assert_eq!(second.summary.compaction_delta, 0);
    let objects_after = fs::read_dir(context::objects_dir(&data_dir))
        .unwrap()
        .flatten()
        .count();
    assert_eq!(objects_after, 4, "only the new message blob is added");
    let manifest_path =
        context::contexts_dir(&data_dir).join(format!("{}.json", second.snapshot_id));
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    assert_eq!(manifest["entries"].as_array().unwrap().len(), 4);
}

#[tokio::test]
async fn directory_snapshot_captures_worktree_without_touching_user_git() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let repo = crate::session_worktrees::test_support::init_repo(&dir.path().join("repo"));
    let git_cmd = crate::session_worktrees::test_support::git_cmd;
    fs::write(repo.join("deleted.txt"), "gone\n").unwrap();
    git_cmd(&repo, &["add", "deleted.txt"]);
    git_cmd(&repo, &["commit", "-q", "-m", "add deleted"]);
    fs::write(
        repo.join(".gitignore"),
        "ignored.txt\nnode_modules/\n.env\n",
    )
    .unwrap();
    git_cmd(&repo, &["add", ".gitignore"]);
    git_cmd(&repo, &["commit", "-q", "-m", "ignore rules"]);
    fs::write(repo.join("README.md"), "changed\n").unwrap();
    fs::write(repo.join("new.txt"), "new\n").unwrap();
    fs::remove_file(repo.join("deleted.txt")).unwrap();
    fs::write(repo.join("binary.bin"), [0u8, 1, 2, 255, 10]).unwrap();
    fs::write(repo.join("ignored.txt"), "ignored\n").unwrap();
    fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
    fs::write(repo.join("node_modules/pkg/index.js"), "x").unwrap();
    fs::write(repo.join(".env"), "SECRET=1\n").unwrap();
    fs::write(repo.join(".pi-desktopignore"), "workspace-ignored.txt\n").unwrap();
    fs::write(repo.join("workspace-ignored.txt"), "hidden\n").unwrap();
    fs::write(
        repo.join("large.bin"),
        "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n",
    )
    .unwrap();
    let nested = crate::session_worktrees::test_support::init_repo(&repo.join("sub"));
    fs::write(nested.join("nested.txt"), "nested\n").unwrap();
    let symlinked = crate::session_worktrees::test_support::try_link_file(
        &repo.join("README.md"),
        &repo.join("link.txt"),
    );

    let before_head = git_cmd(&repo, &["rev-parse", "HEAD"]);
    let before_branch = git_cmd(&repo, &["symbolic-ref", "--quiet", "HEAD"]);
    let before_status = git_cmd(&repo, &["status", "--porcelain=v1"]);
    let before_index = git_cmd(&repo, &["diff", "--cached", "--name-status"]);
    let before_refs = git_cmd(
        &repo,
        &["for-each-ref", "--format=%(refname) %(objectname)"],
    );

    let git = GitRunner::default();
    let snap = directory::snapshot_directory(
        &git,
        &data_dir,
        "session-1",
        &repo,
        SnapshotBudget::default(),
    )
    .await
    .unwrap();

    assert_eq!(snap.tree_hash.len(), 40);
    assert!(
        git.run_git_dir(&repo_dir_for_assert(&data_dir), &["show-ref"])
            .await
            .unwrap()
            .contains("refs/pi-desktop/snapshots/"),
        "host snapshot commits are anchored against git gc"
    );
    assert!(snap.unmanaged.git_metadata);
    assert!(snap.unmanaged.submodules.contains(&"sub".to_string()));
    assert!(snap
        .unmanaged
        .lfs_pointers
        .contains(&"large.bin".to_string()));
    assert!(snap
        .unmanaged
        .ignored
        .iter()
        .any(|path| path == "ignored.txt" || path == "node_modules/"));
    assert!(snap.unmanaged.ignored.contains(&".env".to_string()));
    assert!(snap
        .unmanaged
        .ignored
        .contains(&"workspace-ignored.txt".to_string()));

    let repo_dir = directory::snapshot_repo_dir(&data_dir, "session-1").unwrap();
    let listed = git
        .run_git_dir(
            &repo_dir,
            &["ls-tree", "-r", "--name-only", "-z", &snap.commit_hash],
        )
        .await
        .unwrap();
    let names: Vec<&str> = listed.split('\0').filter(|name| !name.is_empty()).collect();
    assert!(names.contains(&"README.md"));
    assert!(names.contains(&"new.txt"));
    assert!(names.contains(&"binary.bin"));
    assert!(!names.contains(&"deleted.txt"));
    assert!(!names.contains(&"ignored.txt"));
    assert!(!names.contains(&"node_modules/pkg/index.js"));
    assert!(!names.contains(&".env"));
    assert!(!names.contains(&"workspace-ignored.txt"));
    assert!(!names.contains(&"large.bin"));
    assert!(!names.contains(&"sub"));
    assert!(!names.contains(&".git"));
    if symlinked {
        assert!(names.contains(&"link.txt"));
    }

    let after_head = git_cmd(&repo, &["rev-parse", "HEAD"]);
    let after_branch = git_cmd(&repo, &["symbolic-ref", "--quiet", "HEAD"]);
    let after_status = git_cmd(&repo, &["status", "--porcelain=v1"]);
    let after_index = git_cmd(&repo, &["diff", "--cached", "--name-status"]);
    let after_refs = git_cmd(
        &repo,
        &["for-each-ref", "--format=%(refname) %(objectname)"],
    );
    assert_eq!(before_head, after_head);
    assert_eq!(before_branch, after_branch);
    assert_eq!(before_status, after_status);
    assert_eq!(before_index, after_index);
    assert_eq!(before_refs, after_refs);

    let again = directory::snapshot_directory(
        &git,
        &data_dir,
        "session-1",
        &repo,
        SnapshotBudget::default(),
    )
    .await
    .unwrap();
    assert_eq!(snap.tree_hash, again.tree_hash);
}

#[tokio::test]
async fn durable_boundaries_classify_context_and_resource_edges() {
    let (_dir, state, session_id, project) = setup_local().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "question", Some("complete")),
        "user",
    )
    .await;
    let first = list(&state, &session_id).await;
    assert_eq!(first.states.len(), 2, "root plus user message");
    assert_eq!(first.states[0].edge_kind, "root");
    assert_eq!(first.states[0].summary.context.message_count, 0);
    assert_eq!(
        first.states[1].edge_kind, "context",
        "{:#?}",
        first.states[1]
    );
    assert_eq!(first.states[1].resource_depth, 0);
    assert_eq!(first.states[1].summary.context.message_count, 1);
    assert_eq!(
        first.current_state_id.as_deref(),
        Some(first.states[1].id.as_str())
    );

    // Write/Edit/Bash/unknown tools all commit through session.appendMessage;
    // the directory diff after each boundary classifies any of their changes.
    fs::write(project.join("README.md"), "edited by tool\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("t1", "tool", "Write result", Some("complete")),
        "tool",
    )
    .await;
    let second = list(&state, &session_id).await;
    let tool_state = second.states.last().unwrap();
    assert_eq!(tool_state.edge_kind, "resources");
    assert_eq!(tool_state.resource_depth, 1);
    assert!(tool_state.summary.resource.changed);
    assert_eq!(
        tool_state.summary.resource.delta.modified,
        vec!["README.md"]
    );
    assert_eq!(tool_state.summary.transition_kind, "tool");

    fs::write(project.join("added.txt"), "from bash\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("t2", "tool", "Bash result", Some("complete")),
        "tool",
    )
    .await;
    let third = list(&state, &session_id).await;
    let bash_state = third.states.last().unwrap();
    assert_eq!(bash_state.edge_kind, "resources");
    assert_eq!(bash_state.resource_depth, 2);
    assert_eq!(bash_state.summary.resource.delta.added, vec!["added.txt"]);

    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let fourth = list(&state, &session_id).await;
    let assistant_state = fourth.states.last().unwrap();
    assert_eq!(assistant_state.edge_kind, "context");
    assert_eq!(assistant_state.resource_depth, 2);
    assert!(!assistant_state.summary.resource.changed);
    assert!(assistant_state.summary.resource.delta.added.is_empty());

    fs::remove_file(project.join("added.txt")).unwrap();
    append_message(
        &state,
        &session_id,
        message("t3", "tool", "delete result", Some("complete")),
        "tool",
    )
    .await;
    let fifth = list(&state, &session_id).await;
    let delete_state = fifth.states.last().unwrap();
    assert_eq!(delete_state.edge_kind, "resources");
    assert_eq!(delete_state.resource_depth, 3);
    assert_eq!(
        delete_state.summary.resource.delta.deleted,
        vec!["added.txt"]
    );

    append_compaction(&state, &session_id).await;
    let sixth = list(&state, &session_id).await;
    let compaction_state = sixth.states.last().unwrap();
    assert_eq!(compaction_state.edge_kind, "context");
    assert_eq!(compaction_state.resource_depth, 3);
    assert_eq!(compaction_state.summary.context.compaction_count, 1);
    assert_eq!(compaction_state.summary.context.compaction_delta, 1);

    // Replaying the same message id is not a new durable transition.
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let after_replay = list(&state, &session_id).await;
    assert_eq!(after_replay.states.len(), sixth.states.len());

    // Preview carries the stored context/resource summary and rejects unknown ids.
    let st = state.lock().await;
    let preview = preview_state(&st.db, &session_id, &compaction_state.id)
        .unwrap()
        .unwrap();
    assert_eq!(preview.transition_kind, "compaction");
    assert_eq!(preview.capture_status, "complete");
    assert!(preview.capture_error.is_none());
    assert!(preview_state(&st.db, &session_id, "missing")
        .unwrap()
        .is_none());
    assert!(list_states(&st.db, "missing-session").unwrap().is_none());
    let resource_rows: i64 = st
        .db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_state_resources WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        resource_rows, 4,
        "root + edited + added + deleted snapshots share every unchanged state"
    );
}

#[tokio::test]
async fn missing_git_returns_a_capture_error_instead_of_silently_skipping() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let project = dir.path().join("project");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("README.md"), "hello\n").unwrap();
    let git = GitRunner::with_program(dir.path().join("missing-git"));
    let error = directory::snapshot_directory(
        &git,
        &data_dir,
        "session-missing-git",
        &project,
        SnapshotBudget::default(),
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().contains("git executable was not found"),
        "{error}"
    );
}

#[tokio::test]
async fn oversized_directory_and_remote_session_are_incomplete() {
    let (_dir, state, session_id, project) = setup_local().await;
    fs::write(project.join("second.txt"), "two\n").unwrap();
    let budget = SnapshotBudget {
        max_files: 1,
        max_bytes: u64::MAX,
    };
    {
        let (_guard, root_result) = begin_transition_with_budget(&state, &session_id, budget).await;
        root_result.unwrap();
        let st = state.lock().await;
        sessions::append_message(
            &st.db,
            &session_id,
            &message("u1", "user", "q", Some("complete")),
            None,
        )
        .unwrap();
        drop(st);
        finish_transition_with_budget(&state, &session_id, "user", budget)
            .await
            .unwrap();
    }
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 2);
    for state_node in &listed.states {
        assert_eq!(state_node.capture_status, "incomplete");
        let error = state_node.summary.capture_error.as_deref().unwrap_or("");
        assert!(error.contains("exceeds budget"), "{error}");
    }
    let remote_dir = tempfile::tempdir().unwrap();
    let remote_data = remote_dir.path().join("data");
    fs::create_dir_all(&remote_data).unwrap();
    let mut app = AppState::open(&remote_data).unwrap();
    app.handshook = true;
    let remote_state = Arc::new(Mutex::new(app));
    let remote_path = format!("{}test", crate::db::REMOTE_PROJECT_PREFIX);
    let remote_session_id = {
        let st = remote_state.lock().await;
        st.db
            .conn()
            .execute(
                "INSERT INTO projects (path, name, created_at, last_opened_at)
                 VALUES (?1, 'Remote', 0, 0)",
                params![remote_path],
            )
            .unwrap();
        let created = sessions::create_session_with_options(
            &st.db,
            SessionCreateOptions {
                title: Some("Remote state".into()),
                ..Default::default()
            },
        )
        .unwrap();
        st.db
            .conn()
            .execute(
                "UPDATE sessions SET project_id = (SELECT id FROM projects WHERE path = ?1)
                 WHERE id = ?2",
                params![remote_path, created.id],
            )
            .unwrap();
        created.id
    };
    append_message(
        &remote_state,
        &remote_session_id,
        message("u1", "user", "remote", Some("complete")),
        "user",
    )
    .await;
    let remote_list = list(&remote_state, &remote_session_id).await;
    assert_eq!(remote_list.states.len(), 2);
    for node in &remote_list.states {
        assert_eq!(node.capture_status, "incomplete");
        assert!(node
            .summary
            .capture_error
            .as_deref()
            .unwrap_or("")
            .contains("remote session is read-only"));
        assert_eq!(
            node.edge_kind,
            if node.parent_id.is_none() {
                "root"
            } else {
                "context"
            }
        );
    }
    assert!(
        !directory::snapshot_repo_dir(&remote_data, &remote_session_id)
            .unwrap()
            .exists(),
        "remote sessions must not create local directory snapshots"
    );
}

#[tokio::test]
async fn startup_cleans_temp_only_and_session_delete_removes_its_files() {
    let (_dir, state, session_id, _project) = setup_local().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "hello", Some("complete")),
        "user",
    )
    .await;
    let data_dir = {
        let st = state.lock().await;
        st.data_dir.clone()
    };
    let repo_dir = directory::snapshot_repo_dir(&data_dir, &session_id).unwrap();
    assert!(repo_dir.exists());
    let listed = list(&state, &session_id).await;
    let context_id = {
        let st = state.lock().await;
        session_context_ids(&st.db, &session_id).unwrap().remove(0)
    };
    let manifest = context::contexts_dir(&data_dir).join(format!("{context_id}.json"));
    assert!(manifest.is_file());

    let tmp = context::tmp_dir(&data_dir);
    fs::create_dir_all(tmp.join("nested")).unwrap();
    fs::write(tmp.join("leftover"), "x").unwrap();
    fs::write(tmp.join("nested/leftover"), "y").unwrap();
    reconcile(&data_dir);
    assert!(!tmp.join("leftover").exists());
    assert!(!tmp.join("nested").exists());
    assert!(repo_dir.exists(), "published snapshot repo is retained");
    assert!(manifest.is_file(), "published context is retained");
    assert_eq!(
        list(&state, &session_id).await.states.len(),
        listed.states.len()
    );

    let deleted = {
        let st = state.lock().await;
        sessions::delete_session(&st.db, &session_id).unwrap()
    };
    assert!(deleted);
    assert!(!repo_dir.exists());
    assert!(!manifest.exists());
    let st = state.lock().await;
    let remaining: i64 = st
        .db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_states WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
}

fn preview_state(db: &Database, session_id: &str, state_id: &str) -> Result<Option<StatePreview>> {
    super::preview(db, session_id, state_id)
}

fn repo_dir_for_assert(data_dir: &std::path::Path) -> PathBuf {
    directory::snapshot_repo_dir(data_dir, "session-1").unwrap()
}

async fn setup_repo_session() -> (tempfile::TempDir, Arc<Mutex<AppState>>, String, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let project = crate::session_worktrees::test_support::init_repo(&dir.path().join("project"));
    let git_cmd = crate::session_worktrees::test_support::git_cmd;
    fs::write(project.join("README.md"), "base\n").unwrap();
    fs::write(project.join("keep.txt"), "keep\n").unwrap();
    fs::write(project.join("old.txt"), "old\n").unwrap();
    fs::create_dir_all(project.join("dir")).unwrap();
    fs::write(project.join("dir/nested.txt"), "nested\n").unwrap();
    fs::write(project.join(".gitignore"), "ignored.txt\nbuild/\n").unwrap();
    git_cmd(&project, &["add", "-A"]);
    git_cmd(&project, &["commit", "-q", "-m", "base files"]);
    let mut app = AppState::open(&data_dir).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let session_id = {
        let st = state.lock().await;
        sessions::create_session_with_options(
            &st.db,
            SessionCreateOptions {
                title: Some("State switch test".into()),
                project_path: Some(project.to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .unwrap()
        .id
    };
    (dir, state, session_id, project)
}

async fn current_messages(state: &Arc<Mutex<AppState>>, session_id: &str) -> Vec<UiMessage> {
    let st = state.lock().await;
    sessions::get_session(&st.db, session_id)
        .unwrap()
        .unwrap()
        .messages
}

async fn state_row(state: &Arc<Mutex<AppState>>, session_id: &str, state_id: &str) -> StateRow {
    let st = state.lock().await;
    super::state_by_id(&st.db, session_id, state_id)
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn switch_restores_files_renames_deletes_and_continues_from_target() {
    let (dir, state, session_id, project) = setup_repo_session().await;
    let git_cmd = crate::session_worktrees::test_support::git_cmd;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 2);
    let s1_id = listed.states[1].id.clone();
    let s1 = state_row(&state, &session_id, &s1_id).await;
    assert_eq!(listed.states[1].edge_kind, "context");
    assert_eq!(listed.states[1].resource_depth, 0);
    assert_eq!(listed.states[0].edge_kind, "root");

    // Uncommitted changes captured into state 2: modified, renamed, deleted,
    // added files and a nested directory change.
    fs::write(project.join("README.md"), "version two\n").unwrap();
    fs::rename(project.join("keep.txt"), project.join("renamed.txt")).unwrap();
    fs::remove_file(project.join("old.txt")).unwrap();
    fs::write(project.join("new.txt"), "new\n").unwrap();
    fs::write(project.join("dir/nested.txt"), "nested two\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 3);
    let s2_id = listed.states[2].id.clone();
    let s2 = listed.states[2].clone();
    assert_eq!(s2.parent_id.as_deref(), Some(s1_id.as_str()));
    assert_eq!(s2.edge_kind, "resources");
    assert_eq!(s2.resource_depth, 1);
    assert!(s2.summary.resource.changed);
    assert_eq!(
        s2.summary.resource.delta.modified,
        vec!["README.md", "dir/nested.txt"]
    );
    assert_eq!(
        s2.summary.resource.delta.added,
        vec!["new.txt", "renamed.txt"]
    );
    assert_eq!(
        s2.summary.resource.delta.deleted,
        vec!["keep.txt", "old.txt"]
    );

    // Ignored and out-of-scope files must survive every switch.
    fs::write(project.join("ignored.txt"), "ignored drift\n").unwrap();
    fs::create_dir_all(project.join("build")).unwrap();
    fs::write(project.join("build/out.txt"), "artifact\n").unwrap();
    let outside = dir.path().join("outside.txt");
    fs::write(&outside, "outside\n").unwrap();
    let before_head = git_cmd(&project, &["rev-parse", "HEAD"]);
    let before_branch = git_cmd(&project, &["symbolic-ref", "--quiet", "HEAD"]);
    let before_state = {
        let st = state.lock().await;
        st.db
            .conn()
            .query_row(
                "SELECT summary_json, context_snapshot_id, resource_tree_hash
                 FROM session_states WHERE id = ?1",
                params![s1_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap()
    };

    let result = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(result.previous_state_id.as_deref(), Some(s2_id.as_str()));
    assert_eq!(result.current_state_id, s1_id);
    assert_eq!(result.backup_state_id, None);
    assert_eq!(
        result.restored_paths.modified,
        vec!["README.md", "dir/nested.txt"]
    );
    assert_eq!(result.restored_paths.added, vec!["keep.txt", "old.txt"]);
    assert_eq!(
        result.restored_paths.deleted,
        vec!["new.txt", "renamed.txt"]
    );

    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("keep.txt")).unwrap(),
        "keep\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("old.txt")).unwrap(),
        "old\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("dir/nested.txt")).unwrap(),
        "nested\n"
    );
    assert!(!project.join("renamed.txt").exists());
    assert!(!project.join("new.txt").exists());
    assert_eq!(
        fs::read_to_string(project.join("ignored.txt")).unwrap(),
        "ignored drift\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("build/out.txt")).unwrap(),
        "artifact\n"
    );
    assert_eq!(fs::read_to_string(&outside).unwrap(), "outside\n");
    assert_eq!(git_cmd(&project, &["rev-parse", "HEAD"]), before_head);
    assert_eq!(
        git_cmd(&project, &["symbolic-ref", "--quiet", "HEAD"]),
        before_branch
    );

    let messages = current_messages(&state, &session_id).await;
    assert_eq!(
        messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1"]
    );
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.current_state_id.as_deref(), Some(s1_id.as_str()));
    let after_state = {
        let st = state.lock().await;
        st.db
            .conn()
            .query_row(
                "SELECT summary_json, context_snapshot_id, resource_tree_hash
                 FROM session_states WHERE id = ?1",
                params![s1_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap()
    };
    assert_eq!(before_state, after_state, "target state stays immutable");

    // Continuing from the restored node creates a context child on the same
    // layer, then a resource child one layer below.
    append_message(
        &state,
        &session_id,
        message("u2", "user", "after switch", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s3 = listed.states.last().unwrap().clone();
    assert_eq!(s3.parent_id.as_deref(), Some(s1_id.as_str()));
    assert_eq!(s3.edge_kind, "context");
    assert_eq!(s3.resource_depth, s1.resource_depth);
    assert_eq!(s3.summary.context.message_count, 2);

    fs::write(project.join("README.md"), "after switch edit\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a2", "assistant", "second answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s4 = listed.states.last().unwrap().clone();
    assert_eq!(s4.parent_id.as_deref(), Some(s3.id.as_str()));
    assert_eq!(s4.edge_kind, "resources");
    assert_eq!(s4.resource_depth, s1.resource_depth + 1);
    assert_eq!(s4.summary.resource.delta.modified, vec!["README.md"]);

    // Switching forward to the old state restores the captured uncommitted
    // changes exactly, including the renamed and deleted paths.
    let current_id = listed.current_state_id.clone().unwrap();
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s2_id.clone(),
            expected_current_state_id: current_id,
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "version two\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("renamed.txt")).unwrap(),
        "keep\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("new.txt")).unwrap(),
        "new\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("dir/nested.txt")).unwrap(),
        "nested two\n"
    );
    assert!(!project.join("keep.txt").exists());
    assert!(!project.join("old.txt").exists());
    assert_eq!(
        fs::read_to_string(project.join("ignored.txt")).unwrap(),
        "ignored drift\n"
    );
    assert_eq!(fs::read_to_string(&outside).unwrap(), "outside\n");
    let messages = current_messages(&state, &session_id).await;
    assert_eq!(
        messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
}

#[tokio::test]
async fn switch_reports_drift_conflict_and_backs_up_drift_on_confirm() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let root_id = listed.states[0].id.clone();
    let s1_id = listed.states[1].id.clone();
    let s1 = state_row(&state, &session_id, &s1_id).await;
    let root_before = state_row(&state, &session_id, &root_id).await;

    // User edits outside any captured state: states are stale.
    fs::write(project.join("README.md"), "user drifted\n").unwrap();
    fs::write(project.join("drift.txt"), "uncommitted drift\n").unwrap();
    fs::remove_file(project.join("old.txt")).unwrap();

    let mismatch = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: root_id.clone(),
            expected_current_state_id: "stale-cursor".into(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(
        mismatch,
        StateSwitchError::ExpectedMismatch { .. }
    ));

    let error = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: root_id.clone(),
            expected_current_state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    let StateSwitchError::ResourceConflict(conflict) = error else {
        panic!("expected resource conflict, got {error:?}");
    };
    assert_eq!(conflict.kind, "resource_drift");
    assert!(conflict.paths.contains(&"README.md".to_string()));
    assert!(conflict.paths.contains(&"drift.txt".to_string()));
    assert!(conflict.paths.contains(&"old.txt".to_string()));
    assert_eq!(conflict.changed_paths.modified, vec!["README.md"]);
    assert_eq!(conflict.changed_paths.added, vec!["drift.txt"]);
    assert_eq!(conflict.changed_paths.deleted, vec!["old.txt"]);
    assert_ne!(conflict.tree_hash, conflict.expected_tree_hash);

    // Conflict wrote nothing: workspace, head, transcript and journal intact.
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "user drifted\n"
    );
    assert!(project.join("drift.txt").exists());
    assert!(!project.join("old.txt").exists());
    assert_eq!(
        list(&state, &session_id).await.current_state_id.as_deref(),
        Some(s1_id.as_str())
    );
    assert_eq!(current_messages(&state, &session_id).await.len(), 1);
    assert!(
        !super::restore::journal_file_path(&state.lock().await.data_dir, &session_id)
            .unwrap()
            .exists()
    );

    // Explicit confirmation saves the drift as a backup state, then restores.
    let result = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: root_id.clone(),
            expected_current_state_id: s1_id.clone(),
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap();
    let backup_id = result.backup_state_id.clone().expect("drift backup state");
    assert_eq!(result.current_state_id, root_id);
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    assert!(!project.join("drift.txt").exists());
    assert_eq!(
        fs::read_to_string(project.join("old.txt")).unwrap(),
        "old\n"
    );
    assert!(current_messages(&state, &session_id).await.is_empty());

    let listed = list(&state, &session_id).await;
    assert_eq!(listed.current_state_id.as_deref(), Some(root_id.as_str()));
    let backup = listed
        .states
        .iter()
        .find(|node| node.id == backup_id)
        .expect("backup node listed");
    assert_eq!(backup.parent_id.as_deref(), Some(s1_id.as_str()));
    assert_eq!(backup.edge_kind, "resources");
    assert_eq!(backup.resource_depth, s1.resource_depth + 1);
    assert_eq!(backup.capture_status, "complete");
    assert_eq!(backup.summary.transition_kind, "switch-branch");
    let backup_row = state_row(&state, &session_id, &backup_id).await;
    assert_eq!(backup_row.resource_tree_hash, conflict.tree_hash);
    assert_eq!(backup.summary.resource.delta.modified, vec!["README.md"]);
    let root_after = state_row(&state, &session_id, &root_id).await;
    assert_eq!(
        root_before.resource_tree_hash,
        root_after.resource_tree_hash
    );
    assert_eq!(
        root_before.context_snapshot_id,
        root_after.context_snapshot_id
    );
    assert_eq!(s1.resource_tree_hash, conflict.expected_tree_hash);

    // The backup state restores the exact drift the user confirmed over.
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: backup_id.clone(),
            expected_current_state_id: root_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "user drifted\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("drift.txt")).unwrap(),
        "uncommitted drift\n"
    );
    assert!(!project.join("old.txt").exists());
    let messages = current_messages(&state, &session_id).await;
    assert_eq!(
        messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1"]
    );
}

#[tokio::test]
async fn running_and_remote_sessions_reject_switch_and_publish_guards() {
    let (_dir, state, session_id, _project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    assert!(listed.switch_guard.can_switch);
    assert!(!listed.switch_guard.running);
    assert!(!listed.switch_guard.remote);
    let root_id = listed.states[0].id.clone();
    let s1_id = listed.states[1].id.clone();

    let turn_id = {
        let st = state.lock().await;
        sessions::begin_turn(&st.db, &session_id, None, None).unwrap()
    };
    let running_list = list(&state, &session_id).await;
    assert!(running_list.switch_guard.running);
    assert!(!running_list.switch_guard.can_switch);
    assert_eq!(
        running_list.switch_guard.read_only_reason.as_deref(),
        Some("running")
    );
    let error = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: root_id.clone(),
            expected_current_state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::Busy(_)));
    {
        let st = state.lock().await;
        sessions::end_turn(&st.db, &turn_id, "aborted", None, None, false).unwrap();
    }

    let remote_path = format!("{}host:project", crate::db::REMOTE_PROJECT_PREFIX);
    let remote_session_id = {
        let st = state.lock().await;
        st.db
            .conn()
            .execute(
                "INSERT INTO projects (path, name, created_at, last_opened_at)
                 VALUES (?1, 'Remote', 0, 0)",
                params![remote_path],
            )
            .unwrap();
        let created = sessions::create_session_with_options(
            &st.db,
            SessionCreateOptions {
                title: Some("Remote state".into()),
                ..Default::default()
            },
        )
        .unwrap();
        st.db
            .conn()
            .execute(
                "UPDATE sessions SET project_id = (SELECT id FROM projects WHERE path = ?1)
                 WHERE id = ?2",
                params![remote_path, created.id],
            )
            .unwrap();
        created.id
    };
    append_message(
        &state,
        &remote_session_id,
        message("u1", "user", "remote", Some("complete")),
        "user",
    )
    .await;
    let remote_list = list(&state, &remote_session_id).await;
    assert!(remote_list.switch_guard.remote);
    assert!(!remote_list.switch_guard.can_switch);
    assert_eq!(
        remote_list.switch_guard.read_only_reason.as_deref(),
        Some("remote")
    );
    let remote_target = remote_list.states[0].id.clone();
    let remote_current = remote_list.current_state_id.clone().unwrap();
    let error = super::switch(
        &state,
        StateSwitchRequest {
            session_id: remote_session_id,
            state_id: remote_target,
            expected_current_state_id: remote_current,
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::PermissionDenied(_)));
}

#[tokio::test]
async fn git_ignore_sources_and_restore_consistency() {
    let (dir, state, session_id, project) = setup_repo_session().await;
    let git_cmd = crate::session_worktrees::test_support::git_cmd;
    fs::create_dir_all(project.join("sub")).unwrap();
    fs::write(project.join("sub/keep.txt"), "keep\n").unwrap();
    fs::write(project.join("sub/.gitignore"), "nested-ignored.txt\n").unwrap();
    fs::write(project.join("sub/nested-ignored.txt"), "nested\n").unwrap();
    fs::write(
        project.join(".gitignore"),
        "ignored.txt\nbuild/\nroot-ignored.txt\n",
    )
    .unwrap();
    fs::write(project.join("root-ignored.txt"), "root\n").unwrap();
    let info_exclude = project.join(".git/info/exclude");
    let mut info = fs::read_to_string(&info_exclude).unwrap_or_default();
    info.push_str("info-ignored.txt\n");
    fs::write(&info_exclude, info).unwrap();
    fs::write(project.join("info-ignored.txt"), "info\n").unwrap();
    let global_ignore = dir.path().join("global-ignore");
    fs::write(&global_ignore, "global-ignored.txt\n").unwrap();
    git_cmd(
        &project,
        &[
            "config",
            "core.excludesFile",
            &global_ignore.to_string_lossy(),
        ],
    );
    fs::write(project.join("global-ignored.txt"), "global\n").unwrap();
    fs::write(project.join(".pi-desktopignore"), "workspace-ignored.txt\n").unwrap();
    fs::write(project.join("workspace-ignored.txt"), "workspace\n").unwrap();
    let ignored_files = [
        "root-ignored.txt",
        "info-ignored.txt",
        "global-ignored.txt",
        "sub/nested-ignored.txt",
        "workspace-ignored.txt",
    ];

    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    let tree = state_row(&state, &session_id, &s1_id)
        .await
        .resource_tree_hash;
    let git = GitRunner::default();
    let repo_dir = directory::snapshot_repo_dir(&state.lock().await.data_dir, &session_id).unwrap();
    let names = git
        .run_git_dir(&repo_dir, &["ls-tree", "-r", "--name-only", "-z", &tree])
        .await
        .unwrap();
    for ignored in ignored_files {
        assert!(
            !names.split('\0').any(|name| name == ignored),
            "{ignored} leaked into snapshot tree: {names:?}"
        );
        assert!(
            listed.states[1]
                .summary
                .resource
                .unmanaged
                .ignored
                .iter()
                .any(|path| path == ignored),
            "{ignored} missing from unmanaged ignored report: {:?}",
            listed.states[1].summary.resource.unmanaged
        );
    }
    assert!(!listed.states[1]
        .summary
        .resource
        .unmanaged
        .ignored
        .contains(&"sub/keep.txt".to_string()));

    fs::write(project.join("README.md"), "state2\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    for ignored in ignored_files {
        fs::write(project.join(ignored), format!("drift-{ignored}\n")).unwrap();
    }
    let result = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(result.current_state_id, s1_id);
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    for ignored in ignored_files {
        assert_eq!(
            fs::read_to_string(project.join(ignored)).unwrap(),
            format!("drift-{ignored}\n"),
            "restore touched ignored file {ignored}"
        );
    }
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s2_id.clone(),
            expected_current_state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "state2\n"
    );
    for ignored in ignored_files {
        assert_eq!(
            fs::read_to_string(project.join(ignored)).unwrap(),
            format!("drift-{ignored}\n"),
            "forward restore touched ignored file {ignored}"
        );
    }
}

#[tokio::test]
async fn symlinks_are_snapshotted_and_restored_as_links_not_followed() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    let file_link = crate::session_worktrees::test_support::try_link_file(
        std::path::Path::new("README.md"),
        &project.join("link.txt"),
    );
    let dir_link = try_link_dir(std::path::Path::new("dir"), &project.join("linkdir"));
    if !file_link && !dir_link {
        eprintln!("symlink creation is not permitted on this host; skipping symlink assertions");
        return;
    }
    fs::write(project.join("other.txt"), "other\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    assert_eq!(listed.states[1].capture_status, "complete");
    let s1_tree = state_row(&state, &session_id, &s1_id)
        .await
        .resource_tree_hash;
    let git = GitRunner::default();
    let repo_dir = directory::snapshot_repo_dir(&state.lock().await.data_dir, &session_id).unwrap();
    let tree_entries = git
        .run_git_dir(&repo_dir, &["ls-tree", "-r", "-z", &s1_tree])
        .await
        .unwrap();
    assert!(
        !tree_entries.contains("linkdir/nested.txt"),
        "symlinked directory was followed: {tree_entries:?}"
    );
    if file_link {
        assert!(
            tree_entries
                .split('\0')
                .any(|entry| entry.starts_with("120000 blob ") && entry.ends_with("\tlink.txt")),
            "file symlink not stored as mode 120000: {tree_entries:?}"
        );
    }
    if dir_link {
        assert!(
            tree_entries
                .split('\0')
                .any(|entry| entry.starts_with("120000 blob ") && entry.ends_with("\tlinkdir")),
            "directory symlink not stored as mode 120000: {tree_entries:?}"
        );
    }

    fs::write(project.join("README.md"), "state2\n").unwrap();
    if file_link {
        fs::remove_file(project.join("link.txt")).unwrap();
        crate::session_worktrees::test_support::try_link_file(
            std::path::Path::new("other.txt"),
            &project.join("link.txt"),
        );
    }
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    if file_link {
        let meta = fs::symlink_metadata(project.join("link.txt")).unwrap();
        assert!(meta.file_type().is_symlink());
        let target = fs::read_link(project.join("link.txt")).unwrap();
        assert_eq!(target.to_string_lossy().replace('\\', "/"), "README.md");
    }
    if dir_link {
        let meta = fs::symlink_metadata(project.join("linkdir")).unwrap();
        assert!(meta.file_type().is_symlink());
        let target = fs::read_link(project.join("linkdir")).unwrap();
        assert_eq!(target.to_string_lossy().replace('\\', "/"), "dir");
        assert_eq!(
            fs::read_to_string(project.join("dir/nested.txt")).unwrap(),
            "nested\n"
        );
    }
}

#[cfg(unix)]
fn try_link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
fn try_link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    const ERROR_PRIVILEGE_NOT_HELD: i32 = 1314;
    match std::os::windows::fs::symlink_dir(target, link) {
        Ok(()) => true,
        Err(error) if error.raw_os_error() == Some(ERROR_PRIVILEGE_NOT_HELD) => false,
        Err(error) => panic!("directory symlink failed: {error}"),
    }
}

#[tokio::test]
async fn submodule_and_lfs_pointer_stay_unmanaged_and_untouched_by_restore() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    let git_cmd = crate::session_worktrees::test_support::git_cmd;
    let nested = crate::session_worktrees::test_support::init_repo(&project.join("sub"));
    fs::write(nested.join("inside.txt"), "sub one\n").unwrap();
    git_cmd(&nested, &["add", "inside.txt"]);
    git_cmd(&nested, &["commit", "-q", "-m", "sub one"]);
    let lfs_pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n";
    fs::write(project.join("asset.bin"), lfs_pointer).unwrap();
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    let unmanaged = &listed.states[1].summary.resource.unmanaged;
    assert!(unmanaged.submodules.iter().any(|path| path == "sub"));
    assert!(unmanaged
        .lfs_pointers
        .iter()
        .any(|path| path == "asset.bin"));
    let tree = state_row(&state, &session_id, &s1_id)
        .await
        .resource_tree_hash;
    let git = GitRunner::default();
    let repo_dir = directory::snapshot_repo_dir(&state.lock().await.data_dir, &session_id).unwrap();
    let names = git
        .run_git_dir(&repo_dir, &["ls-tree", "-r", "--name-only", "-z", &tree])
        .await
        .unwrap();
    assert!(!names.split('\0').any(|name| name == "sub"));
    assert!(!names.split('\0').any(|name| name == "asset.bin"));

    fs::write(project.join("README.md"), "state2\n").unwrap();
    fs::write(project.join("asset.bin"), lfs_pointer.replace("abc", "def")).unwrap();
    fs::write(nested.join("inside.txt"), "sub two\n").unwrap();
    git_cmd(&nested, &["add", "inside.txt"]);
    git_cmd(&nested, &["commit", "-q", "-m", "sub two"]);
    let sub_head = git_cmd(&nested, &["rev-parse", "HEAD"]);
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    assert_eq!(git_cmd(&nested, &["rev-parse", "HEAD"]), sub_head);
    assert_eq!(
        fs::read_to_string(nested.join("inside.txt")).unwrap(),
        "sub two\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("asset.bin")).unwrap(),
        lfs_pointer.replace("abc", "def")
    );
}

#[tokio::test]
async fn over_ten_thousand_files_marks_the_root_incomplete_without_corrupting_the_session() {
    let (_dir, state, session_id, project) = setup_local().await;
    assert_eq!(directory::MAX_SNAPSHOT_FILES, 10_000);
    for index in 0..10_000usize {
        fs::write(project.join(format!("f{index:05}.txt")), b"x").unwrap();
    }
    let (guard, result) =
        begin_transition_with_budget(&state, &session_id, SnapshotBudget::default()).await;
    result.unwrap();
    drop(guard);
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 1);
    assert_eq!(listed.states[0].capture_status, "incomplete");
    let error = listed.states[0]
        .summary
        .capture_error
        .as_deref()
        .unwrap_or("");
    assert!(error.contains("exceeds budget"), "{error}");
    assert!(error.contains("10000"), "{error}");
    assert!(
        listed.states[0]
            .summary
            .resource
            .unmanaged
            .note
            .as_deref()
            .is_some_and(|note| note.contains("exceeds budget")),
        "incomplete resource should carry the unmanaged note"
    );
    let st = state.lock().await;
    assert!(
        sessions::get_session(&st.db, &session_id)
            .unwrap()
            .is_some(),
        "failed snapshot must not corrupt the legacy session"
    );
}

#[tokio::test]
async fn missing_old_or_unavailable_git_reports_codes_without_panicking() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let project = dir.path().join("project");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("README.md"), "hello\n").unwrap();
    let missing = GitRunner::with_program(dir.path().join("missing-git"));
    let error = directory::snapshot_directory(
        &missing,
        &data_dir,
        "session-missing-git",
        &project,
        SnapshotBudget::default(),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().starts_with("GIT_UNAVAILABLE:"), "{error}");
    assert!(error.to_string().contains("git executable was not found"));

    let old = GitRunner::with_reported_version("git", "git version 1.9.0\n");
    let error = directory::snapshot_directory(
        &old,
        &data_dir,
        "session-old-git",
        &project,
        SnapshotBudget::default(),
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().starts_with("GIT_VERSION_UNSUPPORTED:"),
        "{error}"
    );
    assert!(error.to_string().contains("older than required"));
    let error = directory::restore_tree(&old, &data_dir, "session-old-git", &project, "a", "b")
        .await
        .unwrap_err();
    assert!(
        error.to_string().starts_with("GIT_VERSION_UNSUPPORTED:"),
        "{error}"
    );
}

#[tokio::test]
async fn root_key_normalizes_windows_prefixes_and_long_paths_are_restorable() {
    assert_eq!(
        directory::root_key_for_path(std::path::Path::new(r"\\?\C:\work\app")),
        "C:/work/app"
    );
    assert_eq!(
        directory::root_key_for_path(std::path::Path::new(r"\\?\UNC\server\share\proj")),
        "//server/share/proj"
    );

    let (_dir, state, session_id, project) = setup_repo_session().await;
    let mut deep = project.clone();
    for _ in 0..10 {
        deep.push("long-segment-abcdefghijklmnopqrstuv");
    }
    fs::create_dir_all(&deep).unwrap();
    let deep_file = deep.join("deep.txt");
    assert!(deep_file.to_string_lossy().len() > 260);
    fs::write(&deep_file, "long one\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    assert_eq!(
        listed.states[1].capture_status, "complete",
        "{:?}",
        listed.states[1].summary.capture_error
    );
    fs::write(&deep_file, "long two\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(fs::read_to_string(&deep_file).unwrap(), "long one\n");
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s2_id.clone(),
            expected_current_state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(fs::read_to_string(&deep_file).unwrap(), "long two\n");
}

#[tokio::test]
async fn legacy_session_gets_root_and_revision_variants_lazily_and_idempotently() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    {
        let st = state.lock().await;
        sessions::append_message(
            &st.db,
            &session_id,
            &message("u1", "user", "old question", Some("complete")),
            None,
        )
        .unwrap();
        sessions::append_message(
            &st.db,
            &session_id,
            &message("a1", "assistant", "live answer", Some("complete")),
            None,
        )
        .unwrap();
        sessions::save_message_revision(
            &st.db,
            &session_id,
            "u1",
            &[
                message("u1", "user", "old question", Some("complete")),
                message("a2", "assistant", "archived answer", Some("complete")),
            ],
            false,
        )
        .unwrap();
        let count: i64 = st
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM session_states WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0, "legacy session starts with no state rows");
        assert!(sessions::get_session(&st.db, &session_id)
            .unwrap()
            .is_some());
        let after_read: i64 = st
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM session_states WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after_read, 0, "normal session read must stay lazy");
    }

    assert!(super::ensure_initial_state(&state, &session_id)
        .await
        .unwrap());
    assert!(!super::ensure_initial_state(&state, &session_id)
        .await
        .unwrap());
    let listed = list(&state, &session_id).await;
    assert_eq!(
        listed.states.len(),
        2,
        "root plus archived regenerate variant"
    );
    let root = &listed.states[0];
    assert_eq!(root.edge_kind, "root");
    assert_eq!(root.parent_id, None);
    assert_eq!(root.resource_depth, 0);
    assert_eq!(root.capture_status, "complete");
    assert_eq!(root.summary.context.message_count, 2);
    assert_eq!(listed.current_state_id.as_deref(), Some(root.id.as_str()));
    let variant = &listed.states[1];
    assert_eq!(variant.parent_id.as_deref(), Some(root.id.as_str()));
    assert_eq!(variant.edge_kind, "context");
    assert_eq!(variant.resource_depth, 0);
    assert_eq!(variant.summary.transition_kind, "switch-branch");
    assert_eq!(variant.summary.context.message_count, 2);
    assert_eq!(
        variant.summary.context.last_assistant_preview.as_deref(),
        Some("archived answer")
    );

    // The mapped legacy variant is switchable and restores its transcript.
    let switched = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: variant.id.clone(),
            expected_current_state_id: root.id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(switched.current_state_id, variant.id);
    let messages = current_messages(&state, &session_id).await;
    assert_eq!(
        messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "a2"]
    );
    assert_eq!(messages[1].content, "archived answer");
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: root.id.clone(),
            expected_current_state_id: variant.id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    let messages = current_messages(&state, &session_id).await;
    assert_eq!(
        messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
}

#[tokio::test]
async fn legacy_import_failure_marks_incomplete_without_blocking_the_session() {
    let (dir, state, session_id, project) = setup_repo_session().await;
    {
        let st = state.lock().await;
        sessions::append_message(
            &st.db,
            &session_id,
            &message("u1", "user", "still readable", Some("complete")),
            None,
        )
        .unwrap();
    }
    fs::remove_dir_all(&project).unwrap();
    assert!(super::ensure_initial_state(&state, &session_id)
        .await
        .unwrap());
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 1);
    assert_eq!(listed.states[0].edge_kind, "root");
    assert_eq!(listed.states[0].capture_status, "incomplete");
    let error = listed.states[0]
        .summary
        .capture_error
        .as_deref()
        .unwrap_or("");
    assert!(error.contains("managed directory unavailable"), "{error}");
    assert_eq!(
        listed.states[0]
            .summary
            .resource
            .unmanaged
            .note
            .as_deref()
            .unwrap_or(""),
        error
    );
    let st = state.lock().await;
    let detail = sessions::get_session(&st.db, &session_id)
        .unwrap()
        .expect("legacy session remains readable after failed import");
    assert_eq!(detail.messages.len(), 1);
    assert_eq!(detail.messages[0].content, "still readable");
    let _ = dir;
}

#[tokio::test]
async fn startup_recovery_rolls_an_interrupted_switch_forward() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();

    fs::write(project.join("README.md"), "state2\n").unwrap();
    fs::write(project.join("extra.txt"), "only two\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.states[2].id.clone();
    let s1 = state_row(&state, &session_id, &s1_id).await;
    let s2 = state_row(&state, &session_id, &s2_id).await;
    let data_dir = {
        let st = state.lock().await;
        st.data_dir.clone()
    };

    // Interrupted mid-restore: directory partially rewritten toward s1, the
    // extra file still present, transcript/index and head still at s2, and the
    // restore journal left on disk.
    fs::write(project.join("README.md"), "base\n").unwrap();
    super::restore::write_journal_for_test(
        &data_dir,
        &session_id,
        &s1_id,
        &s1.resource_tree_hash,
        &s1.context_snapshot_id,
        Some(&s2_id),
        &s2.resource_tree_hash,
        "directory-restored",
    )
    .unwrap();
    let journal = super::restore::journal_file_path(&data_dir, &session_id).unwrap();
    assert!(journal.is_file());
    drop(state);

    let fresh = Arc::new(Mutex::new(AppState::open(&data_dir).unwrap()));
    super::recover(&fresh).await;
    assert!(!journal.exists(), "recovered journal is cleaned up");

    let listed = list(&fresh, &session_id).await;
    assert_eq!(listed.current_state_id.as_deref(), Some(s1_id.as_str()));
    let messages = current_messages(&fresh, &session_id).await;
    assert_eq!(
        messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1"]
    );
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    assert!(!project.join("extra.txt").exists());
    let git = GitRunner::default();
    let tree = directory::current_tree_hash(
        &git,
        &data_dir,
        &session_id,
        &project,
        SnapshotBudget::default(),
    )
    .await
    .unwrap();
    assert_eq!(tree, s1.resource_tree_hash);

    // Continuing after recovery creates a proper context child of s1.
    append_message(
        &fresh,
        &session_id,
        message("u2", "user", "resumed", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&fresh, &session_id).await;
    let next = listed.states.last().unwrap();
    assert_eq!(next.parent_id.as_deref(), Some(s1_id.as_str()));
    assert_eq!(next.edge_kind, "context");
    assert_eq!(next.resource_depth, listed.states[1].resource_depth);
}

#[tokio::test]
async fn list_retention_window_caps_rows_but_keeps_head_and_preview() {
    let (_dir, state, session_id, _project) = setup_local().await;
    let summary = StateSummary {
        transition_kind: "context".into(),
        context: super::context::ContextSummary {
            message_count: 1,
            compaction_count: 0,
            message_delta: 0,
            compaction_delta: 0,
            ..Default::default()
        },
        resource: ResourceSummary::default(),
        capture_error: None,
        origin: None,
    };
    let summary_json = serde_json::to_string(&summary).unwrap();
    {
        let st = state.lock().await;
        let tx = st.db.conn().unchecked_transaction().unwrap();
        for index in 0..1005usize {
            let id = format!("state-{index:04}");
            let parent = (index > 0).then(|| format!("state-{:04}", index - 1));
            tx.execute(
                "INSERT INTO session_states
                    (id, session_id, parent_state_id, edge_kind, resource_depth,
                     context_snapshot_id, resource_snapshot_id, resource_tree_hash,
                     capture_status, transition_kind, summary_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, 0, '', '', '', 'complete', 'context', ?5, ?6)",
                params![
                    id,
                    session_id,
                    parent,
                    if index == 0 { "root" } else { "context" },
                    &summary_json,
                    1000 + index as i64
                ],
            )
            .unwrap();
        }
        tx.execute(
            "INSERT INTO session_state_heads (session_id, current_state_id, updated_at)
             VALUES (?1, 'state-1004', 9999)",
            params![session_id],
        )
        .unwrap();
        tx.commit().unwrap();
    }
    let listed = list(&state, &session_id).await;
    assert_eq!(MAX_LIST_STATES, 1000);
    assert!(listed.truncated);
    assert_eq!(listed.states.len(), 1000);
    assert_eq!(listed.current_state_id.as_deref(), Some("state-1004"));
    assert_eq!(listed.states.first().unwrap().id, "state-0005");
    assert_eq!(listed.states.last().unwrap().id, "state-1004");
    let st = state.lock().await;
    let older = super::preview(&st.db, &session_id, "state-0000")
        .unwrap()
        .expect("older state preview still exists outside the list window");
    assert_eq!(older.state_id, "state-0000");
}

#[tokio::test]
async fn startup_gc_removes_orphans_and_preserves_reachable_snapshots() {
    let (_dir2, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    fs::write(project.join("README.md"), "state2\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    let s2_id = listed.current_state_id.clone().unwrap();
    let data_dir = state.lock().await.data_dir.clone();

    let reachable_contexts = {
        let st = state.lock().await;
        session_context_ids(&st.db, &session_id).unwrap()
    };
    let mut reachable_objects = Vec::new();
    for context_id in &reachable_contexts {
        let manifest_path = context::contexts_dir(&data_dir).join(format!("{context_id}.json"));
        assert!(manifest_path.is_file());
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        for entry in manifest["entries"].as_array().unwrap() {
            reachable_objects.push(entry["hash"].as_str().unwrap().to_string());
        }
    }
    let reachable_commits: Vec<(String, String)> = {
        let st = state.lock().await;
        let mut stmt = st
            .db
            .conn()
            .prepare(
                "SELECT DISTINCT commit_hash, tree_hash FROM session_state_resources
                 WHERE session_id = ?1",
            )
            .unwrap();
        stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
    };
    assert!(!reachable_commits.is_empty());

    // Orphan context manifest + object.
    let orphan_hash = "a".repeat(64);
    let orphan_object = context::objects_dir(&data_dir).join(&orphan_hash);
    fs::write(&orphan_object, b"orphan object").unwrap();
    let orphan_manifest = context::contexts_dir(&data_dir).join("orphan-context.json");
    fs::write(
        &orphan_manifest,
        serde_json::to_vec(&json!({
            "schema": 1,
            "sessionId": "orphan",
            "entries": [{ "kind": "message", "hash": orphan_hash }],
            "config": {}
        }))
        .unwrap(),
    )
    .unwrap();

    // Orphan snapshot repository for a session that no longer exists.
    let orphan_repo = directory::snapshots_root(&data_dir)
        .join("git")
        .join("orphan-session.git");
    fs::create_dir_all(&orphan_repo).unwrap();
    fs::write(orphan_repo.join("stale"), b"x").unwrap();

    // Unreferenced snapshot commit anchored in the live session repo, plus an
    // orphan resource row that points at it.
    fs::write(project.join("README.md"), "orphan snapshot\n").unwrap();
    let git = GitRunner::default();
    let orphan_snapshot = directory::snapshot_directory(
        &git,
        &data_dir,
        &session_id,
        &project,
        SnapshotBudget::default(),
    )
    .await
    .unwrap();
    let orphan_commit = orphan_snapshot.commit_hash.clone();
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute(
                "INSERT INTO session_state_resources
                    (id, session_id, provider, root_key, commit_hash, tree_hash, created_at)
                 VALUES ('orphan-resource', ?1, 'directory-git', ?2, ?3, ?4, 1)",
                params![
                    session_id,
                    orphan_snapshot.root_key,
                    orphan_commit,
                    orphan_snapshot.tree_hash
                ],
            )
            .unwrap();
    }
    fs::write(project.join("README.md"), "state2\n").unwrap();
    let repo_dir = directory::snapshot_repo_dir(&data_dir, &session_id).unwrap();
    assert!(git
        .run_git_dir(&repo_dir, &["cat-file", "-t", &orphan_commit])
        .await
        .is_ok());

    super::gc::gc_for_test(&state).await;

    assert!(!orphan_manifest.exists());
    assert!(!orphan_object.exists());
    assert!(!orphan_repo.exists());
    {
        let st = state.lock().await;
        let orphan_rows: i64 = st
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM session_state_resources WHERE id = 'orphan-resource'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(orphan_rows, 0);
    }
    assert!(
        git.run_git_dir(&repo_dir, &["cat-file", "-t", &orphan_commit])
            .await
            .is_err(),
        "unreferenced commit should be pruned by snapshot GC"
    );
    let refs = git
        .run_git_dir(&repo_dir, &["for-each-ref", "--format=%(objectname)"])
        .await
        .unwrap();
    assert!(!refs.lines().any(|line| line == orphan_commit));
    for context_id in &reachable_contexts {
        assert!(context::contexts_dir(&data_dir)
            .join(format!("{context_id}.json"))
            .is_file());
    }
    for hash in &reachable_objects {
        assert!(
            context::objects_dir(&data_dir).join(hash).is_file(),
            "reachable context object {hash} was deleted"
        );
    }
    for (commit, tree) in &reachable_commits {
        assert_eq!(
            git.run_git_dir(&repo_dir, &["cat-file", "-t", commit])
                .await
                .unwrap()
                .trim(),
            "commit"
        );
        assert_eq!(
            git.run_git_dir(&repo_dir, &["cat-file", "-t", tree])
                .await
                .unwrap()
                .trim(),
            "tree"
        );
    }

    // Reachable snapshots remain restorable after GC.
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
}

#[tokio::test]
async fn large_session_list_preview_and_switch_performance() {
    const STATES: usize = 250;
    const MESSAGES: usize = 120;
    let (_dir, state, session_id, project) = setup_repo_session().await;
    {
        let st = state.lock().await;
        for index in 0..MESSAGES {
            let role = if index % 2 == 0 { "user" } else { "assistant" };
            sessions::append_message(
                &st.db,
                &session_id,
                &message(
                    &format!("m{index:03}"),
                    role,
                    &format!("message {index}"),
                    Some("complete"),
                ),
                None,
            )
            .unwrap();
        }
    }
    let data_dir = state.lock().await.data_dir.clone();
    let transcript =
        crate::transcripts::read_transcript_with_compactions(&data_dir, &session_id).unwrap();
    assert_eq!(transcript.messages.len(), MESSAGES);
    let config = ContextConfig {
        provider_id: Some("provider".into()),
        model_id: Some("model".into()),
        thinking_level: Some("off".into()),
        mode: Some("agent".into()),
    };
    let capture = context::capture_context(
        &data_dir,
        &session_id,
        &transcript.messages,
        &transcript.compactions,
        &config,
        None,
    )
    .unwrap();
    let git = GitRunner::default();
    let snapshot = directory::snapshot_directory(
        &git,
        &data_dir,
        &session_id,
        &project,
        SnapshotBudget::default(),
    )
    .await
    .unwrap();
    let canonical = crate::workspace::simple_canonicalize(&project).unwrap();
    let root_key = directory::root_key_for_path(&canonical);
    let summary = StateSummary {
        transition_kind: "user".into(),
        context: capture.summary.clone(),
        resource: ResourceSummary::default(),
        capture_error: None,
        origin: None,
    };
    let summary_json = serde_json::to_string(&summary).unwrap();
    {
        let st = state.lock().await;
        let tx = st.db.conn().unchecked_transaction().unwrap();
        tx.execute(
            "INSERT INTO session_state_resources
                (id, session_id, provider, root_key, commit_hash, tree_hash, created_at)
             VALUES ('bench-resource', ?1, 'directory-git', ?2, ?3, ?4, 1)",
            params![
                session_id,
                root_key,
                snapshot.commit_hash,
                snapshot.tree_hash
            ],
        )
        .unwrap();
        for index in 0..STATES {
            let id = format!("bench-state-{index:04}");
            let parent = (index > 0).then(|| format!("bench-state-{:04}", index - 1));
            tx.execute(
                "INSERT INTO session_states
                    (id, session_id, parent_state_id, edge_kind, resource_depth,
                     context_snapshot_id, resource_snapshot_id, resource_tree_hash,
                     capture_status, transition_kind, summary_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, 0, ?5, 'bench-resource', ?6, 'complete', ?7, ?8, ?9)",
                params![
                    id,
                    session_id,
                    parent,
                    if index == 0 { "root" } else { "context" },
                    capture.snapshot_id,
                    snapshot.tree_hash,
                    if index == 0 { "root" } else { "user" },
                    &summary_json,
                    1_000 + index as i64
                ],
            )
            .unwrap();
        }
        tx.execute(
            "INSERT INTO session_state_heads (session_id, current_state_id, updated_at)
             VALUES (?1, 'bench-state-0249', 9999)",
            params![session_id],
        )
        .unwrap();
        tx.commit().unwrap();
    }

    let (list_avg, preview_avg) = {
        let st = state.lock().await;
        // Warm once, then average measured calls.
        let warm = super::list(&st.db, &session_id).unwrap().unwrap();
        assert_eq!(warm.states.len(), STATES);
        let listed = super::list(&st.db, &session_id).unwrap().unwrap();
        assert_eq!(listed.states.len(), STATES);
        assert!(!listed.truncated);
        let mut list_total = Duration::ZERO;
        for _ in 0..10 {
            let started = Instant::now();
            let listed = super::list(&st.db, &session_id).unwrap().unwrap();
            assert_eq!(listed.states.len(), STATES);
            list_total += started.elapsed();
        }
        let preview = super::preview(&st.db, &session_id, "bench-state-0120")
            .unwrap()
            .expect("preview");
        assert_eq!(preview.context.message_count, MESSAGES);
        let mut preview_total = Duration::ZERO;
        for _ in 0..20 {
            let started = Instant::now();
            let preview = super::preview(&st.db, &session_id, "bench-state-0120")
                .unwrap()
                .expect("preview");
            assert_eq!(preview.state_id, "bench-state-0120");
            preview_total += started.elapsed();
        }
        (list_total / 10, preview_total / 20)
    };

    let started = Instant::now();
    let switched = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: "bench-state-0120".into(),
            expected_current_state_id: "bench-state-0249".into(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    let switch_elapsed = started.elapsed();
    assert_eq!(switched.current_state_id, "bench-state-0120");
    let detail = {
        let st = state.lock().await;
        sessions::get_session(&st.db, &session_id).unwrap().unwrap()
    };
    assert_eq!(detail.messages.len(), MESSAGES);

    let started = Instant::now();
    super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: "bench-state-0249".into(),
            expected_current_state_id: "bench-state-0120".into(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    let switch_back_elapsed = started.elapsed();

    let list_ms = list_avg.as_secs_f64() * 1000.0;
    let preview_ms = preview_avg.as_secs_f64() * 1000.0;
    let switch_ms = switch_elapsed.as_secs_f64() * 1000.0;
    let switch_back_ms = switch_back_elapsed.as_secs_f64() * 1000.0;
    eprintln!(
        "BENCH_STATE_TREE states={STATES} messages={MESSAGES} list_avg_ms={list_ms:.2} preview_avg_ms={preview_ms:.2} switch_ms={switch_ms:.2} switch_back_ms={switch_back_ms:.2}"
    );
    assert!(
        list_avg < Duration::from_millis(500),
        "list took {list_ms:.2}ms"
    );
    assert!(
        preview_avg < Duration::from_millis(500),
        "preview took {preview_ms:.2}ms"
    );
    assert!(
        switch_elapsed < Duration::from_secs(10),
        "switch took {switch_ms:.2}ms"
    );
}

fn session_count(db: &Database) -> i64 {
    db.conn()
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
        .unwrap()
}

fn state_count(db: &Database, session_id: &str) -> i64 {
    db.conn()
        .query_row(
            "SELECT COUNT(*) FROM session_states WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[tokio::test]
async fn fork_creates_independent_session_from_state_and_shares_snapshots() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE sessions
                 SET provider_id = 'target-provider', model_id = 'target-model',
                     mode = 'agent', thinking_level = 'high', permission_mode = 'ask'
                 WHERE id = ?1",
                params![session_id],
            )
            .unwrap();
    }
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    fs::write(project.join("README.md"), "two\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    // Change the source session's current model after the target context was
    // captured; the forked session must follow the captured context config.
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE sessions
                 SET provider_id = 'later-provider', model_id = 'later-model',
                     thinking_level = 'off'
                 WHERE id = ?1",
                params![session_id],
            )
            .unwrap();
    }
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 3);
    let root_id = listed.states[0].id.clone();
    let s1_id = listed.states[1].id.clone();
    let s2_id = listed.current_state_id.clone().unwrap();
    let s2 = state_row(&state, &session_id, &s2_id).await;
    let source_transcript = current_messages(&state, &session_id).await;
    let source_states_before = state_count(&state.lock().await.db, &session_id);

    let result = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_ne!(result.session_id, session_id);
    assert_eq!(result.backup_state_id, None);
    let new_session_id = result.session_id.clone();
    let new_root_id = result.state_id.clone();

    let source_now = list(&state, &session_id)
        .await
        .current_state_id
        .clone()
        .unwrap();
    let source_messages = current_messages(&state, &session_id).await;
    let source_count = state_count(&state.lock().await.db, &session_id);
    assert_eq!(source_now, s2_id, "source head must not move");
    assert_eq!(source_states_before, source_count);
    assert_eq!(
        source_messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        source_transcript
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "two\n"
    );

    let new_listed = list(&state, &new_session_id).await;
    assert_eq!(new_listed.states.len(), 1);
    assert_eq!(
        new_listed.current_state_id.as_deref(),
        Some(new_root_id.as_str())
    );
    let root_node = &new_listed.states[0];
    assert_eq!(root_node.id, new_root_id);
    assert_eq!(root_node.parent_id, None);
    assert_eq!(root_node.edge_kind, "root");
    assert_eq!(root_node.resource_depth, 0);
    assert_eq!(root_node.capture_status, "complete");
    assert_eq!(root_node.summary.transition_kind, "fork");
    assert!(!root_node.summary.resource.changed);
    let origin = root_node
        .summary
        .origin
        .as_ref()
        .expect("fork root records its origin");
    assert_eq!(origin.kind, "fork");
    assert_eq!(origin.session_id, session_id);
    assert_eq!(origin.state_id, s2_id);
    let new_root = state_row(&state, &new_session_id, &new_root_id).await;
    assert_eq!(new_root.context_snapshot_id, s2.context_snapshot_id);
    assert_eq!(new_root.resource_snapshot_id, s2.resource_snapshot_id);
    assert_eq!(new_root.resource_tree_hash, s2.resource_tree_hash);
    assert_eq!(
        new_root.summary.context.message_count,
        s2.summary.context.message_count
    );
    let new_messages = current_messages(&state, &new_session_id).await;
    assert_eq!(
        new_messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
    {
        let st = state.lock().await;
        let (project_path, provider, model, mode, thinking, permission): (
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            String,
            String,
        ) = st
            .db
            .conn()
            .query_row(
                "SELECT p.path, s.provider_id, s.model_id, s.mode, s.thinking_level, s.permission_mode
                 FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
                 WHERE s.id = ?1",
                params![new_session_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        let source_path = sessions::session_summary(&st.db, &session_id)
            .unwrap()
            .unwrap()
            .project_path;
        assert_eq!(project_path, source_path);
        assert_eq!(provider.as_deref(), Some("target-provider"));
        assert_eq!(model.as_deref(), Some("target-model"));
        assert_eq!(mode, "agent");
        assert_eq!(thinking, "high");
        assert_eq!(permission, "ask");
    }

    // Continuing in the forked session captures normal child states.
    append_message(
        &state,
        &new_session_id,
        message("u2", "user", "fork question", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &new_session_id).await;
    let context_child = listed.states.last().unwrap();
    assert_eq!(
        context_child.parent_id.as_deref(),
        Some(new_root_id.as_str())
    );
    assert_eq!(context_child.edge_kind, "context");
    assert_eq!(context_child.resource_depth, 0);
    fs::write(project.join("README.md"), "fork edit\n").unwrap();
    append_message(
        &state,
        &new_session_id,
        message("a2", "assistant", "fork answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &new_session_id).await;
    let resource_child = listed.states.last().unwrap();
    assert_eq!(
        resource_child.parent_id.as_deref(),
        Some(context_child.id.as_str())
    );
    assert_eq!(resource_child.edge_kind, "resources");
    assert_eq!(resource_child.resource_depth, 1);

    // Switching inside the forked session back to its inherited root works
    // through a shared-object alternate in the fork's own snapshot repo.
    let current_id = listed.current_state_id.clone().unwrap();
    let switched = super::switch(
        &state,
        StateSwitchRequest {
            session_id: new_session_id.clone(),
            state_id: new_root_id.clone(),
            expected_current_state_id: current_id,
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(switched.current_state_id, new_root_id);
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "two\n"
    );
    assert_eq!(
        current_messages(&state, &new_session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
    let _ = root_id;
    let _ = s1_id;
}

#[tokio::test]
async fn fork_rejects_incomplete_running_and_remote_sessions_atomically() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    let before_sessions = session_count(&state.lock().await.db);
    let before_states = state_count(&state.lock().await.db, &session_id);

    // Incomplete target state.
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE session_states SET capture_status = 'incomplete' WHERE id = ?1",
                params![s1_id],
            )
            .unwrap();
    }
    let error = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::Incomplete(_)));

    // Running turn guard.
    let turn = {
        let st = state.lock().await;
        st.db
            .conn()
            .execute(
                "UPDATE session_states SET capture_status = 'complete' WHERE id = ?1",
                params![s1_id],
            )
            .unwrap();
        sessions::begin_turn(&st.db, &session_id, None, None).unwrap()
    };
    let error = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::Busy(_)));
    {
        let st = state.lock().await;
        sessions::end_turn(&st.db, &turn, "aborted", None, None, false).unwrap();
    }

    // Remote session guard.
    let remote_data = tempfile::tempdir().unwrap();
    let remote_data_dir = remote_data.path().join("data");
    fs::create_dir_all(&remote_data_dir).unwrap();
    let remote_state = {
        let mut app = AppState::open(&remote_data_dir).unwrap();
        app.handshook = true;
        Arc::new(Mutex::new(app))
    };
    let remote_path = format!("{}host:project", crate::db::REMOTE_PROJECT_PREFIX);
    let remote_session_id = {
        let st = remote_state.lock().await;
        st.db
            .conn()
            .execute(
                "INSERT INTO projects (path, name, created_at, last_opened_at)
                 VALUES (?1, 'Remote', 0, 0)",
                params![remote_path],
            )
            .unwrap();
        let created = sessions::create_session_with_options(
            &st.db,
            SessionCreateOptions {
                title: Some("Remote fork".into()),
                ..Default::default()
            },
        )
        .unwrap();
        st.db
            .conn()
            .execute(
                "UPDATE sessions SET project_id = (SELECT id FROM projects WHERE path = ?1)
                 WHERE id = ?2",
                params![remote_path, created.id],
            )
            .unwrap();
        created.id
    };
    append_message(
        &remote_state,
        &remote_session_id,
        message("u1", "user", "remote", Some("complete")),
        "user",
    )
    .await;
    let remote_list = list(&remote_state, &remote_session_id).await;
    let remote_target = remote_list.states[0].id.clone();
    let error = super::fork(
        &remote_state,
        StateForkRequest {
            session_id: remote_session_id.clone(),
            state_id: remote_target,
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::PermissionDenied(_)));

    // No rejection left partial rows behind.
    let st = state.lock().await;
    assert_eq!(session_count(&st.db), before_sessions);
    assert_eq!(state_count(&st.db, &session_id), before_states);
    let _ = project;
}

#[tokio::test]
async fn fork_conflict_confirmation_backs_up_source_without_moving_its_head() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    fs::write(project.join("README.md"), "two\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    let source_transcript = current_messages(&state, &session_id).await;
    let before_sessions = session_count(&state.lock().await.db);

    // Target is the older base state while the workspace holds state2 files.
    let error = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    let StateSwitchError::ResourceConflict(conflict) = error else {
        panic!("expected conflict, got {error:?}");
    };
    assert_eq!(conflict.kind, "resource_drift");
    assert!(conflict.paths.contains(&"README.md".to_string()));
    assert_eq!(conflict.changed_paths.modified, vec!["README.md"]);
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "two\n"
    );
    assert_eq!(session_count(&state.lock().await.db), before_sessions);
    assert_eq!(state_count(&state.lock().await.db, &session_id), 3);
    assert_eq!(
        list(&state, &session_id).await.current_state_id.as_deref(),
        Some(s2_id.as_str())
    );

    let result = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap();
    let backup_id = result
        .backup_state_id
        .clone()
        .expect("confirmed drift saves a backup state");
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
    // Source transcript and head stay untouched; the backup is a child state.
    let source_messages = current_messages(&state, &session_id).await;
    assert_eq!(
        source_messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        source_transcript
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>()
    );
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.current_state_id.as_deref(), Some(s2_id.as_str()));
    let backup = listed
        .states
        .iter()
        .find(|node| node.id == backup_id)
        .expect("backup listed on source");
    assert_eq!(backup.parent_id.as_deref(), Some(s2_id.as_str()));
    assert_eq!(backup.edge_kind, "resources");
    assert_eq!(backup.resource_depth, 2);
    // The workspace already matches source head s2; the conflict is only
    // relative to the older target s1, so the backup delta against head is empty.
    assert!(backup.summary.resource.delta.modified.is_empty());
    let backup_row = state_row(&state, &session_id, &backup_id).await;
    assert_eq!(backup_row.resource_tree_hash, conflict.tree_hash);
    assert_eq!(listed.states.len(), 4);

    let new_listed = list(&state, &result.session_id).await;
    assert_eq!(new_listed.states.len(), 1);
    assert_eq!(new_listed.states[0].id, result.state_id);
    assert_eq!(new_listed.states[0].summary.transition_kind, "fork");
    assert_eq!(
        new_listed.states[0]
            .summary
            .origin
            .as_ref()
            .unwrap()
            .state_id,
        s1_id
    );
    assert_eq!(
        current_messages(&state, &result.session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1"]
    );
}

#[tokio::test]
async fn fork_database_failure_leaves_no_partial_session_or_transcript() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    let before_sessions = session_count(&state.lock().await.db);
    let data_dir = state.lock().await.data_dir.clone();
    let sessions_dir = data_dir.join("sessions");
    let files_before: Vec<String> = fs::read_dir(&sessions_dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute_batch(
                "CREATE TRIGGER fail_fork_root BEFORE INSERT ON session_states
                 BEGIN SELECT RAISE(ABORT, 'injected fork failure'); END;",
            )
            .unwrap();
    }
    let error = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id,
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::Internal(_)));
    {
        let st = state.lock().await;
        st.db
            .conn()
            .execute_batch("DROP TRIGGER fail_fork_root;")
            .unwrap();
        assert_eq!(session_count(&st.db), before_sessions);
        assert_eq!(state_count(&st.db, &session_id), 2);
    }
    assert!(
        !super::restore::journal_file_path(&data_dir, &session_id)
            .unwrap()
            .exists(),
        "ordinary fork failure must not leave a restart journal"
    );
    let files_after: Vec<String> = fs::read_dir(&sessions_dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(files_after, files_before, "partial fork transcript leaked");
    let _ = project;
}

#[tokio::test]
async fn fork_journal_is_rolled_forward_on_startup_recovery() {
    let (_dir, state, session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states[1].id.clone();
    let s1 = state_row(&state, &session_id, &s1_id).await;
    fs::write(project.join("README.md"), "two\n").unwrap();
    append_message(
        &state,
        &session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    let s2 = state_row(&state, &session_id, &s2_id).await;
    let data_dir = state.lock().await.data_dir.clone();
    let new_session_id = uuid::Uuid::new_v4().to_string();
    // Simulate a crash after the directory was restored toward the target and
    // after the journal was written, but before the new session row landed.
    fs::write(project.join("README.md"), "base\n").unwrap();
    super::fork::write_fork_journal_for_test(
        &data_dir,
        &session_id,
        &s1_id,
        &s1.resource_tree_hash,
        &s1.context_snapshot_id,
        Some(&s2_id),
        None,
        &s2.resource_tree_hash,
        &new_session_id,
        "Legacy State switch test (branch)",
        "directory-restored",
    )
    .unwrap();
    let journal = super::restore::journal_file_path(&data_dir, &session_id).unwrap();
    assert!(journal.is_file());
    drop(state);

    let fresh = Arc::new(Mutex::new(AppState::open(&data_dir).unwrap()));
    super::recover(&fresh).await;
    assert!(!journal.exists());
    let listed = list(&fresh, &session_id).await;
    assert_eq!(listed.current_state_id.as_deref(), Some(s2_id.as_str()));
    assert_eq!(listed.states.len(), 3, "source head/states untouched");
    assert_eq!(
        current_messages(&fresh, &session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
    let new_listed = list(&fresh, &new_session_id).await;
    assert_eq!(new_listed.states.len(), 1);
    let root = &new_listed.states[0];
    assert_eq!(root.edge_kind, "root");
    assert_eq!(root.summary.transition_kind, "fork");
    let origin = root.summary.origin.as_ref().expect("origin");
    assert_eq!(origin.session_id, session_id);
    assert_eq!(origin.state_id, s1_id);
    let root_row = state_row(&fresh, &new_session_id, &root.id).await;
    assert_eq!(root_row.context_snapshot_id, s1.context_snapshot_id);
    assert_eq!(root_row.resource_snapshot_id, s1.resource_snapshot_id);
    assert_eq!(root_row.resource_tree_hash, s1.resource_tree_hash);
    assert_eq!(
        current_messages(&fresh, &new_session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1"]
    );
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "base\n"
    );
}

#[tokio::test]
async fn fork_survives_source_session_deletion_and_startup_gc() {
    let (_dir, state, source_session_id, project) = setup_repo_session().await;
    append_message(
        &state,
        &source_session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    fs::write(project.join("README.md"), "two\n").unwrap();
    append_message(
        &state,
        &source_session_id,
        message("a1", "assistant", "answer", Some("complete")),
        "assistant",
    )
    .await;
    let listed = list(&state, &source_session_id).await;
    let target_id = listed.current_state_id.clone().unwrap();
    let target = state_row(&state, &source_session_id, &target_id).await;
    let data_dir = state.lock().await.data_dir.clone();

    let forked = super::fork(
        &state,
        StateForkRequest {
            session_id: source_session_id.clone(),
            state_id: target_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    let fork_session_id = forked.session_id;
    let fork_root_id = forked.state_id;

    // Deleting the source must retain the shared snapshot repository, context
    // manifest, and resource row that the forked session still references.
    assert!(sessions::delete_session(&state.lock().await.db, &source_session_id).unwrap());
    let source_repo = directory::snapshot_repo_dir(&data_dir, &source_session_id).unwrap();
    assert!(
        source_repo.join("HEAD").is_file(),
        "shared source snapshot repo was deleted"
    );
    let manifest =
        context::contexts_dir(&data_dir).join(format!("{}.json", target.context_snapshot_id));
    assert!(manifest.is_file(), "shared context manifest was deleted");
    {
        let st = state.lock().await;
        let resource_exists: bool = st
            .db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM session_state_resources WHERE id = ?1)",
                params![target.resource_snapshot_id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(resource_exists, "shared resource row was deleted");
    }

    // Startup GC must preserve the repository and rows reachable through the
    // fork's state instead of treating the deleted owner as an orphan.
    drop(state);
    let fresh = Arc::new(Mutex::new(AppState::open(&data_dir).unwrap()));
    super::recover(&fresh).await;
    assert!(source_repo.join("HEAD").is_file());
    assert!(manifest.is_file());
    let fork_list = list(&fresh, &fork_session_id).await;
    assert_eq!(fork_list.states.len(), 1);
    assert_eq!(
        fork_list.current_state_id.as_deref(),
        Some(fork_root_id.as_str())
    );

    // A fork may itself be forked again from an inherited root; its own
    // snapshot repo gains the source alternate before verifying objects.
    let nested = super::fork(
        &fresh,
        StateForkRequest {
            session_id: fork_session_id.clone(),
            state_id: fork_root_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_ne!(nested.session_id, fork_session_id);
    assert_eq!(
        current_messages(&fresh, &nested.session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );

    // Capture a new child state in the fork, then switch back to the inherited
    // root; the source objects are read through the fork repo's alternate.
    fs::write(project.join("README.md"), "fork edit\n").unwrap();
    append_message(
        &fresh,
        &fork_session_id,
        message("u2", "user", "follow up", Some("complete")),
        "user",
    )
    .await;
    let after_child = list(&fresh, &fork_session_id).await;
    let child_id = after_child.current_state_id.clone().unwrap();
    assert_ne!(child_id, fork_root_id);
    let switched = super::switch(
        &fresh,
        StateSwitchRequest {
            session_id: fork_session_id.clone(),
            state_id: fork_root_id.clone(),
            expected_current_state_id: child_id,
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(switched.current_state_id, fork_root_id);
    assert_eq!(
        fs::read_to_string(project.join("README.md")).unwrap(),
        "two\n"
    );
    assert_eq!(
        current_messages(&fresh, &fork_session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
}

#[derive(Clone)]
struct MockProviderState {
    live: String,
    snapshots: HashMap<String, String>,
    next_ref: u32,
    managed: bool,
    fail_capture: bool,
    fail_diff: bool,
    fail_restore: bool,
    timeout_capture: bool,
    calls: Vec<String>,
    environments: Vec<(String, serde_json::Value)>,
    restore_environment: Option<serde_json::Value>,
}

impl MockProviderState {
    fn new(live: &str) -> Self {
        Self {
            live: live.to_string(),
            snapshots: HashMap::new(),
            next_ref: 0,
            managed: true,
            fail_capture: false,
            fail_diff: false,
            fail_restore: false,
            timeout_capture: false,
            calls: Vec::new(),
            environments: Vec::new(),
            restore_environment: None,
        }
    }
}

async fn mock_provider_response(
    mock: Arc<StdMutex<MockProviderState>>,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let operation = params
        .get("operation")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    let timeout_capture = {
        let mock = mock.lock().unwrap();
        operation == "capture" && mock.timeout_capture
    };
    if timeout_capture {
        tokio::time::sleep(Duration::from_millis(300)).await;
        return Err("late capture".to_string());
    }
    let mut mock = mock.lock().unwrap();
    let target = params
        .get("targetSnapshotRef")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    mock.calls.push(format!("{operation}:{target}"));
    mock.environments.push((
        operation.clone(),
        params
            .get("environment")
            .cloned()
            .unwrap_or(serde_json::Value::Null),
    ));
    match operation.as_str() {
        "capture" if mock.fail_capture => return Err("mock capture failed".to_string()),
        "diff" if mock.fail_diff => return Err("mock diff failed".to_string()),
        "restore" if mock.fail_restore => return Err("mock restore failed".to_string()),
        _ => {}
    }
    if !mock.managed {
        return Ok(json!({
            "managed": false,
            "changed": false,
            "unmanaged": { "entries": ["notes.log"], "note": "not managed" }
        }));
    }
    match operation.as_str() {
        "capture" => {
            let parent = params
                .get("parentSnapshotRef")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string);
            let changed = parent
                .as_ref()
                .and_then(|reference| mock.snapshots.get(reference))
                .is_none_or(|value| value != &mock.live);
            mock.next_ref += 1;
            let snapshot_ref = format!("notes-ref-{}", mock.next_ref);
            let live = mock.live.clone();
            mock.snapshots.insert(snapshot_ref.clone(), live);
            Ok(json!({
                "managed": true,
                "changed": changed,
                "snapshotRef": snapshot_ref,
                "delta": if changed { json!({ "modified": ["notes:key"] }) } else { json!({}) },
                "unmanaged": { "entries": ["notes.log"], "truncated": false }
            }))
        }
        "diff" => {
            let value = mock
                .snapshots
                .get(&target)
                .cloned()
                .ok_or_else(|| "missing target snapshot".to_string())?;
            let changed = mock.live != value;
            Ok(json!({
                "managed": true,
                "changed": changed,
                "snapshotRef": target,
                "delta": if changed { json!({ "modified": ["notes:key"] }) } else { json!({}) }
            }))
        }
        "restore" => {
            let value = mock
                .snapshots
                .get(&target)
                .cloned()
                .ok_or_else(|| "missing target snapshot".to_string())?;
            mock.live = value;
            let mut result = json!({
                "managed": true,
                "changed": false,
                "snapshotRef": target
            });
            if let Some(environment) = &mock.restore_environment {
                result["environment"] = environment.clone();
            }
            Ok(result)
        }
        "classify" => Ok(json!({
            "managed": true,
            "changed": false,
            "snapshotRef": target
        })),
        _ => Err(format!("unsupported mock operation {operation}")),
    }
}

fn write_state_provider_manifest(root: &Path, plugin_id: &str, provider_id: &str) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("main.js"), "module.exports = {};\n").unwrap();
    fs::write(
        root.join("manifest.json"),
        json!({
            "schemaVersion": 1,
            "id": plugin_id,
            "name": "Notes Provider",
            "version": "0.1.0",
            "main": "main.js",
            "permissions": ["state.resourceProvider"],
            "contributes": {
                "stateResourceProviders": [{
                    "id": provider_id,
                    "title": "Notes store",
                    "capabilities": ["capture", "diff", "restore", "classify"]
                }]
            }
        })
        .to_string(),
    )
    .unwrap();
}

async fn load_mock_provider_plugin(state: &Arc<Mutex<AppState>>, root: &Path) -> String {
    write_state_provider_manifest(root, "demo.notes", "notes");
    let mut st = state.lock().await;
    st.plugins.load_dev(root.to_str().unwrap()).unwrap();
    let declared = st.plugins.declared_state_resource_providers();
    assert_eq!(declared.len(), 1);
    let key = declared[0].key.clone();
    assert_eq!(key, "plugin:demo.notes:notes");
    key
}

async fn install_mock_provider_bridge(
    state: &Arc<Mutex<AppState>>,
    root: &Path,
    mock: Arc<StdMutex<MockProviderState>>,
    timeout_ms: u64,
) -> String {
    write_state_provider_manifest(root, "demo.notes", "notes");
    let mut st = state.lock().await;
    st.plugins.load_dev(root.to_str().unwrap()).unwrap();
    let declared = st.plugins.declared_state_resource_providers();
    assert_eq!(declared.len(), 1);
    let key = declared[0].key.clone();
    let accepted = st.state_resources.install_test_bridge(
        &declared,
        move |params: serde_json::Value| -> Pin<
            Box<dyn Future<Output = Result<serde_json::Value, String>> + Send>,
        > {
            let mock = mock.clone();
            Box::pin(async move { mock_provider_response(mock, params).await })
        },
        timeout_ms,
    );
    assert_eq!(accepted, vec![key.clone()]);
    key
}

#[tokio::test]
async fn state_resource_provider_capture_records_summary_rows_and_classifies_changes() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let mock = Arc::new(StdMutex::new(MockProviderState::new("v1")));
    let provider_key = install_mock_provider_bridge(
        &state,
        &dir.path().join("provider-plugin"),
        mock.clone(),
        1_000,
    )
    .await;

    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    assert_eq!(listed.states.len(), 2);
    let context = listed.states.last().unwrap();
    assert_eq!(context.edge_kind, "context");
    assert_eq!(context.summary.resource.providers.len(), 1);
    let provider = &context.summary.resource.providers[0];
    assert_eq!(provider.provider, provider_key);
    assert_eq!(provider.status, "complete");
    assert!(provider.managed);
    assert!(!provider.changed);
    assert!(provider.snapshot_ref.is_some());
    assert_eq!(provider.unmanaged.entries, vec!["notes.log"]);
    {
        let st = state.lock().await;
        let (provider_name, status, snapshot_ref, summary_json): (String, String, String, String) =
            st.db
                .conn()
                .query_row(
                    "SELECT r.provider, r.status, r.snapshot_ref, r.summary_json
                 FROM session_state_provider_resources l
                 JOIN session_state_resources r ON r.id = l.resource_snapshot_id
                 WHERE l.state_id = ?1",
                    params![context.id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .unwrap();
        assert_eq!(provider_name, provider_key);
        assert_eq!(status, "complete");
        assert_eq!(snapshot_ref, provider.snapshot_ref.clone().unwrap());
        let parsed: serde_json::Value = serde_json::from_str(&summary_json).unwrap();
        assert_eq!(parsed["provider"], json!(provider_key));
    }

    // Context changes without directory changes; the provider reports change,
    // so the state becomes a lower resources layer.
    mock.lock().unwrap().live = "v2".to_string();
    append_message(
        &state,
        &session_id,
        message("u2", "user", "second", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let changed = listed.states.last().unwrap();
    assert_eq!(changed.edge_kind, "resources");
    assert_eq!(changed.resource_depth, context.resource_depth + 1);
    assert!(changed.summary.resource.changed);
    assert!(changed.summary.resource.delta.modified.is_empty());
    let provider = &changed.summary.resource.providers[0];
    assert!(provider.managed && provider.changed);
    assert_eq!(provider.delta.modified, vec!["notes:key"]);
    assert_eq!(provider.delta.modified_count, 1);

    // Context-only transition again; the provider matches its parent snapshot.
    append_message(
        &state,
        &session_id,
        message("u3", "user", "third", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let context_only = listed.states.last().unwrap();
    assert_eq!(context_only.edge_kind, "context");
    assert_eq!(context_only.resource_depth, changed.resource_depth);
    let provider = &context_only.summary.resource.providers[0];
    assert!(provider.managed && !provider.changed);
}

#[tokio::test]
async fn state_resource_provider_without_runtime_is_unmanaged_and_state_stays_complete() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let provider_key = load_mock_provider_plugin(&state, &dir.path().join("provider-plugin")).await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let latest = listed.states.last().unwrap();
    assert_eq!(latest.capture_status, "complete");
    assert_eq!(latest.edge_kind, "context");
    assert_eq!(latest.summary.resource.providers.len(), 1);
    let provider = &latest.summary.resource.providers[0];
    assert_eq!(provider.provider, provider_key);
    assert_eq!(provider.status, "unmanaged");
    assert!(!provider.managed && !provider.changed);
    assert_eq!(provider.snapshot_ref, None);
    assert!(provider
        .unmanaged
        .note
        .as_deref()
        .unwrap_or("")
        .contains("unavailable"));
    let st = state.lock().await;
    let (status, snapshot_ref): (String, String) = st
        .db
        .conn()
        .query_row(
            "SELECT r.status, r.snapshot_ref
             FROM session_state_provider_resources l
             JOIN session_state_resources r ON r.id = l.resource_snapshot_id
             WHERE l.state_id = ?1 AND l.provider = ?2",
            params![latest.id, provider_key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(status, "unmanaged");
    assert_eq!(snapshot_ref, "");
}

#[tokio::test]
async fn state_resource_provider_failure_and_timeout_mark_provider_incomplete() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let mock = Arc::new(StdMutex::new(MockProviderState::new("v1")));
    let provider_key = install_mock_provider_bridge(
        &state,
        &dir.path().join("provider-plugin"),
        mock.clone(),
        80,
    )
    .await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    assert_eq!(
        list(&state, &session_id)
            .await
            .states
            .last()
            .unwrap()
            .capture_status,
        "complete"
    );

    mock.lock().unwrap().fail_capture = true;
    append_message(
        &state,
        &session_id,
        message("u2", "user", "second", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let failed = listed.states.last().unwrap();
    assert_eq!(failed.capture_status, "incomplete");
    let provider = &failed.summary.resource.providers[0];
    assert_eq!(provider.status, "incomplete");
    assert!(provider
        .error
        .as_deref()
        .unwrap_or("")
        .contains("mock capture failed"));
    assert!(failed
        .summary
        .capture_error
        .as_deref()
        .unwrap_or("")
        .contains(&provider_key));

    mock.lock().unwrap().fail_capture = false;
    mock.lock().unwrap().timeout_capture = true;
    let started = Instant::now();
    append_message(
        &state,
        &session_id,
        message("u3", "user", "third", Some("complete")),
        "user",
    )
    .await;
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(60));
    // Generous upper bound: the 80 ms provider timeout is what this asserts,
    // but the parallel test run can starve the runtime well past one second.
    assert!(elapsed < Duration::from_secs(5));
    let listed = list(&state, &session_id).await;
    let timed_out = listed.states.last().unwrap();
    assert_eq!(timed_out.capture_status, "incomplete");
    assert!(timed_out.summary.resource.providers[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("timed out"));

    mock.lock().unwrap().timeout_capture = false;
    append_message(
        &state,
        &session_id,
        message("u4", "user", "fourth", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let recovered = listed.states.last().unwrap();
    assert_eq!(recovered.capture_status, "complete");
    assert_eq!(recovered.summary.resource.providers[0].status, "complete");
}

#[tokio::test]
async fn state_resource_provider_switch_conflicts_restores_and_handles_failures() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let mock = Arc::new(StdMutex::new(MockProviderState::new("v1")));
    let provider_key = install_mock_provider_bridge(
        &state,
        &dir.path().join("provider-plugin"),
        mock.clone(),
        1_000,
    )
    .await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states.last().unwrap().id.clone();
    let s1_ref = listed.states.last().unwrap().summary.resource.providers[0]
        .snapshot_ref
        .clone()
        .unwrap();

    mock.lock().unwrap().live = "v2".to_string();
    append_message(
        &state,
        &session_id,
        message("u2", "user", "second", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    assert_ne!(s1_id, s2_id);

    let conflict = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    match conflict {
        StateSwitchError::ResourceConflict(conflict) => {
            assert!(conflict.paths.iter().any(|path| path == &provider_key));
            assert!(conflict
                .changed_paths
                .modified
                .iter()
                .any(|path| path == "notes:key"));
        }
        other => panic!("expected provider resource conflict, got {other:?}"),
    }
    assert_eq!(mock.lock().unwrap().live, "v2");
    assert_eq!(
        list(&state, &session_id).await.current_state_id.as_deref(),
        Some(s2_id.as_str())
    );

    // A provider restore failure must fail the switch and never publish target.
    mock.lock().unwrap().fail_restore = true;
    let error = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id.clone(),
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::Incomplete(_)));
    assert_eq!(mock.lock().unwrap().live, "v2");
    let after_failure = list(&state, &session_id).await;
    let current_after_failure = after_failure.current_state_id.clone().unwrap();
    assert_ne!(current_after_failure, s1_id);
    assert!(after_failure
        .states
        .iter()
        .any(|state| state.id == current_after_failure));

    // Confirming retry restores the provider snapshot and transcript.
    mock.lock().unwrap().fail_restore = false;
    let switched = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: current_after_failure,
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(switched.current_state_id, s1_id);
    assert!(switched.backup_state_id.is_some());
    assert_eq!(mock.lock().unwrap().live, "v1");
    assert_eq!(
        current_messages(&state, &session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1"]
    );
    let s1_row = state_row(&state, &session_id, &s1_id).await;
    assert_eq!(
        s1_row.summary.resource.providers[0].snapshot_ref.as_deref(),
        Some(s1_ref.as_str())
    );

    // Disabling the provider makes a state with its snapshot unrestorable.
    state
        .lock()
        .await
        .plugins
        .set_enabled("demo.notes", false)
        .unwrap();
    let error = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s2_id.clone(),
            expected_current_state_id: s1_id.clone(),
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(error, StateSwitchError::Incomplete(_)));
    assert_eq!(mock.lock().unwrap().live, "v1");
}

#[tokio::test]
async fn state_resource_provider_fork_conflicts_restores_and_shares_target_resources() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let mock = Arc::new(StdMutex::new(MockProviderState::new("v1")));
    let provider_key = install_mock_provider_bridge(
        &state,
        &dir.path().join("provider-plugin"),
        mock.clone(),
        1_000,
    )
    .await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states.last().unwrap().id.clone();
    let s1_snapshot = listed.states.last().unwrap().summary.resource.providers[0]
        .snapshot_ref
        .clone()
        .unwrap();

    mock.lock().unwrap().live = "v2".to_string();
    append_message(
        &state,
        &session_id,
        message("u2", "user", "second", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    let sessions_before = session_count(&state.lock().await.db);

    let conflict = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: false,
        },
    )
    .await
    .unwrap_err();
    match conflict {
        StateSwitchError::ResourceConflict(conflict) => {
            assert!(conflict.paths.iter().any(|path| path == &provider_key));
        }
        other => panic!("expected provider fork conflict, got {other:?}"),
    }
    assert_eq!(session_count(&state.lock().await.db), sessions_before);
    assert_eq!(mock.lock().unwrap().live, "v2");

    // A provider restore failure during a confirmed fork leaves no new session.
    mock.lock().unwrap().fail_restore = true;
    let failed = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(failed, StateSwitchError::Incomplete(_)));
    assert_eq!(session_count(&state.lock().await.db), sessions_before);
    assert_eq!(mock.lock().unwrap().live, "v2");
    assert_eq!(
        list(&state, &session_id).await.current_state_id.as_deref(),
        Some(s2_id.as_str())
    );

    mock.lock().unwrap().fail_restore = false;
    let forked = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap();
    assert!(forked.backup_state_id.is_some());
    assert_eq!(mock.lock().unwrap().live, "v1");
    assert_eq!(
        list(&state, &session_id).await.current_state_id.as_deref(),
        Some(s2_id.as_str())
    );
    let new_listed = list(&state, &forked.session_id).await;
    assert_eq!(new_listed.states.len(), 1);
    let root = &new_listed.states[0];
    assert_eq!(
        root.summary.resource.providers[0].snapshot_ref.as_deref(),
        Some(s1_snapshot.as_str())
    );
    assert_eq!(
        current_messages(&state, &forked.session_id)
            .await
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1"]
    );
    let st = state.lock().await;
    let source_resource_id: String = st
        .db
        .conn()
        .query_row(
            "SELECT resource_snapshot_id FROM session_state_provider_resources
             WHERE state_id = ?1 AND provider = ?2",
            params![s1_id, provider_key],
            |row| row.get(0),
        )
        .unwrap();
    let fork_resource_id: String = st
        .db
        .conn()
        .query_row(
            "SELECT resource_snapshot_id FROM session_state_provider_resources
             WHERE state_id = ?1 AND provider = ?2",
            params![root.id, provider_key],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(source_resource_id, fork_resource_id);
    drop(st);

    // Shared provider resource rows survive source deletion and GC while the
    // fork references them, then become collectable with the last state.
    assert!(sessions::delete_session(&state.lock().await.db, &session_id).unwrap());
    super::gc::gc_for_test(&state).await;
    {
        let st = state.lock().await;
        let still_exists: bool = st
            .db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM session_state_resources WHERE id = ?1)",
                params![fork_resource_id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(still_exists);
    }
    assert!(sessions::delete_session(&state.lock().await.db, &forked.session_id).unwrap());
    super::gc::gc_for_test(&state).await;
    let st = state.lock().await;
    let still_exists: bool = st
        .db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM session_state_resources WHERE id = ?1)",
            params![fork_resource_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!still_exists);
}

#[tokio::test]
async fn state_resource_provider_carries_environment_and_restores_overlay() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let mock = Arc::new(StdMutex::new(MockProviderState::new("v1")));
    let provider_key = install_mock_provider_bridge(
        &state,
        &dir.path().join("provider-plugin"),
        mock.clone(),
        1_000,
    )
    .await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states.last().unwrap().id.clone();
    {
        let mock = mock.lock().unwrap();
        let captures: Vec<&serde_json::Value> = mock
            .environments
            .iter()
            .filter(|(operation, _)| operation == "capture")
            .map(|(_, environment)| environment)
            .collect();
        assert!(!captures.is_empty());
        assert!(captures
            .iter()
            .all(|environment| *environment == &json!([])));
    }

    let initial_overlay = vec![
        super::env_overlay::EnvOverlayEntry {
            name: "APP_MODE".into(),
            value: Some("dev".into()),
        },
        super::env_overlay::EnvOverlayEntry {
            name: "REMOVE_ME".into(),
            value: None,
        },
    ];
    {
        let st = state.lock().await;
        super::env_overlay::replace_provider_env_overlay(
            st.db.conn(),
            &session_id,
            &provider_key,
            &initial_overlay,
        )
        .unwrap();
    }
    append_message(
        &state,
        &session_id,
        message("u2", "user", "second", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s2_id = listed.current_state_id.clone().unwrap();
    {
        let mock = mock.lock().unwrap();
        let (_, environment) = mock
            .environments
            .iter()
            .rev()
            .find(|(operation, _)| operation == "capture")
            .unwrap();
        assert_eq!(
            environment,
            &json!([
                { "name": "APP_MODE", "value": "dev" },
                { "name": "REMOVE_ME", "value": null }
            ])
        );
    }

    {
        let mut mock = mock.lock().unwrap();
        mock.live = "v2".to_string();
        mock.restore_environment = Some(json!([
            { "name": "APP_MODE", "value": null },
            { "name": "TARGET_ONLY", "value": "restored" }
        ]));
    }
    let switched = super::switch(
        &state,
        StateSwitchRequest {
            session_id: session_id.clone(),
            state_id: s1_id.clone(),
            expected_current_state_id: s2_id,
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(switched.current_state_id, s1_id);
    {
        let mock = mock.lock().unwrap();
        let (_, environment) = mock
            .environments
            .iter()
            .rev()
            .find(|(operation, _)| operation == "diff")
            .unwrap();
        assert_eq!(
            environment,
            &json!([
                { "name": "APP_MODE", "value": "dev" },
                { "name": "REMOVE_ME", "value": null }
            ])
        );
    }
    let st = state.lock().await;
    let rows =
        super::env_overlay::provider_env_overlay(st.db.conn(), &session_id, &provider_key).unwrap();
    assert_eq!(
        rows,
        vec![
            super::env_overlay::EnvOverlayEntry {
                name: "APP_MODE".into(),
                value: None,
            },
            super::env_overlay::EnvOverlayEntry {
                name: "TARGET_ONLY".into(),
                value: Some("restored".into()),
            }
        ]
    );
    drop(st);

    let invalid = super::providers::parse_provider_result(
        &json!({
            "managed": true,
            "changed": false,
            "snapshotRef": "notes-ref-1",
            "environment": [{ "name": "PATH", "value": "evil" }]
        }),
        "plugin:demo.notes:notes",
    );
    assert!(invalid.unwrap_err().contains("forbidden"));
}

#[tokio::test]
async fn state_resource_provider_fork_restores_and_copies_environment_overlay() {
    let (dir, state, session_id, _project) = setup_repo_session().await;
    let mock = Arc::new(StdMutex::new(MockProviderState::new("v1")));
    let provider_key = install_mock_provider_bridge(
        &state,
        &dir.path().join("provider-plugin"),
        mock.clone(),
        1_000,
    )
    .await;
    append_message(
        &state,
        &session_id,
        message("u1", "user", "first", Some("complete")),
        "user",
    )
    .await;
    let listed = list(&state, &session_id).await;
    let s1_id = listed.states.last().unwrap().id.clone();
    append_message(
        &state,
        &session_id,
        message("u2", "user", "second", Some("complete")),
        "user",
    )
    .await;
    let initial = vec![super::env_overlay::EnvOverlayEntry {
        name: "APP_MODE".into(),
        value: Some("source".into()),
    }];
    {
        let st = state.lock().await;
        super::env_overlay::replace_provider_env_overlay(
            st.db.conn(),
            &session_id,
            &provider_key,
            &initial,
        )
        .unwrap();
    }
    {
        let mut mock = mock.lock().unwrap();
        mock.live = "v2".to_string();
        mock.restore_environment = Some(json!([
            { "name": "TARGET_ONLY", "value": "restored" }
        ]));
    }
    let forked = super::fork(
        &state,
        StateForkRequest {
            session_id: session_id.clone(),
            state_id: s1_id,
            confirm_resource_restore: true,
        },
    )
    .await
    .unwrap();
    let expected = vec![super::env_overlay::EnvOverlayEntry {
        name: "TARGET_ONLY".into(),
        value: Some("restored".into()),
    }];
    let st = state.lock().await;
    assert_eq!(
        super::env_overlay::provider_env_overlay(st.db.conn(), &session_id, &provider_key).unwrap(),
        expected
    );
    assert_eq!(
        super::env_overlay::provider_env_overlay(st.db.conn(), &forked.session_id, &provider_key)
            .unwrap(),
        expected
    );
}
