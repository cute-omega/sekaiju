//! Per-operation token and cost ledger (schema v34).
//!
//! A usage event row stores only numeric accounting facts and provider/model
//! identifiers: no prompt, response, tool argument, or transcript content is
//! copied here. Token counts remain NULL when a provider did not report usage;
//! cost_estimate is computed only from the user's `usage.pricing` table.

use anyhow::{anyhow, Result};
use chrono::{Local, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::db::{now_ms, Database};

pub const DEFAULT_RETENTION_DAYS: i64 = 90;
pub const MIN_RETENTION_DAYS: i64 = 1;
pub const MAX_RETENTION_DAYS: i64 = 3650;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_PRICE_ENTRIES: usize = 500;

mod aggregate;
#[cfg(test)]
mod tests;

pub use aggregate::{range_summary, session_summary, today_summary, UsageTurnRow};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsagePriceEntry {
    pub provider_id: String,
    pub model_id: String,
    #[serde(default)]
    pub input_per_million: Option<f64>,
    #[serde(default)]
    pub cached_per_million: Option<f64>,
    #[serde(default)]
    pub output_per_million: Option<f64>,
    #[serde(default)]
    pub currency: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UsageSettings {
    pub retention_days: i64,
    pub pricing: Vec<UsagePriceEntry>,
}

impl Default for UsageSettings {
    fn default() -> Self {
        Self {
            retention_days: DEFAULT_RETENTION_DAYS,
            pricing: Vec::new(),
        }
    }
}

pub fn default_settings_value() -> Value {
    json!({
        "retentionDays": DEFAULT_RETENTION_DAYS,
        "pricing": [],
    })
}

fn price_value(entry: &UsagePriceEntry) -> Value {
    json!({
        "providerId": entry.provider_id,
        "modelId": entry.model_id,
        "inputPerMillion": entry.input_per_million,
        "cachedPerMillion": entry.cached_per_million,
        "outputPerMillion": entry.output_per_million,
        "currency": entry.currency,
    })
}

fn parse_price_entry(value: &Value) -> Option<UsagePriceEntry> {
    let object = value.as_object()?;
    let provider_id = object
        .get("providerId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.chars().count() <= 128 && !id.contains('\0'))?
        .to_string();
    let model_id = object
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.chars().count() <= 256 && !id.contains('\0'))?
        .to_string();
    let input = match object.get("inputPerMillion") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => Some(
            number
                .as_f64()
                .filter(|price| price.is_finite() && *price >= 0.0)?,
        ),
        Some(_) => return None,
    };
    let cached = match object.get("cachedPerMillion") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => Some(
            number
                .as_f64()
                .filter(|price| price.is_finite() && *price >= 0.0)?,
        ),
        Some(_) => return None,
    };
    let output = match object.get("outputPerMillion") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => Some(
            number
                .as_f64()
                .filter(|price| price.is_finite() && *price >= 0.0)?,
        ),
        Some(_) => return None,
    };
    let currency = match object.get("currency") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let text = text.trim();
            if text.is_empty() || text.chars().count() > 12 || text.contains('\0') {
                return None;
            }
            Some(text.to_ascii_uppercase())
        }
        Some(_) => return None,
    };
    Some(UsagePriceEntry {
        provider_id,
        model_id,
        input_per_million: input,
        cached_per_million: cached,
        output_per_million: output,
        currency,
    })
}

/// Normalize the `usage` settings section for storage/read. Invalid entries
/// are dropped on read; `validate_settings_section` rejects them on write.
pub fn normalize_settings_section(value: &Value) -> Value {
    let object = value.as_object();
    let retention_days = object
        .and_then(|object| object.get("retentionDays"))
        .and_then(Value::as_i64)
        .filter(|days| (MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(days))
        .unwrap_or(DEFAULT_RETENTION_DAYS);
    let pricing: Vec<Value> = object
        .and_then(|object| object.get("pricing"))
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .take(MAX_PRICE_ENTRIES)
                .filter_map(parse_price_entry)
                .map(|entry| price_value(&entry))
                .collect()
        })
        .unwrap_or_default();
    json!({
        "retentionDays": retention_days,
        "pricing": pricing,
    })
}

