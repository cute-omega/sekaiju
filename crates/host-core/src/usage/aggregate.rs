use anyhow::Result;
use chrono::{Local, TimeZone};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

use super::*;
use crate::db::Database;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub prompt_tokens: Option<i64>,
    pub completion_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    pub reasoning_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
    pub cost_estimate: Option<f64>,
    pub currency: Option<String>,
    pub event_count: usize,
    pub unavailable_event_count: usize,
    pub unpriced_event_count: usize,
    pub usage_unavailable_providers: Vec<String>,
    pub mixed_cost_currencies: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageDayRow {
    pub date: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelRow {
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub usage_unavailable: bool,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRangeResult {
    pub from: i64,
    pub to: i64,
    pub totals: UsageTotals,
    pub by_day: Vec<UsageDayRow>,
    pub by_model: Vec<UsageModelRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageTurnRow {
    pub turn_id: String,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub status: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub prompt_tokens: Option<i64>,
    pub completion_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    pub reasoning_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
    pub cost_estimate: Option<f64>,
    pub currency: Option<String>,
    pub event_count: usize,
    pub usage_available: bool,
    pub usage_unavailable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSessionSummary {
    pub session_id: String,
    pub totals: UsageTotals,
    pub turns: Vec<UsageTurnRow>,
}

#[derive(Debug, Default)]
struct TotalsBuilder {
    prompt: Option<i64>,
    completion: Option<i64>,
    cached: Option<i64>,
    reasoning: Option<i64>,
    event_count: usize,
    unavailable_event_count: usize,
    unpriced_event_count: usize,
    cost_by_currency: BTreeMap<String, f64>,
    unavailable_providers: BTreeSet<String>,
}

fn add_opt(total: &mut Option<i64>, value: Option<i64>) {
    if let Some(value) = value {
        *total = Some(total.unwrap_or(0).saturating_add(value));
    }
}

impl TotalsBuilder {
    fn add(&mut self, row: &UsageEventRow) {
        self.event_count += 1;
        add_opt(&mut self.prompt, row.prompt_tokens);
        add_opt(&mut self.completion, row.completion_tokens);
        add_opt(&mut self.cached, row.cached_tokens);
        add_opt(&mut self.reasoning, row.reasoning_tokens);
        let token_unavailable = row.prompt_tokens.is_none() || row.completion_tokens.is_none();
        if token_unavailable {
            self.unavailable_event_count += 1;
            self.unavailable_providers
                .insert(row.provider_id.clone().unwrap_or_else(|| "unknown".into()));
        }
        match (row.cost_estimate, row.currency.as_deref()) {
            (Some(cost), Some(currency)) if cost.is_finite() && cost >= 0.0 => {
                *self
                    .cost_by_currency
                    .entry(currency.to_string())
                    .or_insert(0.0) += cost;
            }
            _ => {
                self.unpriced_event_count += 1;
            }
        }
    }

    fn finish(self) -> UsageTotals {
        let (cost_estimate, currency, mixed_cost_currencies) = if self.cost_by_currency.len() == 1 {
            let (currency, cost) = self
                .cost_by_currency
                .into_iter()
                .next()
                .expect("one currency entry exists");
            (Some(cost), Some(currency), false)
        } else if self.cost_by_currency.len() > 1 {
            (None, None, true)
        } else {
            (None, None, false)
        };
        let total_tokens = match (self.prompt, self.completion) {
            (Some(prompt), Some(completion)) => Some(
                prompt
                    .saturating_add(completion)
                    .saturating_add(self.cached.unwrap_or(0).max(0)),
            ),
            _ => None,
        };
        UsageTotals {
            prompt_tokens: self.prompt,
            completion_tokens: self.completion,
            cached_tokens: self.cached,
            reasoning_tokens: self.reasoning,
            total_tokens,
            cost_estimate,
            currency,
            event_count: self.event_count,
            unavailable_event_count: self.unavailable_event_count,
            unpriced_event_count: self.unpriced_event_count,
            usage_unavailable_providers: self.unavailable_providers.into_iter().collect(),
            mixed_cost_currencies,
        }
    }
}

fn local_day(ts: i64) -> String {
    Local
        .timestamp_millis_opt(ts)
        .single()
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

/// Aggregate every ledger row whose `ts` lies in the inclusive [from, to]
/// window. No prompt or response content is stored or returned here.
pub fn range_summary(db: &Database, from: i64, to: i64) -> Result<UsageRangeResult> {
    let rows = load_events_since(db, None, from, to)?;
    let mut totals = TotalsBuilder::default();
    let mut by_day: BTreeMap<String, TotalsBuilder> = BTreeMap::new();
    let mut by_model: BTreeMap<(Option<String>, Option<String>), TotalsBuilder> = BTreeMap::new();
    for row in &rows {
        totals.add(row);
        by_day.entry(local_day(row.ts)).or_default().add(row);
        by_model
            .entry((row.provider_id.clone(), row.model_id.clone()))
            .or_default()
            .add(row);
    }
    let by_day = by_day
        .into_iter()
        .map(|(date, builder)| UsageDayRow {
            date,
            totals: builder.finish(),
        })
        .collect();
    let mut by_model: Vec<UsageModelRow> = by_model
        .into_iter()
        .map(|((provider_id, model_id), builder)| {
            let totals = builder.finish();
            UsageModelRow {
                provider_id,
                model_id,
                usage_unavailable: totals.unavailable_event_count > 0,
                totals,
            }
        })
        .collect();
    by_model.sort_by(|left, right| {
        right
            .totals
            .total_tokens
            .unwrap_or(-1)
            .cmp(&left.totals.total_tokens.unwrap_or(-1))
            .then_with(|| {
                right
                    .totals
                    .prompt_tokens
                    .unwrap_or(-1)
                    .cmp(&left.totals.prompt_tokens.unwrap_or(-1))
            })
            .then_with(|| left.provider_id.cmp(&right.provider_id))
            .then_with(|| left.model_id.cmp(&right.model_id))
    });
    Ok(UsageRangeResult {
        from,
        to,
        totals: totals.finish(),
        by_day,
        by_model,
    })
}

/// Local-calendar-day usage. The returned window is [local midnight, next
/// local midnight - 1ms].
pub fn today_summary(db: &Database, now: i64) -> Result<UsageRangeResult> {
    let (from, to) = today_bounds(now);
    range_summary(db, from, to)
}

struct TurnMetaRow {
    id: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    status: String,
    started_at: i64,
    ended_at: Option<i64>,
}

/// Session summary: overall totals plus one row per turn, including turns
/// with no recorded usage (their token/cost fields stay NULL).
pub fn session_summary(db: &Database, session_id: &str) -> Result<Option<UsageSessionSummary>> {
    if crate::sessions::session_summary(db, session_id)?.is_none() {
        return Ok(None);
    }
    let events = load_events_since(db, Some(session_id), i64::MIN, i64::MAX)?;
    let mut total_builder = TotalsBuilder::default();
    let mut events_by_turn: BTreeMap<String, Vec<&UsageEventRow>> = BTreeMap::new();
    for event in &events {
        total_builder.add(event);
        if let Some(turn_id) = event.turn_id.as_deref() {
            events_by_turn
                .entry(turn_id.to_string())
                .or_default()
                .push(event);
        }
    }
    let turns: Vec<TurnMetaRow> = {
        let mut stmt = db.conn().prepare_cached(
            "SELECT id, provider_id, model_id, status, started_at, ended_at
             FROM turns WHERE session_id = ?1
             ORDER BY started_at ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok(TurnMetaRow {
                id: row.get(0)?,
                provider_id: row.get(1)?,
                model_id: row.get(2)?,
                status: row.get(3)?,
                started_at: row.get(4)?,
                ended_at: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };
    let mut turn_rows = Vec::with_capacity(turns.len());
    for turn in turns {
        let turn_events = events_by_turn
            .get(&turn.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut builder = TotalsBuilder::default();
        for event in turn_events {
            builder.add(event);
        }
        let totals = builder.finish();
        let provider_id = turn.provider_id.clone().or_else(|| {
            turn_events
                .iter()
                .find_map(|event| event.provider_id.clone())
        });
        let model_id = turn
            .model_id
            .clone()
            .or_else(|| turn_events.iter().find_map(|event| event.model_id.clone()));
        let duration_ms = turn
            .ended_at
            .map(|ended| ended.saturating_sub(turn.started_at).max(0));
        let usage_available = totals.event_count > 0 && totals.unavailable_event_count == 0;
        let usage_unavailable = totals.unavailable_event_count > 0
            || (totals.event_count == 0 && turn.ended_at.is_some());
        turn_rows.push(UsageTurnRow {
            turn_id: turn.id,
            provider_id,
            model_id,
            status: turn.status,
            started_at: turn.started_at,
            ended_at: turn.ended_at,
            duration_ms,
            prompt_tokens: totals.prompt_tokens,
            completion_tokens: totals.completion_tokens,
            cached_tokens: totals.cached_tokens,
            reasoning_tokens: totals.reasoning_tokens,
            total_tokens: totals.total_tokens,
            cost_estimate: totals.cost_estimate,
            currency: totals.currency,
            event_count: totals.event_count,
            usage_available,
            usage_unavailable,
        });
    }
    Ok(Some(UsageSessionSummary {
        session_id: session_id.to_string(),
        totals: total_builder.finish(),
        turns: turn_rows,
    }))
}
