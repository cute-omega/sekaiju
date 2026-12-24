//! Built-in `directory-git` resource snapshot provider.
//!
//! A snapshot is a git tree of one managed directory (tracked, modified,
//! deleted and untracked non-ignored files). Git objects live in a host-owned
//! snapshot repository under `data_dir/state-snapshots/git/<sessionId>.git`;
//! the user's project `.git` refs/index/HEAD are never touched.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::ResourceDelta;
use crate::session_worktrees::git::{GitError, GitOutput, GitRunner};
use crate::tools::ignore_rules;

pub const PROVIDER: &str = "directory-git";
pub const MAX_SNAPSHOT_FILES: usize = 50_000;
pub const MAX_SNAPSHOT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_UNMANAGED_ENTRIES: usize = 64;
const MAX_LFS_POINTER_BYTES: u64 = 2048;
const LFS_POINTER_PREFIX: &[u8] = b"version https://git-lfs.github.com/spec/v1";

const SNAPSHOT_TMP_DIR: &str = "tmp";
const SNAPSHOT_GIT_DIR: &str = "git";

/// Capture limits. Exceeding either marks the state `incomplete`; it never
/// silently skips files.
#[derive(Debug, Clone, Copy)]
pub struct SnapshotBudget {
    pub max_files: usize,
    pub max_bytes: u64,
}

impl Default for SnapshotBudget {
    fn default() -> Self {
        Self {
            max_files: MAX_SNAPSHOT_FILES,
            max_bytes: MAX_SNAPSHOT_BYTES,
        }
    }
}

/// Non-snapshot entries found while capturing the directory.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmanagedReport {
    #[serde(default)]
    pub ignored: Vec<String>,
    #[serde(default)]
    pub ignored_count: usize,
    #[serde(default)]
    pub ignored_truncated: bool,
    #[serde(default)]
    pub submodules: Vec<String>,
    #[serde(default)]
    pub lfs_pointers: Vec<String>,
    #[serde(default)]
    pub git_metadata: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectorySnapshot {
    pub root_key: String,
    pub commit_hash: String,
    pub tree_hash: String,
    pub unmanaged: UnmanagedReport,
}

pub fn snapshots_root(data_dir: &Path) -> PathBuf {
    data_dir.join("state-snapshots")
}

pub fn tmp_dir(data_dir: &Path) -> PathBuf {
    snapshots_root(data_dir).join(SNAPSHOT_TMP_DIR)
}

pub fn snapshot_repo_dir(data_dir: &Path, session_id: &str) -> Result<PathBuf> {
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err(anyhow!("invalid session id: {session_id:?}"));
    }
    Ok(snapshots_root(data_dir)
        .join(SNAPSHOT_GIT_DIR)
        .join(format!("{session_id}.git")))
}

pub fn remove_session_repo(data_dir: &Path, session_id: &str) {
    if let Ok(dir) = snapshot_repo_dir(data_dir, session_id) {
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
    }
}

/// Startup cleanup: only removes leftover scratch files under the host-owned
/// temp directory. Published snapshot objects and repositories are retained.
pub fn clean_temp_files(data_dir: &Path) {
    let tmp = tmp_dir(data_dir);
    let Ok(entries) = fs::read_dir(&tmp) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let result = if path.is_dir() {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        };
        if let Err(error) = result {
            tracing::warn!(path = %path.display(), %error, "state snapshot temp cleanup failed");
        }
    }
}

struct TempFiles {
    index: PathBuf,
    excludes: PathBuf,
    attributes: PathBuf,
}

impl TempFiles {
    fn create(data_dir: &Path, root: &Path) -> Result<Self> {
        let dir = tmp_dir(data_dir);
        fs::create_dir_all(&dir)?;
        let id = Uuid::new_v4().to_string();
        let index = dir.join(format!("index-{id}"));
        let excludes = dir.join(format!("excludes-{id}"));
        let attributes = dir.join(format!("attributes-{id}"));
        write_excludes(&excludes, data_dir, root)?;
        fs::write(&attributes, "")?;
        Ok(Self {
            index,
            excludes,
            attributes,
        })
    }
}

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in [&self.index, &self.excludes, &self.attributes] {
            let _ = fs::remove_file(path);
            let _ = fs::remove_file(format!("{}.lock", path.display()));
        }
    }
}

