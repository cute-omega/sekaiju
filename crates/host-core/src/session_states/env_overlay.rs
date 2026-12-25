//! Per-session environment overlays owned by state resource providers.
//!
//! Values are applied to Bash child processes after the inherited host
//! environment and host-injected variables. A `None` value means explicitly
//! removing the variable from the child environment.

use std::collections::HashSet;

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::now_ms;

pub(crate) const MAX_ENV_OVERLAY_ENTRIES: usize = 128;
pub(crate) const MAX_ENV_OVERLAY_VALUE_BYTES: usize = 8192;

const FORBIDDEN_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
    "SHELL",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "BASH_ENV",
    "ENV",
    "PS4",
    "PROMPT_COMMAND",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "RUBYOPT",
    "PERL5OPT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
];

/// One overlay row; `value: None` means explicitly delete the variable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvOverlayEntry {
    pub name: String,
    pub value: Option<String>,
}

/// Current overlay entries grouped for one provider in one session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEnvOverlay {
    pub provider_key: String,
    pub plugin_id: String,
    pub provider_id: String,
    pub entries: Vec<EnvOverlayEntry>,
}

pub(crate) fn is_valid_env_name(name: &str) -> bool {
    let mut chars = name.bytes();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    chars.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

pub(crate) fn is_forbidden_env_key(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper.starts_with("PI_") || FORBIDDEN_ENV_KEYS.contains(&upper.as_str())
}

/// Validate one whole replacement set. Errors are plain messages; RPC callers
/// wrap them in the existing `PLUGIN_INVALID` error style.
pub(crate) fn validate_env_overlay_entries(
    entries: &[EnvOverlayEntry],
) -> std::result::Result<(), String> {
    if entries.len() > MAX_ENV_OVERLAY_ENTRIES {
        return Err(format!(
            "environment overlay allows at most {MAX_ENV_OVERLAY_ENTRIES} entries"
        ));
    }
    let mut seen: HashSet<&str> = HashSet::with_capacity(entries.len());
    for entry in entries {
        if !is_valid_env_name(&entry.name) {
            return Err(format!(
                "environment variable name is invalid: {}",
                entry.name
            ));
        }
        if is_forbidden_env_key(&entry.name) {
            return Err(format!("environment variable is forbidden: {}", entry.name));
        }
        if let Some(value) = entry.value.as_deref() {
            if value.len() > MAX_ENV_OVERLAY_VALUE_BYTES {
                return Err(format!(
                    "environment variable {} value exceeds {MAX_ENV_OVERLAY_VALUE_BYTES} bytes",
                    entry.name
                ));
            }
        }
        if !seen.insert(entry.name.as_str()) {
            return Err(format!(
                "duplicate environment variable name: {}",
                entry.name
            ));
        }
    }
    Ok(())
}

pub(crate) fn parse_env_overlay_entries(
    value: &Value,
    label: &str,
) -> std::result::Result<Vec<EnvOverlayEntry>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| format!("{label} must be an array"))?;
    let mut entries = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let object = item
            .as_object()
            .ok_or_else(|| format!("{label}[{index}] must be an object"))?;
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{label}[{index}].name must be a string"))?
            .to_string();
        let value = match object.get("value") {
            Some(Value::Null) => None,
            Some(Value::String(text)) => Some(text.clone()),
            _ => return Err(format!("{label}[{index}].value must be a string or null")),
        };
        entries.push(EnvOverlayEntry { name, value });
    }
    validate_env_overlay_entries(&entries)?;
    Ok(entries)
}

