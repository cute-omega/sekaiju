//! Restore half of the `directory-git` provider: exact tree diffing, safe
//! path validation, temp-file + rename writes, and symlink preservation.
//! Split from `directory.rs` so capture and restore stay reviewable.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use uuid::Uuid;

use super::{
    current_tree_hash, diff_trees, ensure_snapshot_git, snapshot_git_error, snapshot_repo_dir,
    SnapshotBudget,
};
use crate::session_states::ResourceDelta;
use crate::session_worktrees::git::GitRunner;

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
        .map_err(|error| snapshot_git_error("list changed snapshot paths", error))?;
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
        .map_err(|error| snapshot_git_error("list snapshot tree", error))?;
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
        if meta.is_dir() && !meta.file_type().is_symlink() {
            return Err(anyhow!(
                "snapshot file collides with a directory: {}",
                target.display()
            ));
        }
        if meta.file_type().is_symlink() {
            remove_path_entry(&target, &meta)?;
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

fn is_directory_symlink(target: &Path, meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink()
        && fs::metadata(target)
            .map(|resolved| resolved.is_dir())
            .unwrap_or(false)
}

fn remove_path_entry(target: &Path, meta: &fs::Metadata) -> Result<()> {
    if meta.is_dir() && !meta.file_type().is_symlink() {
        return Err(anyhow!(
            "snapshot path collides with a directory: {}",
            target.display()
        ));
    }
    #[cfg(windows)]
    if is_directory_symlink(target, meta) {
        return fs::remove_dir(target).with_context(|| format!("remove {}", target.display()));
    }
    let _ = is_directory_symlink(target, meta);
    fs::remove_file(target).with_context(|| format!("remove {}", target.display()))
}

fn write_symlink_file(root: &Path, parts: &[String], target_text: &str) -> Result<()> {
    let _parent = ensure_safe_parents(root, parts)?;
    let target = join_parts(root, parts);
    if let Ok(meta) = fs::symlink_metadata(&target) {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            return Err(anyhow!(
                "snapshot symlink collides with a directory: {}",
                target.display()
            ));
        }
        remove_path_entry(&target, &meta)?;
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target_text, &target)
        .with_context(|| format!("create symlink {}", target.display()))?;
    #[cfg(windows)]
    {
        let parent = join_parts(root, &parts[..parts.len().saturating_sub(1)]);
        let resolved = if Path::new(target_text).is_absolute() {
            PathBuf::from(target_text)
        } else {
            parent.join(target_text)
        };
        let target_is_dir =
            resolved.is_dir() || target_text.ends_with('/') || target_text.ends_with('\\');
        if target_is_dir {
            std::os::windows::fs::symlink_dir(target_text, &target)
                .with_context(|| format!("create directory symlink {}", target.display()))?;
        } else {
            std::os::windows::fs::symlink_file(target_text, &target)
                .with_context(|| format!("create file symlink {}", target.display()))?;
        }
    }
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
            if meta.is_dir() && !meta.file_type().is_symlink() {
                return Err(anyhow!(
                    "snapshot delete collides with a directory: {}",
                    target.display()
                ));
            }
            remove_path_entry(&target, &meta)?;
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
    ensure_snapshot_git(git).await?;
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
        .map_err(|error| snapshot_git_error("inspect target snapshot tree", error))?;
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
                .map_err(|error| snapshot_git_error("read symlink blob", error))?;
            let text = String::from_utf8(bytes)
                .with_context(|| format!("symlink target is not UTF-8: {path}"))?;
            write_symlink_file(&canonical, &parts, &text)?;
        } else {
            let bytes = git
                .run_git_dir_bytes(&git_dir, &["cat-file", "blob", &entry.oid])
                .await
                .map_err(|error| snapshot_git_error("read snapshot blob", error))?;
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