fn write_excludes(path: &Path, data_dir: &Path, root: &Path) -> Result<()> {
    let mut out = String::new();
    // App default ignore directories and files (spec 15 §4).
    for dir in ignore_rules::DEFAULT_IGNORE_DIRS {
        out.push_str(dir);
        out.push_str("/\n");
    }
    out.push_str(".DS_Store\n*.log\n");
    // Security denylist (spec 15 §3): never copy secret-looking files into the
    // snapshot store. `.env` documentation variants remain included.
    for pattern in [
        ".env",
        ".env.*",
        "!.env.example",
        "!.env.sample",
        "!.env.template",
        "*.pem",
        "*.key",
        "*.p12",
        "*.pfx",
        "id_rsa",
        "id_ed25519",
        "credentials.json",
        ".git",
    ] {
        out.push_str(pattern);
        out.push('\n');
    }
    if let Some(file) = ignore_rules::workspace_ignore_file(root) {
        let extra = fs::read_to_string(&file)
            .with_context(|| format!("read workspace ignore file {}", file.display()))?;
        out.push_str(&extra);
        if !extra.ends_with('\n') {
            out.push('\n');
        }
    }
    let user_ignore = data_dir.join("ignore");
    if user_ignore.is_file() {
        let extra = fs::read_to_string(&user_ignore)
            .with_context(|| format!("read global ignore file {}", user_ignore.display()))?;
        out.push_str(&extra);
        if !extra.ends_with('\n') {
            out.push('\n');
        }
    }
    fs::write(path, out)?;
    Ok(())
}

