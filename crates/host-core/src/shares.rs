//! Read-only share links (schema v35).
//!
//! Only the SHA-256 hash of each bearer token is persisted; the raw token is
//! returned once by `share.create` inside the copyable URL. Expired, revoked,
//! or unknown tokens are indistinguishable to callers. `view_count` increments
//! once per page view and no visitor metadata is stored.

use anyhow::{anyhow, Result};
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::{ms_to_ts, Database};

pub const MIN_TTL_SECONDS: i64 = 1;
pub const MAX_TTL_SECONDS: i64 = 365 * 24 * 60 * 60;
const TOKEN_BYTES: usize = 32;
const DEFAULT_WEB_ACCESS_PORT: i64 = 8378;
const MAX_TOKEN_LENGTH: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShareRecord {
    pub id: String,
    pub session_id: String,
    pub scope: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub revoked_at: Option<String>,
    pub view_count: i64,
    pub active: bool,
}

pub(crate) struct ShareRow {
    pub id: String,
    pub session_id: String,
    pub scope: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub view_count: i64,
}

pub fn normalize_scope(value: &str) -> Option<&'static str> {
    match value.trim() {
        "transcript" => Some("transcript"),
        "stateTree" => Some("stateTree"),
        "artifact" => Some("artifact"),
        _ => None,
    }
}

fn token_bytes() -> Result<[u8; TOKEN_BYTES]> {
    let mut bytes = [0u8; TOKEN_BYTES];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow!("INTERNAL: could not generate share token"))?;
    Ok(bytes)
}

fn encode_token(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn token_hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

fn valid_token_shape(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= MAX_TOKEN_LENGTH
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn row_active(row: &ShareRow, now: i64) -> bool {
    row.revoked_at.is_none() && row.expires_at.map_or(true, |expires| expires > now)
}

fn row_to_record(row: ShareRow, now: i64) -> ShareRecord {
    let active = row_active(&row, now);
    ShareRecord {
        id: row.id,
        session_id: row.session_id,
        scope: row.scope,
        created_at: ms_to_ts(row.created_at),
        expires_at: row.expires_at.map(ms_to_ts),
        revoked_at: row.revoked_at.map(ms_to_ts),
        view_count: row.view_count,
        active,
    }
}

const SHARE_COLUMNS: &str = "id, session_id, scope, created_at, expires_at, revoked_at, view_count";

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ShareRow> {
    Ok(ShareRow {
        id: row.get(0)?,
        session_id: row.get(1)?,
        scope: row.get(2)?,
        created_at: row.get(3)?,
        expires_at: row.get(4)?,
        revoked_at: row.get(5)?,
        view_count: row.get(6)?,
    })
}

fn session_exists(db: &Database, session_id: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![session_id],
        |row| row.get::<_, bool>(0),
    )?)
}

fn web_access_port(db: &Database) -> i64 {
    let value = db
        .get_setting("app")
        .ok()
        .flatten()
        .and_then(|settings| settings.get("webAccess").cloned())
        .and_then(|web_access| web_access.get("port").and_then(|port| port.as_i64()))
        .filter(|port| (1..=65535).contains(port));
    value.unwrap_or(DEFAULT_WEB_ACCESS_PORT)
}

/// Create one share row and return the raw URL once. Only the token hash is
/// stored. `ttlSeconds` omitted/null means no expiry.
pub fn create(
    db: &Database,
    session_id: &str,
    scope: &str,
    ttl_seconds: Option<i64>,
    now: i64,
) -> Result<(ShareRecord, String)> {
    let scope = normalize_scope(scope).ok_or_else(|| {
        anyhow!("INVALID_PARAMS: scope must be transcript, stateTree, or artifact")
    })?;
    if !session_exists(db, session_id)? {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    if let Some(ttl) = ttl_seconds {
        if !(MIN_TTL_SECONDS..=MAX_TTL_SECONDS).contains(&ttl) {
            return Err(anyhow!(
                "INVALID_PARAMS: ttlSeconds must be between {MIN_TTL_SECONDS} and {MAX_TTL_SECONDS}"
            ));
        }
    }
    let bytes = token_bytes()?;
    let token = encode_token(&bytes);
    let hash = token_hash(&token);
    let id = Uuid::new_v4().to_string();
    let expires_at = ttl_seconds.map(|ttl| now.saturating_add(ttl.saturating_mul(1000)));
    db.conn().execute(
        "INSERT INTO shares (id, session_id, scope, token_hash, created_at, expires_at, revoked_at, view_count)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, 0)",
        params![id, session_id, scope, hash, now, expires_at],
    )?;
    let row = ShareRow {
        id: id.clone(),
        session_id: session_id.to_string(),
        scope: scope.to_string(),
        created_at: now,
        expires_at,
        revoked_at: None,
        view_count: 0,
    };
    let url = format!("http://127.0.0.1:{}/share/{}", web_access_port(db), token);
    Ok((row_to_record(row, now), url))
}

pub fn list(db: &Database, session_id: &str, now: i64) -> Result<Vec<ShareRecord>> {
    if !session_exists(db, session_id)? {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    let sql = format!(
        "SELECT {SHARE_COLUMNS} FROM shares WHERE session_id = ?1 ORDER BY created_at DESC, id DESC"
    );
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt
        .query_map(params![session_id], map_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .map(|row| row_to_record(row, now))
        .collect())
}

pub fn revoke(db: &Database, id: &str, now: i64) -> Result<Option<ShareRecord>> {
    let changed = db.conn().execute(
        "UPDATE shares SET revoked_at = COALESCE(revoked_at, ?2) WHERE id = ?1",
        params![id, now],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let sql = format!("SELECT {SHARE_COLUMNS} FROM shares WHERE id = ?1");
    let row = db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![id], map_row)
        .optional()?;
    Ok(row.map(|row| row_to_record(row, now)))
}

pub(crate) fn resolve_row(db: &Database, token: &str, now: i64) -> Result<Option<ShareRow>> {
    if !valid_token_shape(token) {
        return Ok(None);
    }
    let hash = token_hash(token);
    let sql = format!("SELECT {SHARE_COLUMNS} FROM shares WHERE token_hash = ?1");
    let row = db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![hash], map_row)
        .optional()?;
    Ok(row.filter(|row| row_active(row, now)))
}

/// Check a share token without changing counters.
pub fn resolve(db: &Database, token: &str, now: i64) -> Result<Option<ShareRecord>> {
    Ok(resolve_row(db, token, now)?.map(|row| row_to_record(row, now)))
}

/// Record one page view for an active share token and return the updated row.
pub fn visit(db: &Database, token: &str, now: i64) -> Result<Option<ShareRecord>> {
    let Some(row) = resolve_row(db, token, now)? else {
        return Ok(None);
    };
    let changed = db.conn().execute(
        "UPDATE shares SET view_count = view_count + 1
         WHERE id = ?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)",
        params![row.id, now],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    let mut updated = row;
    updated.view_count = updated.view_count.saturating_add(1);
    Ok(Some(row_to_record(updated, now)))
}

#[cfg(test)]
pub fn token_hash_for_test(token: &str) -> String {
    token_hash(token)
}

#[cfg(test)]
mod tests;
