//! Immutable context snapshots: content-addressed canonical message/compaction
//! records plus an ordered manifest. New states share unchanged record blobs.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::transcripts::{CompactionRecord, MessageRecord};

pub const CONTEXT_SCHEMA: u32 = 1;
const PREVIEW_CHARS: usize = 200;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextSummary {
    pub message_count: usize,
    pub compaction_count: usize,
    pub message_delta: i64,
    pub compaction_delta: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_assistant_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContextEntry {
    kind: String,
    hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContextManifest {
    schema: u32,
    session_id: String,
    entries: Vec<ContextEntry>,
    config: ContextConfig,
}

#[derive(Debug, Clone)]
pub struct ContextCapture {
    pub snapshot_id: String,
    pub summary: ContextSummary,
}

fn snapshots_root(data_dir: &Path) -> PathBuf {
    data_dir.join("state-snapshots")
}

pub fn objects_dir(data_dir: &Path) -> PathBuf {
    snapshots_root(data_dir).join("objects").join("sha256")
}

pub fn contexts_dir(data_dir: &Path) -> PathBuf {
    snapshots_root(data_dir).join("contexts")
}

pub fn tmp_dir(data_dir: &Path) -> PathBuf {
    snapshots_root(data_dir).join("tmp")
}

pub fn remove_context_files(data_dir: &Path, context_ids: &[String]) {
    let contexts = contexts_dir(data_dir);
    for id in context_ids {
        if id.is_empty()
            || !id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        {
            continue;
        }
        let _ = fs::remove_file(contexts.join(format!("{id}.json")));
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn write_content_addressed(data_dir: &Path, target: &Path, bytes: &[u8]) -> Result<()> {
    if target.is_file() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_dir = tmp_dir(data_dir);
    fs::create_dir_all(&tmp_dir)?;
    let temp = tmp_dir.join(format!("blob-{}", Uuid::new_v4()));
    {
        let mut file = fs::File::create(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    if let Err(error) = fs::rename(&temp, target) {
        if target.is_file() {
            let _ = fs::remove_file(&temp);
        } else {
            let _ = fs::remove_file(&temp);
            return Err(error).with_context(|| format!("publish {}", target.display()));
        }
    }
    Ok(())
}

fn write_blob<T: Serialize>(
    data_dir: &Path,
    kind: &str,
    record: &T,
) -> Result<(String, ContextEntry)> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Envelope<'a, T> {
        schema: u32,
        kind: &'a str,
        record: &'a T,
    }
    let bytes = serde_json::to_vec(&Envelope {
        schema: CONTEXT_SCHEMA,
        kind,
        record,
    })?;
    let hash = sha256_hex(&bytes);
    write_content_addressed(data_dir, &objects_dir(data_dir).join(&hash), &bytes)?;
    Ok((
        hash.clone(),
        ContextEntry {
            kind: kind.to_string(),
            hash,
        },
    ))
}

/// Persist one immutable context snapshot and return its deterministic id and
/// bounded preview summary. Parent summary supplies message/compaction deltas.
pub fn capture_context(
    data_dir: &Path,
    session_id: &str,
    records: &[MessageRecord],
    compactions: &[CompactionRecord],
    config: &ContextConfig,
    parent: Option<&ContextSummary>,
) -> Result<ContextCapture> {
    let mut entries = Vec::with_capacity(records.len() + compactions.len());
    for record in records {
        let (_hash, entry) = write_blob(data_dir, "message", record)?;
        entries.push(entry);
    }
    for compaction in compactions {
        let (_hash, entry) = write_blob(data_dir, "compaction", compaction)?;
        entries.push(entry);
    }
    let manifest = ContextManifest {
        schema: CONTEXT_SCHEMA,
        session_id: session_id.to_string(),
        entries,
        config: config.clone(),
    };
    let bytes = serde_json::to_vec(&manifest)?;
    let snapshot_id = sha256_hex(&bytes);
    write_content_addressed(
        data_dir,
        &contexts_dir(data_dir).join(format!("{snapshot_id}.json")),
        &bytes,
    )?;

    let message_count = records.len();
    let compaction_count = compactions.len();
    let message_delta = parent
        .map(|value| message_count as i64 - value.message_count as i64)
        .unwrap_or(message_count as i64);
    let compaction_delta = parent
        .map(|value| compaction_count as i64 - value.compaction_count as i64)
        .unwrap_or(compaction_count as i64);
    let last_user_preview = records
        .iter()
        .rev()
        .find(|record| record.role == "user")
        .and_then(record_preview);
    let last_assistant_preview = records
        .iter()
        .rev()
        .find(|record| record.role == "assistant")
        .and_then(record_preview);
    let summary = ContextSummary {
        message_count,
        compaction_count,
        message_delta,
        compaction_delta,
        last_user_preview,
        last_assistant_preview,
        provider_id: config.provider_id.clone(),
        model_id: config.model_id.clone(),
        thinking_level: config.thinking_level.clone(),
        mode: config.mode.clone(),
    };
    Ok(ContextCapture {
        snapshot_id,
        summary,
    })
}

/// Restore-ready projection of one immutable context snapshot: canonical
/// message and compaction records in manifest order plus its bounded config.
#[derive(Debug, Clone)]
pub struct LoadedContext {
    pub records: Vec<MessageRecord>,
    pub compactions: Vec<CompactionRecord>,
    pub config: ContextConfig,
}

fn valid_snapshot_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn valid_object_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.chars().all(|ch| ch.is_ascii_hexdigit())
}

/// Read an immutable context snapshot back into canonical records. Used by
/// transactional state switching to rewrite the live transcript and index.
pub fn load_context(data_dir: &Path, snapshot_id: &str) -> Result<LoadedContext> {
    if !valid_snapshot_id(snapshot_id) {
        return Err(anyhow!("invalid context snapshot id"));
    }
    let path = contexts_dir(data_dir).join(format!("{snapshot_id}.json"));
    let bytes = fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    let manifest: ContextManifest =
        serde_json::from_slice(&bytes).with_context(|| format!("decode {}", path.display()))?;
    if manifest.schema != CONTEXT_SCHEMA {
        return Err(anyhow!(
            "unsupported context snapshot schema {}",
            manifest.schema
        ));
    }
    let mut records = Vec::new();
    let mut compactions = Vec::new();
    for entry in &manifest.entries {
        if !valid_object_hash(&entry.hash) {
            return Err(anyhow!("invalid context object hash"));
        }
        let blob_path = objects_dir(data_dir).join(&entry.hash);
        let blob = fs::read(&blob_path)
            .with_context(|| format!("read context object {}", blob_path.display()))?;
        let envelope: serde_json::Value = serde_json::from_slice(&blob)
            .with_context(|| format!("decode context object {}", blob_path.display()))?;
        if envelope.get("schema").and_then(|value| value.as_u64()) != Some(CONTEXT_SCHEMA as u64) {
            return Err(anyhow!("unsupported context object schema"));
        }
        if envelope.get("kind").and_then(|value| value.as_str()) != Some(entry.kind.as_str()) {
            return Err(anyhow!(
                "context object kind does not match its manifest entry"
            ));
        }
        let record = envelope
            .get("record")
            .cloned()
            .ok_or_else(|| anyhow!("context object has no record"))?;
        match entry.kind.as_str() {
            "message" => records.push(serde_json::from_value(record)?),
            "compaction" => compactions.push(serde_json::from_value(record)?),
            other => return Err(anyhow!("unknown context object kind {other:?}")),
        }
    }
    Ok(LoadedContext {
        records,
        compactions,
        config: manifest.config,
    })
}

fn record_preview(record: &MessageRecord) -> Option<String> {
    let text = block_text(&record.blocks);
    let text = if text.trim().is_empty() {
        record.tool_name.clone().unwrap_or_default()
    } else {
        text
    };
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return None;
    }
    let mut chars = flat.chars();
    let preview: String = chars.by_ref().take(PREVIEW_CHARS).collect();
    Some(if chars.next().is_some() {
        format!("{preview}…")
    } else {
        preview
    })
}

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
        if let Some(text) = block.get("text").and_then(|text| text.as_str()) {
            if !text.trim().is_empty() {
                return text.to_string();
            }
        }
    }
    String::new()
}