fn check_budget(root: &Path, budget: SnapshotBudget) -> Result<(), String> {
    let mut walker = ignore::WalkBuilder::new(root);
    walker
        .hidden(false)
        .parents(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .ignore(false)
        .require_git(false)
        .follow_links(false);
    ignore_rules::configure_walker(&mut walker, root, false);
    let mut files = 0usize;
    let mut bytes = 0u64;
    for entry in walker.build() {
        let entry = entry.map_err(|error| format!("directory scan failed: {error}"))?;
        if entry.path() == root {
            continue;
        }
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_file() || file_type.is_symlink() {
            files += 1;
            if files > budget.max_files {
                return Err(format!(
                    "directory snapshot exceeds budget: more than {} files",
                    budget.max_files
                ));
            }
            if file_type.is_file() {
                let len = entry.metadata().map(|metadata| metadata.len()).unwrap_or(0);
                bytes = bytes.saturating_add(len);
                if bytes > budget.max_bytes {
                    return Err(format!(
                        "directory snapshot exceeds budget: more than {} bytes",
                        budget.max_bytes
                    ));
                }
            }
        }
    }
    Ok(())
}

fn checked(output: GitOutput, args: &[&str]) -> Result<String, GitError> {
    if output.status == 0 {
        Ok(output.stdout)
    } else {
        Err(GitError::Failed {
            args: args.join(" "),
            status: output.status,
            stdout: output.stdout,
            stderr: output.stderr.trim().to_string(),
        })
    }
}

async fn snapshot_cmd(
    git: &GitRunner,
    git_dir: &Path,
    root: &Path,
    index: &Path,
    args: &[&str],
) -> Result<GitOutput, GitError> {
    git.run_snapshot(git_dir, root, index, args).await
}

async fn ensure_repo(git: &GitRunner, git_dir: &Path) -> Result<(), GitError> {
    if git_dir.join("HEAD").is_file() {
        return Ok(());
    }
    fs::create_dir_all(git_dir).map_err(GitError::Spawn)?;
    git.run(git_dir, &["init", "--bare", "--quiet"]).await?;
    Ok(())
}

struct StagedTree {
    tree_hash: String,
    unmanaged: UnmanagedReport,
}

fn path_is_lfs_pointer(path: &Path) -> bool {
    is_lfs_pointer(path)
}

/// Stage the managed directory into a throwaway index and return its tree.
/// Gitlinks, submodule entries and LFS pointers are excluded before write-tree
/// so both snapshots and drift scans compare the same managed file set.
async fn stage_worktree_tree(
    git: &GitRunner,
    git_dir: &Path,
    canonical: &Path,
    temp: &TempFiles,
    budget: SnapshotBudget,
) -> Result<StagedTree> {
    let excludes_arg = format!("core.excludesFile={}", temp.excludes.display());
    let attributes_arg = format!("core.attributesFile={}", temp.attributes.display());

    // Empty index first so an empty directory still yields a valid empty tree.
    checked(
        snapshot_cmd(
            git,
            git_dir,
            canonical,
            &temp.index,
            &["read-tree", "--empty"],
        )
        .await?,
        &["read-tree", "--empty"],
    )?;
    // Preserve exact worktree bytes: no EOL normalization on the host repo.
    let add_args = [
        "-c",
        &excludes_arg,
        "-c",
        &attributes_arg,
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.safecrlf=false",
        "-c",
        "commit.gpgsign=false",
        "add",
        "-A",
        "--",
        ".",
    ];
    checked(
        snapshot_cmd(git, git_dir, canonical, &temp.index, &add_args).await?,
        &add_args,
    )?;

    let mut unmanaged = UnmanagedReport {
        git_metadata: canonical.join(".git").exists(),
        ..Default::default()
    };

    // Submodule gitlinks (mode 160000) and LFS pointer files stay outside the
    // directory snapshot and are reported as unmanaged. No recursion.
    let staged = checked(
        snapshot_cmd(
            git,
            git_dir,
            canonical,
            &temp.index,
            &["ls-files", "--stage", "-z"],
        )
        .await?,
        &["ls-files", "--stage", "-z"],
    )?;
    let mut remove_paths: Vec<String> = Vec::new();
    for entry in staged.split('\0').filter(|entry| !entry.is_empty()) {
        let Some((meta, path)) = entry.split_once('\t') else {
            continue;
        };
        let mode = meta.split(' ').next().unwrap_or("");
        if mode == "160000" {
            unmanaged.submodules.push(path.to_string());
            remove_paths.push(path.to_string());
        }
    }
    let tracked = checked(
        snapshot_cmd(git, git_dir, canonical, &temp.index, &["ls-files", "-z"]).await?,
        &["ls-files", "-z"],
    )?;
    for path in tracked.split('\0').filter(|path| !path.is_empty()) {
        if path_is_lfs_pointer(&canonical.join(path)) {
            unmanaged.lfs_pointers.push(path.to_string());
            remove_paths.push(path.to_string());
        }
    }
    remove_paths.sort();
    remove_paths.dedup();
    if !remove_paths.is_empty() {
        let mut args: Vec<&str> = vec!["update-index", "--force-remove", "--"];
        for path in &remove_paths {
            args.push(path);
        }
        checked(
            snapshot_cmd(git, git_dir, canonical, &temp.index, &args).await?,
            &args,
        )?;
    }

    let tree_hash = checked(
        snapshot_cmd(git, git_dir, canonical, &temp.index, &["write-tree"]).await?,
        &["write-tree"],
    )?
    .trim()
    .to_string();
    if tree_hash.is_empty() {
        return Err(anyhow!("git write-tree returned no tree"));
    }
    verify_tree_budget(git, git_dir, &tree_hash, budget).await?;
    Ok(StagedTree {
        tree_hash,
        unmanaged,
    })
}

/// Snapshot one managed directory into the host-owned git repository.
pub async fn snapshot_directory(
    git: &GitRunner,
    data_dir: &Path,
    session_id: &str,
    root: &Path,
    budget: SnapshotBudget,
) -> Result<DirectorySnapshot> {
    let metadata = fs::metadata(root)
        .with_context(|| format!("managed directory unavailable: {}", root.display()))?;
    if !metadata.is_dir() {
        return Err(anyhow!(
            "managed directory is not a directory: {}",
            root.display()
        ));
    }
    let canonical =
        crate::workspace::simple_canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let root_key = canonical.to_string_lossy().replace('\\', "/");
    let git_dir = snapshot_repo_dir(data_dir, session_id)?;
    ensure_repo(git, &git_dir).await?;
    let temp = TempFiles::create(data_dir, &canonical)?;
    check_budget(&canonical, budget).map_err(|reason| anyhow!(reason))?;

    let staged = stage_worktree_tree(git, &git_dir, &canonical, &temp, budget).await?;
    let tree_hash = staged.tree_hash;
    let mut unmanaged = staged.unmanaged;

    let commit_args = [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.autocrlf=false",
        "commit-tree",
        &tree_hash,
        "-m",
        "state snapshot",
    ];
    let commit_hash = checked(
        snapshot_cmd(git, &git_dir, &canonical, &temp.index, &commit_args).await?,
        &commit_args,
    )?
    .trim()
    .to_string();
    if commit_hash.is_empty() {
        return Err(anyhow!("git commit-tree returned no commit"));
    }
    // Anchor the snapshot commit in a host-owned ref namespace so git auto-gc
    // cannot reclaim an immutable state's objects.
    let snapshot_ref = format!("refs/pi-desktop/snapshots/{commit_hash}");
    git.run_git_dir(&git_dir, &["update-ref", &snapshot_ref, &commit_hash])
        .await
        .map_err(|error| anyhow!(error.to_string()))?;

    // Ignored entries (including default/sensitive/workspace ignore patterns)
    // are not in the tree; collect a bounded report for the state summary.
    let excludes_arg = format!("core.excludesFile={}", temp.excludes.display());
    let ignored_args = [
        "-c",
        &excludes_arg,
        "-c",
        "core.autocrlf=false",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
    ];
    if let Ok(listing) = snapshot_cmd(git, &git_dir, &canonical, &temp.index, &ignored_args).await {
        if listing.status == 0 {
            collect_ignored(&listing.stdout, &mut unmanaged);
        }
    }

    unmanaged.submodules.sort();
    unmanaged.submodules.dedup();
    unmanaged.lfs_pointers.sort();
    unmanaged.lfs_pointers.dedup();
    Ok(DirectorySnapshot {
        root_key,
        commit_hash,
        tree_hash,
        unmanaged,
    })
}

/// Compute the managed directory's current git tree hash without creating a
/// commit or updating any host/snapshot ref. Drift detection compares this
/// hash with the current head state's `resource_tree_hash`.
pub async fn current_tree_hash(
    git: &GitRunner,
    data_dir: &Path,
    session_id: &str,
    root: &Path,
    budget: SnapshotBudget,
) -> Result<String> {
    let metadata = fs::metadata(root)
        .with_context(|| format!("managed directory unavailable: {}", root.display()))?;
    if !metadata.is_dir() {
        return Err(anyhow!(
            "managed directory is not a directory: {}",
            root.display()
        ));
    }
    let canonical =
        crate::workspace::simple_canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let git_dir = snapshot_repo_dir(data_dir, session_id)?;
    ensure_repo(git, &git_dir).await?;
    let temp = TempFiles::create(data_dir, &canonical)?;
    check_budget(&canonical, budget).map_err(|reason| anyhow!(reason))?;
    let staged = stage_worktree_tree(git, &git_dir, &canonical, &temp, budget).await?;
    Ok(staged.tree_hash)
}

async fn verify_tree_budget(
    git: &GitRunner,
    git_dir: &Path,
    tree_hash: &str,
    budget: SnapshotBudget,
) -> Result<()> {
    let output = git
        .run_git_dir(git_dir, &["ls-tree", "-r", "-l", "-z", tree_hash])
        .await?;
    let mut files = 0usize;
    let mut bytes = 0u64;
    for entry in output.split('\0').filter(|entry| !entry.is_empty()) {
        let Some((meta, _path)) = entry.split_once('\t') else {
            continue;
        };
        let fields: Vec<&str> = meta.split_whitespace().collect();
        if fields.len() < 4 {
            continue;
        }
        let mode = fields[0];
        let size = fields[3].parse::<u64>().unwrap_or(0);
        // Gitlinks/submodules were removed before write-tree; symlinks count as
        // one entry and their target text length is their stored size.
        if mode == "160000" {
            continue;
        }
        files += 1;
        bytes = bytes.saturating_add(size);
        if files > budget.max_files || bytes > budget.max_bytes {
            return Err(anyhow!(
                "directory snapshot exceeds budget after filtering: {files} files / {bytes} bytes"
            ));
        }
    }
    Ok(())
}

fn is_lfs_pointer(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() > MAX_LFS_POINTER_BYTES {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut prefix = vec![0u8; 128];
    let Ok(read) = file.read(&mut prefix) else {
        return false;
    };
    read >= LFS_POINTER_PREFIX.len() && prefix[..read].starts_with(LFS_POINTER_PREFIX)
}

fn collect_ignored(listing: &str, unmanaged: &mut UnmanagedReport) {
    let mut total = 0usize;
    for path in listing.split('\0').filter(|path| !path.is_empty()) {
        if path == ".git" || path == ".git/" {
            continue;
        }
        total += 1;
        if unmanaged.ignored.len() < MAX_UNMANAGED_ENTRIES {
            unmanaged.ignored.push(path.to_string());
        } else {
            unmanaged.ignored_truncated = true;
        }
    }
    unmanaged.ignored_count = total;
    unmanaged.ignored.sort();
}

/// Diff two snapshot trees into a bounded resource delta summary.
pub async fn diff_trees(
    git: &GitRunner,
    data_dir: &Path,
    session_id: &str,
    from_tree: &str,
    to_tree: &str,
) -> Result<ResourceDelta> {
    let git_dir = snapshot_repo_dir(data_dir, session_id)?;
    let output = git
        .run_git_dir(
            &git_dir,
            &[
                "diff-tree",
                "-r",
                "--no-renames",
                "--name-status",
                "-z",
                from_tree,
                to_tree,
            ],
        )
        .await
        .map_err(|error| anyhow!(error.to_string()))?;
    let mut delta = ResourceDelta::default();
    let mut tokens = output.split('\0').filter(|token| !token.is_empty());
    while let Some(first) = tokens.next() {
        let (status, path) = if let Some((status, path)) = first.split_once('\t') {
            (status.to_string(), path.to_string())
        } else {
            let Some(path) = tokens.next() else {
                break;
            };
            (first.to_string(), path.to_string())
        };
        let kind = status.chars().next().unwrap_or('M');
        match kind {
            'A' => {
                delta.added_count += 1;
                if delta.added.len() + delta.modified.len() + delta.deleted.len()
                    < super::MAX_DELTA_PATHS
                {
                    delta.added.push(path);
                } else {
                    delta.truncated = true;
                }
            }
            'D' => {
                delta.deleted_count += 1;
                if delta.added.len() + delta.modified.len() + delta.deleted.len()
                    < super::MAX_DELTA_PATHS
                {
                    delta.deleted.push(path);
                } else {
                    delta.truncated = true;
                }
            }
            _ => {
                delta.modified_count += 1;
                if delta.added.len() + delta.modified.len() + delta.deleted.len()
                    < super::MAX_DELTA_PATHS
                {
                    delta.modified.push(path);
                } else {
                    delta.truncated = true;
                }
            }
        }
    }
    Ok(delta)
}

/// Exact changed paths from `from_tree` to `to_tree` (`A`/`M`/`T`/`D`),
/// used by directory restore. Unlike [`diff_trees`] this is not truncated.
pub async fn changed_paths(
    git: &GitRunner,
    data_dir: &Path,
    session_id: &str,
    from_tree: &str,
    to_tree: &str,
) -> Result<Vec<(char, String)>> {
    let git_dir = snapshot_repo_dir(data_dir, session_id)?;
    let output = git
        .run_git_dir(
            &git_dir,
            &[
                "diff-tree",
                "-r",
                "--no-renames",
                "--name-status",
                "-z",
                from_tree,
                to_tree,
            ],
        )
        .await
        .map_err(|error| anyhow!(error.to_string()))?;
    let mut changes = Vec::new();
    let mut tokens = output.split('\0').filter(|token| !token.is_empty());
    while let Some(first) = tokens.next() {
        let (status, path) = if let Some((status, path)) = first.split_once('\t') {
            (status.to_string(), path.to_string())
        } else {
            let Some(path) = tokens.next() else {
                break;
            };
            (first.to_string(), path.to_string())
        };
        let kind = status.chars().next().unwrap_or('M');
        changes.push((kind, path));
    }
    Ok(changes)
}

#[derive(Debug, Clone)]
struct TreeEntry {
    mode: String,
    oid: String,
}

async fn list_tree_entries(
    git: &GitRunner,
    git_dir: &Path,
    tree_hash: &str,
) -> Result<HashMap<String, TreeEntry>> {
    let output = git
        .run_git_dir(git_dir, &["ls-tree", "-r", "-z", tree_hash])
        .await
        .map_err(|error| anyhow!(error.to_string()))?;
    let mut entries = HashMap::new();
    for entry in output.split('\0').filter(|entry| !entry.is_empty()) {
        let Some((meta, path)) = entry.split_once('\t') else {
            return Err(anyhow!("malformed ls-tree entry"));
        };
        let mut fields = meta.split_whitespace();
        let mode = fields.next().unwrap_or("").to_string();
        let kind = fields.next().unwrap_or("");
        let oid = fields.next().unwrap_or("").to_string();
        if kind != "blob" || !matches!(mode.as_str(), "100644" | "100755" | "120000") {
            return Err(anyhow!(
                "unsupported snapshot tree entry {mode} {kind} for {path}"
            ));
        }
        entries.insert(path.to_string(), TreeEntry { mode, oid });
    }
    Ok(entries)
}

fn relative_components(path: &str) -> Result<Vec<String>> {
    if path.is_empty() || path.contains('\0') || path.contains('\\') || path.starts_with('/') {
        return Err(anyhow!("unsafe snapshot path: {path:?}"));
    }
    let mut out = Vec::new();
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(anyhow!("unsafe snapshot path: {path:?}"));
        }
        if segment.eq_ignore_ascii_case(".git") {
            return Err(anyhow!("snapshot path targets git metadata: {path:?}"));
        }
        if segment.contains(':') {
            return Err(anyhow!("unsafe snapshot path: {path:?}"));
        }
        out.push(segment.to_string());
    }
    if out.is_empty() {
        return Err(anyhow!("unsafe snapshot path: {path:?}"));
    }
    Ok(out)
}

