//! Built-in `directory-git` resource snapshot provider.
//!
//! A snapshot is a git tree of one managed directory (tracked, modified,
//! deleted and untracked non-ignored files). Git objects live in a host-owned
//! snapshot repository under `data_dir/state-snapshots/git/<sessionId>.git`;
//! the user's project `.git` refs/index/HEAD are never touched.

use std::fs;
use std::io::Read;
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
    let excludes_arg = format!("core.excludesFile={}", temp.excludes.display());
    let attributes_arg = format!("core.attributesFile={}", temp.attributes.display());

    check_budget(&canonical, budget).map_err(|reason| anyhow!(reason))?;

    // Empty index first so an empty directory still yields a valid empty tree.
    checked(
        snapshot_cmd(
            git,
            &git_dir,
            &canonical,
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
        snapshot_cmd(git, &git_dir, &canonical, &temp.index, &add_args).await?,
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
            &git_dir,
            &canonical,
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
        snapshot_cmd(git, &git_dir, &canonical, &temp.index, &["ls-files", "-z"]).await?,
        &["ls-files", "-z"],
    )?;
    for path in tracked.split('\0').filter(|path| !path.is_empty()) {
        if is_lfs_pointer(&canonical.join(path)) {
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
            snapshot_cmd(git, &git_dir, &canonical, &temp.index, &args).await?,
            &args,
        )?;
    }

    let tree_hash = checked(
        snapshot_cmd(git, &git_dir, &canonical, &temp.index, &["write-tree"]).await?,
        &["write-tree"],
    )?
    .trim()
    .to_string();
    if tree_hash.is_empty() {
        return Err(anyhow!("git write-tree returned no tree"));
    }
    verify_tree_budget(git, &git_dir, &tree_hash, budget).await?;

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
