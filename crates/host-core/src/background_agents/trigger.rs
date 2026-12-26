//! Trigger validation and next-occurrence computation for background agents.

use super::*;

#[derive(Debug, Clone)]
pub(crate) struct ParsedTrigger {
    pub(crate) kind: String,
    pub(crate) spec: Option<String>,
}

fn parse_interval_seconds(spec: &Value) -> Result<u64, BackgroundAgentError> {
    let seconds = match spec {
        Value::Number(number) => number
            .as_u64()
            .ok_or_else(|| invalid("interval trigger spec must be an integer number of seconds"))?,
        Value::String(text) => text
            .trim()
            .parse::<u64>()
            .map_err(|_| invalid("interval trigger spec must be an integer number of seconds"))?,
        _ => return Err(invalid("interval trigger spec must be a number or string")),
    };
    if seconds < MIN_INTERVAL_SECONDS {
        return Err(invalid(format!(
            "interval trigger must be at least {MIN_INTERVAL_SECONDS} seconds"
        )));
    }
    Ok(seconds)
}

pub(crate) fn parse_trigger(value: Option<&Value>) -> Result<ParsedTrigger, BackgroundAgentError> {
    let object = value
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("trigger must be an object with kind and optional spec"))?;
    if let Some(unknown) = object
        .keys()
        .find(|key| !matches!(key.as_str(), "kind" | "spec"))
    {
        return Err(invalid(format!("unknown trigger field `{unknown}`")));
    }
    let kind = object
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("trigger.kind must be manual, interval, or cron"))?;
    let spec = object.get("spec").filter(|value| !value.is_null());
    match kind {
        TRIGGER_MANUAL => {
            if spec.is_some_and(|value| {
                !value.is_null() && !value.as_str().is_some_and(|text| text.trim().is_empty())
            }) {
                return Err(invalid("manual trigger does not accept a spec"));
            }
            Ok(ParsedTrigger {
                kind: TRIGGER_MANUAL.into(),
                spec: None,
            })
        }
        TRIGGER_INTERVAL => {
            let seconds = parse_interval_seconds(
                spec.ok_or_else(|| invalid("interval trigger requires spec seconds"))?,
            )?;
            Ok(ParsedTrigger {
                kind: TRIGGER_INTERVAL.into(),
                spec: Some(seconds.to_string()),
            })
        }
        TRIGGER_CRON => {
            let spec = spec.ok_or_else(|| invalid("cron trigger requires spec"))?;
            let canonical = normalize_cron_spec(spec)?;
            Ok(ParsedTrigger {
                kind: TRIGGER_CRON.into(),
                spec: Some(canonical),
            })
        }
        other => Err(invalid(format!(
            "trigger.kind must be manual, interval, or cron (got {other:?})"
        ))),
    }
}

fn normalize_cron_spec(spec: &Value) -> Result<String, BackgroundAgentError> {
    match spec {
        Value::Object(_) => normalize_cron_object(spec),
        Value::String(text) => {
            let text = text.trim();
            if text.is_empty() {
                return Err(invalid("cron trigger spec must not be empty"));
            }
            if text.starts_with('{') {
                let value: Value = serde_json::from_str(text)
                    .map_err(|error| invalid(format!("invalid cron schedule JSON: {error}")))?;
                if !value.is_object() {
                    return Err(invalid("cron schedule JSON must be an object"));
                }
                normalize_cron_object(&value)
            } else {
                parse_cron_expression(text)?;
                Ok(text.to_string())
            }
        }
        _ => Err(invalid(
            "cron trigger spec must be a cron expression or schedule object",
        )),
    }
}

/// Canonicalize the scheduling object reused from `scheduled::timing`:
/// `{ "cadence": "hourly"|"daily"|"weekly", "hour": 9, "minute": 0, "weekday": 0, ... }`.
fn normalize_cron_object(value: &Value) -> Result<String, BackgroundAgentError> {
    let mut object = value
        .as_object()
        .cloned()
        .ok_or_else(|| invalid("cron schedule must be an object"))?;
    let cadence = match object.remove("cadence") {
        Some(Value::String(cadence))
            if matches!(cadence.as_str(), "hourly" | "daily" | "weekly") =>
        {
            cadence
        }
        Some(Value::Null) | None => {
            if object.contains_key("weekdays") {
                "weekly".to_string()
            } else {
                "daily".to_string()
            }
        }
        Some(_) => {
            return Err(invalid(
                "cron schedule cadence must be hourly, daily, or weekly",
            ))
        }
    };
    for (key, default) in [("hour", 0), ("minute", 0), ("weekday", 0)] {
        object.entry(key.to_string()).or_insert(json!(default));
    }
    let schedule: Schedule = serde_json::from_value(Value::Object(object))
        .map_err(|error| invalid(format!("invalid cron schedule: {error}")))?;
    schedule
        .validate()
        .map_err(|error| invalid(error.to_string()))?;
    Ok(json!({
        "cadence": cadence,
        "schedule": schedule,
    })
    .to_string())
}

#[derive(Debug, Clone)]
struct CronExpression {
    minutes: Vec<u32>,
    hours: Vec<u32>,
    doms: Vec<u32>,
    months: Vec<u32>,
    dows: Vec<u32>,
    dom_restricted: bool,
    dow_restricted: bool,
}