fn join_parts(root: &Path, parts: &[String]) -> PathBuf {
    let mut path = root.to_path_buf();
    for part in parts {
        path.push(part);
    }
    path
}

/// Ensure every existing ancestor between `root` and the target is a real
/// directory, creating missing ones. Symlinked ancestors are refused so a
/// restore can never escape the managed root through a link planted in it.
fn ensure_safe_parents(root: &Path, parts: &[String]) -> Result<PathBuf> {
    let mut current = root.to_path_buf();
    for part in &parts[..parts.len().saturating_sub(1)] {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(anyhow!(
                        "refusing snapshot path through symlink: {}",
                        current.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(anyhow!(
                        "snapshot parent is not a directory: {}",
                        current.display()
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current)
                    .with_context(|| format!("create {}", current.display()))?;
            }
            Err(error) => {
                return Err(error).with_context(|| format!("inspect {}", current.display()));
            }
        }
    }
    Ok(current)
}

fn write_blob_file(root: &Path, parts: &[String], bytes: &[u8], executable: bool) -> Result<()> {
    let parent = ensure_safe_parents(root, parts)?;
    let target = join_parts(root, parts);
    if let Ok(meta) = fs::symlink_metadata(&target) {
        if meta.is_dir() {
            return Err(anyhow!(
                "snapshot file collides with a directory: {}",
                target.display()
            ));
        }
        if meta.file_type().is_symlink() {
            fs::remove_file(&target)
                .with_context(|| format!("replace symlink {}", target.display()))?;
        }
        // Windows refuses to replace a read-only target; clearing the readonly
        // bit before the rename is the intended cross-platform fallback.
        #[cfg(windows)]
        #[allow(clippy::permissions_set_readonly_false)]
        if meta.permissions().readonly() {
            let mut permissions = meta.permissions();
            permissions.set_readonly(false);
            let _ = fs::set_permissions(&target, permissions);
        }
    }
    let temp = parent.join(format!(".pi-state-restore-{}.tmp", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .with_context(|| format!("create restore temp {}", temp.display()))?;
    let result = (|| -> Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(0o755));
    }
    #[cfg(not(unix))]
    let _ = executable;
    if let Err(error) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(error).with_context(|| format!("replace {}", target.display()));
    }
    #[cfg(unix)]
    if let Ok(dir) = fs::File::open(&parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn write_symlink_file(root: &Path, parts: &[String], target_text: &str) -> Result<()> {
    let _parent = ensure_safe_parents(root, parts)?;
    let target = join_parts(root, parts);
    if let Ok(meta) = fs::symlink_metadata(&target) {
        if meta.is_dir() {
            return Err(anyhow!(
                "snapshot symlink collides with a directory: {}",
                target.display()
            ));
        }
        fs::remove_file(&target).with_context(|| format!("replace {}", target.display()))?;
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target_text, &target)
        .with_context(|| format!("create symlink {}", target.display()))?;
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(target_text, &target)
        .with_context(|| format!("create symlink {}", target.display()))?;
    Ok(())
}

fn remove_snapshot_path(root: &Path, parts: &[String]) -> Result<()> {
    let mut current = root.to_path_buf();
    for part in &parts[..parts.len().saturating_sub(1)] {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return Err(anyhow!(
                    "refusing snapshot delete through non-directory: {}",
                    current.display()
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                return Err(error).with_context(|| format!("inspect {}", current.display()));
            }
        }
    }
    let target = join_parts(root, parts);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(anyhow!(
                    "snapshot delete collides with a directory: {}",
                    target.display()
                ));
            }
            fs::remove_file(&target).with_context(|| format!("delete {}", target.display()))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("inspect {}", target.display())),
    }
    // Prune directories emptied by the deletion, never touching a non-empty
    // directory (ignored or out-of-scope files keep it alive).
    for end in (1..parts.len()).rev() {
        let dir = join_parts(root, &parts[..end]);
        if fs::remove_dir(&dir).is_err() {
            break;
        }
    }
    Ok(())
}