fn write_provider_entries(
    conn: &Connection,
    session_id: &str,
    provider_key: &str,
    entries: &[EnvOverlayEntry],
    now: i64,
) -> Result<()> {
    conn.execute(
        "DELETE FROM session_state_env_overlays
         WHERE session_id = ?1 AND provider_key = ?2",
        params![session_id, provider_key],
    )?;
    if entries.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare_cached(
        "INSERT INTO session_state_env_overlays
            (session_id, provider_key, name, value, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    for entry in entries {
        stmt.execute(params![
            session_id,
            provider_key,
            entry.name,
            entry.value,
            now
        ])?;
    }
    Ok(())
}

/// Replace one provider's overlay entries in a single delete+insert transaction.
pub(crate) fn replace_provider_env_overlay(
    conn: &Connection,
    session_id: &str,
    provider_key: &str,
    entries: &[EnvOverlayEntry],
) -> Result<()> {
    validate_env_overlay_entries(entries).map_err(|message| anyhow!(message))?;
    let tx = conn.unchecked_transaction()?;
    write_provider_entries(&tx, session_id, provider_key, entries, now_ms())?;
    tx.commit()?;
    Ok(())
}

/// Replace several providers' overlays atomically in one transaction.
pub(crate) fn replace_provider_env_overlays(
    conn: &Connection,
    session_id: &str,
    replacements: &[(String, Vec<EnvOverlayEntry>)],
) -> Result<()> {
    if replacements.is_empty() {
        return Ok(());
    }
    for (_, entries) in replacements {
        validate_env_overlay_entries(entries).map_err(|message| anyhow!(message))?;
    }
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    for (provider_key, entries) in replacements {
        write_provider_entries(&tx, session_id, provider_key, entries, now)?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn provider_env_overlay(
    conn: &Connection,
    session_id: &str,
    provider_key: &str,
) -> Result<Vec<EnvOverlayEntry>> {
    let mut stmt = conn.prepare_cached(
        "SELECT name, value FROM session_state_env_overlays
         WHERE session_id = ?1 AND provider_key = ?2
         ORDER BY name",
    )?;
    let rows = stmt.query_map(params![session_id, provider_key], |row| {
        Ok(EnvOverlayEntry {
            name: row.get(0)?,
            value: row.get(1)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Flat overlay entries in application order: provider key, then variable name.
pub(crate) fn session_env_overlay(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<(String, Option<String>)>> {
    let mut stmt = conn.prepare_cached(
        "SELECT name, value FROM session_state_env_overlays
         WHERE session_id = ?1
         ORDER BY provider_key, name",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn split_provider_key(key: &str) -> Option<(String, String)> {
    let rest = key.strip_prefix("plugin:")?;
    let (plugin_id, provider_id) = rest.rsplit_once(':')?;
    if plugin_id.is_empty() || provider_id.is_empty() {
        return None;
    }
    Some((plugin_id.to_string(), provider_id.to_string()))
}

pub(crate) fn session_env_overlays_by_provider(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<ProviderEnvOverlay>> {
    let mut stmt = conn.prepare_cached(
        "SELECT provider_key, name, value FROM session_state_env_overlays
         WHERE session_id = ?1
         ORDER BY provider_key, name",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            EnvOverlayEntry {
                name: row.get(1)?,
                value: row.get(2)?,
            },
        ))
    })?;
    let mut out: Vec<ProviderEnvOverlay> = Vec::new();
    for row in rows {
        let (provider_key, entry) = row?;
        if out
            .last()
            .is_none_or(|current| current.provider_key != provider_key)
        {
            let (plugin_id, provider_id) = split_provider_key(&provider_key).unwrap_or_default();
            out.push(ProviderEnvOverlay {
                provider_key: provider_key.clone(),
                plugin_id,
                provider_id,
                entries: Vec::new(),
            });
        }
        out.last_mut().expect("group exists").entries.push(entry);
    }
    Ok(out)
}

/// Copy all overlay rows from a source session to a forked session.
pub(crate) fn copy_session_env_overlays(
    conn: &Connection,
    source_session_id: &str,
    target_session_id: &str,
    now: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO session_state_env_overlays
            (session_id, provider_key, name, value, updated_at)
         SELECT ?1, provider_key, name, value, ?2
         FROM session_state_env_overlays
         WHERE session_id = ?3",
        params![target_session_id, now, source_session_id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use crate::sessions;

    fn setup() -> (tempfile::TempDir, Database, String) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let session =
            sessions::create_session(&db, Some("overlay".into()), None, None, None, None).unwrap();
        (dir, db, session.id)
    }

    fn entry(name: &str, value: Option<&str>) -> EnvOverlayEntry {
        EnvOverlayEntry {
            name: name.to_string(),
            value: value.map(str::to_string),
        }
    }

    #[test]
    fn overlay_replace_preserves_null_and_clears_old_rows() {
        let (_dir, db, session_id) = setup();
        let key = "plugin:demo.env:env";
        replace_provider_env_overlay(
            db.conn(),
            &session_id,
            key,
            &[entry("APP_MODE", Some("dev")), entry("OLD_ONLY", None)],
        )
        .unwrap();
        assert_eq!(
            provider_env_overlay(db.conn(), &session_id, key).unwrap(),
            vec![entry("APP_MODE", Some("dev")), entry("OLD_ONLY", None)]
        );
        assert_eq!(
            session_env_overlay(db.conn(), &session_id).unwrap(),
            vec![
                ("APP_MODE".to_string(), Some("dev".to_string())),
                ("OLD_ONLY".to_string(), None)
            ]
        );
        let grouped = session_env_overlays_by_provider(db.conn(), &session_id).unwrap();
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].plugin_id, "demo.env");
        assert_eq!(grouped[0].provider_id, "env");

        // Providers apply in lexicographic provider_key order, then name order.
        replace_provider_env_overlay(
            db.conn(),
            &session_id,
            "plugin:z.plugin:env",
            &[entry("APP_MODE", Some("z"))],
        )
        .unwrap();
        replace_provider_env_overlay(
            db.conn(),
            &session_id,
            "plugin:a.plugin:env",
            &[entry("APP_MODE", Some("a")), entry("A_ONLY", Some("1"))],
        )
        .unwrap();
        assert_eq!(
            session_env_overlay(db.conn(), &session_id).unwrap(),
            vec![
                ("APP_MODE".to_string(), Some("a".to_string())),
                ("A_ONLY".to_string(), Some("1".to_string())),
                ("APP_MODE".to_string(), Some("dev".to_string())),
                ("OLD_ONLY".to_string(), None),
                ("APP_MODE".to_string(), Some("z".to_string()))
            ]
        );
        replace_provider_env_overlay(db.conn(), &session_id, "plugin:z.plugin:env", &[]).unwrap();
        replace_provider_env_overlay(db.conn(), &session_id, "plugin:a.plugin:env", &[]).unwrap();

        replace_provider_env_overlay(db.conn(), &session_id, key, &[entry("NEW_ONLY", Some("1"))])
            .unwrap();
        assert_eq!(
            provider_env_overlay(db.conn(), &session_id, key).unwrap(),
            vec![entry("NEW_ONLY", Some("1"))]
        );
        replace_provider_env_overlay(db.conn(), &session_id, key, &[]).unwrap();
        assert!(provider_env_overlay(db.conn(), &session_id, key)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn overlay_rejects_bounds_invalid_names_and_forbidden_keys() {
        let too_many: Vec<EnvOverlayEntry> = (0..=MAX_ENV_OVERLAY_ENTRIES)
            .map(|index| entry(&format!("VAR_{index}"), Some("x")))
            .collect();
        assert!(validate_env_overlay_entries(&too_many)
            .unwrap_err()
            .contains("at most 128"));
        assert!(validate_env_overlay_entries(&[entry("1BAD", Some("x"))]).is_err());
        assert!(validate_env_overlay_entries(&[entry("BAD-NAME", Some("x"))]).is_err());
        assert!(validate_env_overlay_entries(&[entry("", Some("x"))]).is_err());
        assert!(
            validate_env_overlay_entries(&[entry("DUP", Some("a")), entry("DUP", Some("b"))])
                .unwrap_err()
                .contains("duplicate")
        );
        let max = "x".repeat(MAX_ENV_OVERLAY_VALUE_BYTES);
        assert!(validate_env_overlay_entries(&[entry("MAX_OK", Some(&max))]).is_ok());
        let over = "x".repeat(MAX_ENV_OVERLAY_VALUE_BYTES + 1);
        assert!(
            validate_env_overlay_entries(&[entry("TOO_BIG", Some(&over))])
                .unwrap_err()
                .contains("8192")
        );

        for forbidden in [
            "PATH",
            "path",
            "SystemRoot",
            "HOME",
            "BASH_ENV",
            "GIT_CONFIG_COUNT",
            "PI_SCRATCH_DIR",
            "pi_custom",
            "Node_Options",
        ] {
            let error = validate_env_overlay_entries(&[entry(forbidden, Some("x"))])
                .expect_err("forbidden key must be rejected");
            assert!(error.contains("forbidden"), "{forbidden}: {error}");
        }
        assert!(validate_env_overlay_entries(&[entry("SAFE_KEY_1", None)]).is_ok());
    }

    #[test]
    fn overlay_storage_rejects_forbidden_keys_without_mutating_rows() {
        let (_dir, db, session_id) = setup();
        let key = "plugin:demo.env:env";
        replace_provider_env_overlay(db.conn(), &session_id, key, &[entry("SAFE_A", Some("1"))])
            .unwrap();
        let error = replace_provider_env_overlay(
            db.conn(),
            &session_id,
            key,
            &[entry("PATH", Some("evil"))],
        )
        .unwrap_err();
        assert!(error.to_string().contains("forbidden"), "{error}");
        assert_eq!(
            provider_env_overlay(db.conn(), &session_id, key).unwrap(),
            vec![entry("SAFE_A", Some("1"))]
        );
    }

    #[test]
    fn overlay_copy_moves_rows_to_forked_session_only() {
        let (_dir, db, session_id) = setup();
        let other =
            sessions::create_session(&db, Some("fork".into()), None, None, None, None).unwrap();
        let key = "plugin:demo.env:env";
        replace_provider_env_overlay(db.conn(), &session_id, key, &[entry("COPY_ME", Some("v"))])
            .unwrap();
        copy_session_env_overlays(db.conn(), &session_id, &other.id, 1).unwrap();
        assert_eq!(
            provider_env_overlay(db.conn(), &other.id, key).unwrap(),
            vec![entry("COPY_ME", Some("v"))]
        );
        assert_eq!(
            provider_env_overlay(db.conn(), &session_id, key).unwrap(),
            vec![entry("COPY_ME", Some("v"))]
        );
    }
}