pub fn validate_settings_section(value: &Value) -> std::result::Result<(), String> {
    if value.is_null() {
        return Ok(());
    }
    let Some(object) = value.as_object() else {
        return Err("usage must be an object".into());
    };
    if let Some(days) = object.get("retentionDays") {
        if !days.is_null() {
            let valid = days
                .as_i64()
                .is_some_and(|days| (MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&days));
            if !valid {
                return Err(format!(
                    "usage.retentionDays must be an integer between {MIN_RETENTION_DAYS} and {MAX_RETENTION_DAYS}"
                ));
            }
        }
    }
    if let Some(pricing) = object.get("pricing") {
        if pricing.is_null() {
            return Ok(());
        }
        let Some(entries) = pricing.as_array() else {
            return Err("usage.pricing must be an array".into());
        };
        if entries.len() > MAX_PRICE_ENTRIES {
            return Err(format!(
                "usage.pricing accepts at most {MAX_PRICE_ENTRIES} entries"
            ));
        }
        for (index, entry) in entries.iter().enumerate() {
            let Some(entry) = entry.as_object() else {
                return Err(format!("usage.pricing[{index}] must be an object"));
            };
            for (key, max) in [("providerId", 128), ("modelId", 256)] {
                let valid = entry
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_some_and(|text| {
                        !text.is_empty() && text.chars().count() <= max && !text.contains('\0')
                    });
                if !valid {
                    return Err(format!(
                        "usage.pricing[{index}].{key} must be a non-empty string up to {max} characters"
                    ));
                }
            }
            for key in ["inputPerMillion", "cachedPerMillion", "outputPerMillion"] {
                if let Some(price) = entry.get(key) {
                    if !price.is_null() {
                        let valid = price
                            .as_f64()
                            .is_some_and(|price| price.is_finite() && price >= 0.0);
                        if !valid {
                            return Err(format!(
                                "usage.pricing[{index}].{key} must be a non-negative number or null"
                            ));
                        }
                    }
                }
            }
            if let Some(currency) = entry.get("currency") {
                if !currency.is_null() {
                    let valid = currency.as_str().is_some_and(|text| {
                        let text = text.trim();
                        !text.is_empty()
                            && text.chars().count() <= 12
                            && !text.chars().any(|ch| ch.is_control() || ch == '\0')
                    });
                    if !valid {
                        return Err(format!(
                            "usage.pricing[{index}].currency must be a non-empty string up to 12 characters or null"
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn settings_from_value(value: Option<&Value>) -> UsageSettings {
    let Some(object) = value.and_then(Value::as_object) else {
        return UsageSettings::default();
    };
    let retention_days = object
        .get("retentionDays")
        .and_then(Value::as_i64)
        .filter(|days| (MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(days))
        .unwrap_or(DEFAULT_RETENTION_DAYS);
    let pricing = object
        .get("pricing")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .take(MAX_PRICE_ENTRIES)
                .filter_map(parse_price_entry)
                .collect()
        })
        .unwrap_or_default();
    UsageSettings {
        retention_days,
        pricing,
    }
}

pub fn settings(db: &Database) -> UsageSettings {
    let stored: Option<String> = db
        .conn()
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let value = stored.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    settings_from_value(value.as_ref().and_then(|value| value.get("usage")))
}

/// `usage_events` row shape used by aggregation and tests.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct UsageEventRow {
    pub id: String,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub prompt_tokens: Option<i64>,
    pub completion_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    pub reasoning_tokens: Option<i64>,
    pub cost_estimate: Option<f64>,
    pub currency: Option<String>,
    pub ts: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MappedUsage {
    pub prompt_tokens: Option<i64>,
    pub completion_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    pub reasoning_tokens: Option<i64>,
}

impl MappedUsage {
    fn any(&self) -> bool {
        self.prompt_tokens.is_some()
            || self.completion_tokens.is_some()
            || self.cached_tokens.is_some()
            || self.reasoning_tokens.is_some()
    }
}

#[derive(Debug, Clone)]
pub struct UsageReport {
    pub operation_id: Option<String>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub mapped: Option<MappedUsage>,
}

fn token_count(value: &Value, field: &str) -> std::result::Result<Option<i64>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let number = value
        .as_i64()
        .or_else(|| {
            value
                .as_f64()
                .filter(|value| value.is_finite())
                .map(|value| value.round() as i64)
        })
        .ok_or_else(|| format!("{field} must be a non-negative integer"))?;
    if number < 0 {
        return Err(format!("{field} must be a non-negative integer"));
    }
    Ok(Some(number))
}

fn first_token_field(
    object: &Map<String, Value>,
    keys: &[&str],
) -> std::result::Result<Option<i64>, String> {
    for key in keys {
        if let Some(value) = object.get(*key) {
            if value.is_null() {
                continue;
            }
            return token_count(value, key);
        }
    }
    Ok(None)
}

fn nested_token_field(
    object: &Map<String, Value>,
    parent: &str,
    key: &str,
) -> std::result::Result<Option<i64>, String> {
    let Some(parent_value) = object.get(parent) else {
        return Ok(None);
    };
    if parent_value.is_null() {
        return Ok(None);
    }
    let Some(parent_object) = parent_value.as_object() else {
        return Ok(None);
    };
    let Some(value) = parent_object.get(key) else {
        return Ok(None);
    };
    token_count(value, &format!("{parent}.{key}"))
}

fn map_object(object: &Map<String, Value>) -> std::result::Result<MappedUsage, String> {
    let prompt_tokens = first_token_field(
        object,
        &[
            "prompt_tokens",
            "promptTokens",
            "input_tokens",
            "inputTokens",
            "promptTokenCount",
            "input",
        ],
    )?;
    let completion_tokens = first_token_field(
        object,
        &[
            "completion_tokens",
            "completionTokens",
            "output_tokens",
            "outputTokens",
            "candidatesTokenCount",
            "completionTokenCount",
            "output",
        ],
    )?;
    let mut cached_tokens = first_token_field(
        object,
        &[
            "cached_tokens",
            "cachedTokens",
            "cacheReadTokens",
            "cache_read_tokens",
            "cache_read_input_tokens",
            "cachedContentTokenCount",
            "cacheRead",
        ],
    )?;
    if cached_tokens.is_none() {
        cached_tokens = nested_token_field(object, "prompt_tokens_details", "cached_tokens")?.or(
            nested_token_field(object, "input_tokens_details", "cached_tokens")?,
        );
    }
    let mut reasoning_tokens = first_token_field(
        object,
        &[
            "reasoning_tokens",
            "reasoningTokens",
            "thoughtsTokenCount",
            "reasoning",
        ],
    )?;
    if reasoning_tokens.is_none() {
        reasoning_tokens =
            nested_token_field(object, "completion_tokens_details", "reasoning_tokens")?.or(
                nested_token_field(object, "output_tokens_details", "reasoning_tokens")?,
            );
    }
    Ok(MappedUsage {
        prompt_tokens,
        completion_tokens,
        cached_tokens,
        reasoning_tokens,
    })
}

fn string_field(object: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = object.get(*key).and_then(Value::as_str) {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// Parse one normalized or raw provider usage object into ledger reports.
/// Supports `{operations:[...]}`, top-level operation shapes, and common
/// OpenAI/Anthropic/Gemini field names. Invalid token values are rejected.
pub fn parse_usage_reports(
    usage: &Value,
    default_operation_id: &str,
) -> std::result::Result<Vec<UsageReport>, String> {
    let Some(object) = usage.as_object() else {
        return Err("usage must be an object".into());
    };
    if let Some(operations_value) = object.get("operations") {
        let operations = operations_value
            .as_array()
            .ok_or_else(|| "usage.operations must be an array".to_string())?;
        if !operations.is_empty() {
            let mut reports = Vec::with_capacity(operations.len());
            for (index, operation) in operations.iter().enumerate() {
                let operation = operation
                    .as_object()
                    .ok_or_else(|| format!("usage.operations[{index}] must be an object"))?;
                let mapped = map_object(operation)?;
                let operation_id = string_field(operation, &["operationId"])
                    .unwrap_or_else(|| format!("{default_operation_id}:{index}"));
                reports.push(UsageReport {
                    operation_id: Some(operation_id),
                    provider_id: string_field(operation, &["providerId", "provider_id"]),
                    model_id: string_field(operation, &["modelId", "model_id"]),
                    mapped: mapped.any().then_some(mapped),
                });
            }
            return Ok(reports);
        }
    }
    let mapped = map_object(object)?;
    let operation_id =
        string_field(object, &["operationId"]).unwrap_or_else(|| default_operation_id.to_string());
    Ok(vec![UsageReport {
        operation_id: Some(operation_id),
        provider_id: string_field(object, &["providerId", "provider_id"]),
        model_id: string_field(object, &["modelId", "model_id"]),
        mapped: mapped.any().then_some(mapped),
    }])
}

/// True when a usage value already uses the canonical `inputTokens` /
/// `outputTokens` / `totalTokens` shape the legacy turn-history ledger keeps.
pub fn looks_normalized_usage(usage: &Value) -> bool {
    let Some(object) = usage.as_object() else {
        return false;
    };
    if let Some(operations) = object.get("operations").and_then(Value::as_array) {
        if !operations.is_empty() {
            return operations.iter().all(|operation| {
                operation.as_object().is_some_and(|operation| {
                    operation
                        .get("operationId")
                        .and_then(Value::as_str)
                        .is_some()
                        && operation
                            .get("inputTokens")
                            .and_then(Value::as_number)
                            .is_some()
                        && operation
                            .get("outputTokens")
                            .and_then(Value::as_number)
                            .is_some()
                        && operation
                            .get("totalTokens")
                            .and_then(Value::as_number)
                            .is_some()
                })
            });
        }
    }
    object.get("operationId").and_then(Value::as_str).is_some()
        && object
            .get("inputTokens")
            .and_then(Value::as_number)
            .is_some()
        && object
            .get("outputTokens")
            .and_then(Value::as_number)
            .is_some()
        && object
            .get("totalTokens")
            .and_then(Value::as_number)
            .is_some()
}

pub fn calculate_cost(
    settings: &UsageSettings,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    prompt_tokens: Option<i64>,
    completion_tokens: Option<i64>,
    cached_tokens: Option<i64>,
) -> Option<(f64, String)> {
    let prompt_tokens = prompt_tokens?;
    let completion_tokens = completion_tokens?;
    let provider_id = provider_id?.trim();
    let model_id = model_id?.trim();
    let entry = settings
        .pricing
        .iter()
        .find(|entry| entry.provider_id == provider_id && entry.model_id == model_id)?;
    let input_price = entry.input_per_million?;
    let output_price = entry.output_per_million?;
    let currency = entry.currency.as_deref()?.trim();
    if currency.is_empty() {
        return None;
    }
    let cached = cached_tokens.unwrap_or(0).max(0);
    let cached_price = if cached > 0 {
        entry.cached_per_million?
    } else {
        0.0
    };
    let cost = (prompt_tokens.max(0) as f64 / 1_000_000.0) * input_price
        + (completion_tokens.max(0) as f64 / 1_000_000.0) * output_price
        + (cached as f64 / 1_000_000.0) * cached_price;
    if !cost.is_finite() || cost < 0.0 {
        return None;
    }
    Some((cost, currency.to_string()))
}

fn turn_meta(
    conn: &Connection,
    session_id: &str,
    turn_id: &str,
) -> Result<Option<(Option<String>, Option<String>)>> {
    Ok(conn
        .query_row(
            "SELECT provider_id, model_id FROM turns WHERE id = ?1 AND session_id = ?2",
            params![turn_id, session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

fn event_id(session_id: &str, turn_id: &str, operation_id: Option<&str>) -> String {
    match operation_id {
        Some(operation_id) if !operation_id.is_empty() => {
            format!("op:{session_id}:{turn_id}:{operation_id}")
        }
        _ => format!("unavailable:{session_id}:{turn_id}"),
    }
}

#[allow(clippy::too_many_arguments)]
fn upsert_event(
    conn: &Connection,
    id: &str,
    session_id: &str,
    turn_id: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    mapped: &MappedUsage,
    cost: Option<f64>,
    currency: Option<&str>,
    ts: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO usage_events
           (id, session_id, turn_id, provider_id, model_id,
            prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens,
            cost_estimate, currency, ts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(id) DO UPDATE SET
           provider_id = excluded.provider_id,
           model_id = excluded.model_id,
           prompt_tokens = excluded.prompt_tokens,
           completion_tokens = excluded.completion_tokens,
           cached_tokens = excluded.cached_tokens,
           reasoning_tokens = excluded.reasoning_tokens,
           cost_estimate = excluded.cost_estimate,
           currency = excluded.currency,
           ts = excluded.ts",
        params![
            id,
            session_id,
            turn_id,
            provider_id,
            model_id,
            mapped.prompt_tokens,
            mapped.completion_tokens,
            mapped.cached_tokens,
            mapped.reasoning_tokens,
            cost,
            currency,
            ts,
        ],
    )?;
    Ok(())
}

fn record_reports_at(
    db: &Database,
    session_id: &str,
    turn_id: &str,
    reports: &[UsageReport],
    ts: i64,
    apply_trim: bool,
) -> Result<usize> {
    let Some((turn_provider, turn_model)) = turn_meta(db.conn(), session_id, turn_id)? else {
        return Ok(0);
    };
    let settings = settings(db);
    let mut recorded = 0usize;
    for report in reports {
        let provider = report.provider_id.clone().or_else(|| turn_provider.clone());
        let model = report.model_id.clone().or_else(|| turn_model.clone());
        let mapped = report.mapped.clone().unwrap_or_default();
        let (cost, currency) = calculate_cost(
            &settings,
            provider.as_deref(),
            model.as_deref(),
            mapped.prompt_tokens,
            mapped.completion_tokens,
            mapped.cached_tokens,
        )
        .map_or((None, None), |(cost, currency)| {
            (Some(cost), Some(currency))
        });
        let id = event_id(session_id, turn_id, report.operation_id.as_deref());
        upsert_event(
            db.conn(),
            &id,
            session_id,
            turn_id,
            provider.as_deref(),
            model.as_deref(),
            &mapped,
            cost,
            currency.as_deref(),
            ts,
        )?;
        recorded += 1;
    }
    if recorded == 0 {
        let empty = MappedUsage::default();
        let id = event_id(session_id, turn_id, None);
        upsert_event(
            db.conn(),
            &id,
            session_id,
            turn_id,
            turn_provider.as_deref(),
            turn_model.as_deref(),
            &empty,
            None,
            None,
            ts,
        )?;
        recorded = 1;
    }
    if recorded > 0 && !reports.is_empty() {
        let marker = event_id(session_id, turn_id, None);
        db.conn()
            .execute("DELETE FROM usage_events WHERE id = ?1", params![marker])?;
    }
    if apply_trim {
        trim_retention_at(db.conn(), &settings, ts)?;
    }
    Ok(recorded)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageRecordOutcome {
    pub recorded: bool,
    pub event_count: usize,
    pub usage_unavailable: bool,
}

fn record_usage_at(
    db: &Database,
    session_id: &str,
    turn_id: &str,
    usage: Option<&Value>,
    ts: i64,
    apply_trim: bool,
) -> Result<UsageRecordOutcome> {
    let Some(_) = turn_meta(db.conn(), session_id, turn_id)? else {
        return Ok(UsageRecordOutcome {
            recorded: false,
            event_count: 0,
            usage_unavailable: false,
        });
    };
    let default_operation_id = format!("turn:{session_id}:{turn_id}");
    let reports = match usage {
        None => Vec::new(),
        Some(value) if value.is_null() => Vec::new(),
        Some(value) => parse_usage_reports(value, &default_operation_id)
            .map_err(|error| anyhow!("INVALID_USAGE: {error}"))?,
    };
    let event_count = record_reports_at(db, session_id, turn_id, &reports, ts, apply_trim)?;
    let unavailable = reports.is_empty() || reports.iter().all(|report| report.mapped.is_none());
    Ok(UsageRecordOutcome {
        recorded: event_count > 0,
        event_count,
        usage_unavailable: unavailable,
    })
}

/// Record one model usage report into `usage_events`. A missing or null usage
/// value records a single NULL-token row with the provider/model marker.
pub fn record_usage_event(
    db: &Database,
    session_id: &str,
    turn_id: &str,
    usage: Option<&Value>,
) -> Result<UsageRecordOutcome> {
    record_usage_at(db, session_id, turn_id, usage, now_ms(), true)
}

/// Record the unavailable-usage marker for a terminal turn when no ledger row
/// exists for it yet. Late usage reports replace the marker.
pub fn record_unavailable_if_missing(
    db: &Database,
    session_id: &str,
    turn_id: &str,
) -> Result<bool> {
    let Some((provider, model)) = turn_meta(db.conn(), session_id, turn_id)? else {
        return Ok(false);
    };
    if provider.is_none() && model.is_none() {
        return Ok(false);
    }
    let exists: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM usage_events
                       WHERE session_id = ?1 AND turn_id = ?2)",
        params![session_id, turn_id],
        |row| row.get(0),
    )?;
    if exists {
        return Ok(false);
    }
    let outcome = record_usage_at(db, session_id, turn_id, None, now_ms(), true)?;
    Ok(outcome.recorded)
}

/// Canonicalize one normalized turn usage value so existing turn-history
/// readers keep seeing `inputTokens` / `outputTokens` after a provider-shaped
/// report. Returns None when the report is partial and cannot satisfy the
/// legacy turn usage shape.
pub fn canonicalize_for_turn(usage: &Value, default_operation_id: &str) -> Option<Value> {
    let reports = parse_usage_reports(usage, default_operation_id).ok()?;
    if reports.is_empty() {
        return None;
    }
    let mut operations = Vec::with_capacity(reports.len());
    for report in &reports {
        let mapped = report.mapped.as_ref()?;
        let input = mapped.prompt_tokens?;
        let output = mapped.completion_tokens?;
        let operation_id = report.operation_id.as_deref()?;
        let cached = mapped.cached_tokens.unwrap_or(0);
        let total = input.saturating_add(output).saturating_add(cached);
        let mut operation = Map::new();
        operation.insert("operationId".into(), json!(operation_id));
        operation.insert("inputTokens".into(), json!(input));
        operation.insert("outputTokens".into(), json!(output));
        operation.insert("totalTokens".into(), json!(total));
        if let Some(cached) = mapped.cached_tokens {
            operation.insert("cacheReadTokens".into(), json!(cached));
        }
        if let Some(reasoning) = mapped.reasoning_tokens {
            operation.insert("reasoningTokens".into(), json!(reasoning));
        }
        if let Some(provider) = report.provider_id.as_ref() {
            operation.insert("providerId".into(), json!(provider));
        }
        if let Some(model) = report.model_id.as_ref() {
            operation.insert("modelId".into(), json!(model));
        }
        operations.push(Value::Object(operation));
    }
    if operations.len() == 1 && !usage.get("operations").is_some_and(Value::is_array) {
        return operations.pop();
    }
    Some(json!({ "operations": operations }))
}

fn trim_retention_at(conn: &Connection, settings: &UsageSettings, now: i64) -> Result<usize> {
    let cutoff = now.saturating_sub(settings.retention_days.saturating_mul(DAY_MS));
    let removed = conn.execute("DELETE FROM usage_events WHERE ts < ?1", params![cutoff])?;
    Ok(removed)
}

/// Trim usage rows older than the current `usage.retentionDays` window.
pub fn trim_expired(db: &Database, now: i64) -> Result<usize> {
    let settings = settings(db);
    trim_retention_at(db.conn(), &settings, now)
}

pub(crate) fn load_events_since(
    db: &Database,
    session_id: Option<&str>,
    from: i64,
    to: i64,
) -> Result<Vec<UsageEventRow>> {
    let mut sql = String::from(
        "SELECT id, session_id, turn_id, provider_id, model_id,
                prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens,
                cost_estimate, currency, ts
         FROM usage_events
         WHERE ts >= ?1 AND ts <= ?2",
    );
    if session_id.is_some() {
        sql.push_str(" AND session_id = ?3");
    }
    sql.push_str(" ORDER BY ts ASC, id ASC");
    let mut stmt = db.conn().prepare(&sql)?;
    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<UsageEventRow> {
        Ok(UsageEventRow {
            id: row.get(0)?,
            session_id: row.get(1)?,
            turn_id: row.get(2)?,
            provider_id: row.get(3)?,
            model_id: row.get(4)?,
            prompt_tokens: row.get(5)?,
            completion_tokens: row.get(6)?,
            cached_tokens: row.get(7)?,
            reasoning_tokens: row.get(8)?,
            cost_estimate: row.get(9)?,
            currency: row.get(10)?,
            ts: row.get(11)?,
        })
    };
    let rows = if let Some(session_id) = session_id {
        stmt.query_map(params![from, to, session_id], map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        stmt.query_map(params![from, to], map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    Ok(rows)
}

fn local_day_bounds(now: i64) -> (i64, i64) {
    let local = Local
        .timestamp_millis_opt(now)
        .single()
        .unwrap_or_else(Local::now);
    let start_date = local.date_naive();
    let start = Local
        .from_local_datetime(&start_date.and_hms_opt(0, 0, 0).unwrap())
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(now);
    let next = start_date
        .succ_opt()
        .and_then(|date| {
            Local
                .from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
                .earliest()
        })
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(start.saturating_add(DAY_MS));
    (start, next.saturating_sub(1))
}

pub(crate) fn today_bounds(now: i64) -> (i64, i64) {
    local_day_bounds(now)
}