fn parse_cron_field(field: &str, min: u32, max: u32) -> Result<Vec<u32>, BackgroundAgentError> {
    if field.is_empty() {
        return Err(invalid("cron field must not be empty"));
    }
    let mut values = Vec::new();
    for token in field.split(',') {
        if token.is_empty() {
            return Err(invalid("cron field contains an empty list item"));
        }
        let (base, step) = match token.split_once('/') {
            Some((base, step)) => {
                let step: u32 = step
                    .parse()
                    .map_err(|_| invalid("cron step must be a positive integer"))?;
                if step == 0 {
                    return Err(invalid("cron step must be a positive integer"));
                }
                (base, step)
            }
            None => (token, 1),
        };
        let (start, end) = if base == "*" {
            (min, max)
        } else if let Some((left, right)) = base.split_once('-') {
            let start = parse_cron_value(left, min, max)?;
            let end = parse_cron_value(right, min, max)?;
            if start > end {
                return Err(invalid("cron range start must not exceed its end"));
            }
            (start, end)
        } else {
            let value = parse_cron_value(base, min, max)?;
            if step > 1 {
                (value, max)
            } else {
                (value, value)
            }
        };
        let mut current = start;
        while current <= end {
            values.push(current);
            current = current
                .checked_add(step)
                .ok_or_else(|| invalid("cron range overflow"))?;
        }
    }
    values.sort_unstable();
    values.dedup();
    if values.is_empty() {
        return Err(invalid("cron field matched no values"));
    }
    Ok(values)
}

fn parse_cron_value(text: &str, min: u32, max: u32) -> Result<u32, BackgroundAgentError> {
    let value: u32 = text
        .parse()
        .map_err(|_| invalid(format!("invalid cron value {text:?}")))?;
    if value < min || value > max {
        return Err(invalid(format!(
            "cron value {value} must be between {min} and {max}"
        )));
    }
    Ok(value)
}

fn parse_cron_expression(text: &str) -> Result<CronExpression, BackgroundAgentError> {
    let fields: Vec<&str> = text.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(invalid(
            "cron expression must contain five fields (minute hour day month weekday)",
        ));
    }
    let minutes = parse_cron_field(fields[0], 0, 59)?;
    let hours = parse_cron_field(fields[1], 0, 23)?;
    let doms = parse_cron_field(fields[2], 1, 31)?;
    let months = parse_cron_field(fields[3], 1, 12)?;
    let raw_dows = parse_cron_field(fields[4], 0, 7)?;
    let mut dows: Vec<u32> = raw_dows
        .into_iter()
        .map(|day| if day == 7 { 0 } else { day })
        .collect();
    dows.sort_unstable();
    dows.dedup();
    let dom_restricted = doms.len() != 31;
    let dow_restricted = dows.len() != 7;
    Ok(CronExpression {
        minutes,
        hours,
        doms,
        months,
        dows,
        dom_restricted,
        dow_restricted,
    })
}

fn next_cron_expression(expr: &CronExpression, after: i64) -> Option<i64> {
    let current = Local.timestamp_millis_opt(after).single()?;
    let start_date = current.date_naive();
    for day_offset in 0..=366i64 {
        let date = start_date.checked_add_signed(ChronoDuration::days(day_offset))?;
        if !expr.months.contains(&date.month0().checked_add(1)?) {
            continue;
        }
        let dom_match = expr.doms.contains(&date.day());
        let chrono_dow = date.weekday().num_days_from_monday();
        let cron_dow = (chrono_dow + 1) % 7; // Sunday = 0, Monday = 1
        let dow_match = expr.dows.contains(&cron_dow);
        let day_matches = match (expr.dom_restricted, expr.dow_restricted) {
            (true, true) => dom_match || dow_match,
            _ => dom_match && dow_match,
        };
        if !day_matches {
            continue;
        }
        let mut best: Option<i64> = None;
        for hour in &expr.hours {
            for minute in &expr.minutes {
                let Some(naive) = date.and_hms_opt(*hour, *minute, 0) else {
                    continue;
                };
                let local = Local.from_local_datetime(&naive);
                for candidate in [local.earliest(), local.latest()].into_iter().flatten() {
                    let timestamp = candidate.timestamp_millis();
                    if timestamp > after && best.is_none_or(|current| timestamp < current) {
                        best = Some(timestamp);
                    }
                }
            }
        }
        if best.is_some() {
            return best;
        }
    }
    None
}

fn cron_next(spec: &str, after: i64) -> Option<i64> {
    if spec.trim_start().starts_with('{') {
        let value: Value = serde_json::from_str(spec).ok()?;
        let object = value.as_object()?;
        let cadence = object.get("cadence").and_then(Value::as_str)?;
        let schedule: Schedule = serde_json::from_value(object.get("schedule")?.clone()).ok()?;
        schedule.next(cadence, after)
    } else {
        let expr = parse_cron_expression(spec).ok()?;
        next_cron_expression(&expr, after)
    }
}

/// Compute the next run strictly after `after` for a trigger. Manual agents
/// have no scheduled occurrence.
pub fn next_run_at(trigger_kind: &str, trigger_spec: Option<&str>, after: i64) -> Option<i64> {
    match trigger_kind {
        TRIGGER_MANUAL => None,
        TRIGGER_INTERVAL => {
            let seconds: i64 = trigger_spec?.trim().parse().ok()?;
            if seconds < MIN_INTERVAL_SECONDS as i64 {
                return None;
            }
            after.checked_add(seconds.checked_mul(1000)?)
        }
        TRIGGER_CRON => cron_next(trigger_spec?, after),
        _ => None,
    }
}