/// Restore the managed directory from `from_tree` to `to_tree`. Only paths in
/// the git diff are touched; writes go through a sibling temp file + rename and
/// deletions remove files only. `.git`, ignored, and out-of-scope paths are
/// unreachable from the snapshot trees and are additionally guarded by path
/// validation. Returns the applied bounded delta.
pub async fn restore_tree(
    git: &GitRunner,
    data_dir: &Path,
    session_id: &str,
    root: &Path,
    from_tree: &str,
    to_tree: &str,
) -> Result<ResourceDelta> {
    let metadata = fs::metadata(root)
        .with_context(|| format!("managed directory unavailable: {}", root.display()))?;
    if !metadata.is_dir() {
        return Err(anyhow!(
            "managed directory is not a directory: {}",
            root.display()
        ));
    }
    let canonical =
        crate::workspace::simple_canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let git_dir = snapshot_repo_dir(data_dir, session_id)?;
    if !git_dir.join("HEAD").is_file() {
        return Err(anyhow!("state snapshot repository is missing"));
    }
    let target_kind = git
        .run_git_dir(&git_dir, &["cat-file", "-t", to_tree])
        .await
        .map_err(|error| anyhow!("target snapshot tree unavailable: {error}"))?;
    if target_kind.trim() != "tree" {
        return Err(anyhow!("target snapshot object is not a tree"));
    }
    let delta = diff_trees(git, data_dir, session_id, from_tree, to_tree).await?;
    let changes = changed_paths(git, data_dir, session_id, from_tree, to_tree).await?;
    let entries = list_tree_entries(git, &git_dir, to_tree).await?;

    // Delete first: replaced directories become empty after removing their
    // files and are pruned before a file/symlink takes the same path.
    for (status, path) in &changes {
        if *status == 'D' {
            let parts = relative_components(path)?;
            remove_snapshot_path(&canonical, &parts)?;
        }
    }
    for (status, path) in &changes {
        if *status == 'D' {
            continue;
        }
        let parts = relative_components(path)?;
        let entry = entries
            .get(path)
            .ok_or_else(|| anyhow!("target tree missing changed path {path:?}"))?;
        if entry.mode == "120000" {
            let bytes = git
                .run_git_dir_bytes(&git_dir, &["cat-file", "blob", &entry.oid])
                .await
                .map_err(|error| anyhow!("read symlink blob {path}: {error}"))?;
            let text = String::from_utf8(bytes)
                .with_context(|| format!("symlink target is not UTF-8: {path}"))?;
            write_symlink_file(&canonical, &parts, &text)?;
        } else {
            let bytes = git
                .run_git_dir_bytes(&git_dir, &["cat-file", "blob", &entry.oid])
                .await
                .map_err(|error| anyhow!("read blob {path}: {error}"))?;
            write_blob_file(&canonical, &parts, &bytes, entry.mode == "100755")?;
        }
    }

    let verified = current_tree_hash(
        git,
        data_dir,
        session_id,
        &canonical,
        SnapshotBudget::default(),
    )
    .await?;
    if verified != to_tree {
        return Err(anyhow!(
            "restored directory tree mismatch: expected {to_tree}, got {verified}"
        ));
    }
    Ok(delta)
}
