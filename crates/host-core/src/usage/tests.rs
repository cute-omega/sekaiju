use super::*;
use crate::db::Database;
use crate::sessions;
use serde_json::Value;

fn open_db() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (dir, db)
}

fn new_session(db: &Database) -> String {
    sessions::create_session(
        db,
        Some("Usage".into()),
        Some("agent".into()),
        None,
        None,
        None,
    )
    .unwrap()
    .id
}

fn set_app_setting(db: &Database, value: Value) {
    db.set_setting("app", &value).unwrap();
}

fn event_rows(db: &Database, session_id: &str) -> Vec<UsageEventRow> {
    load_events_since(db, Some(session_id), i64::MIN, i64::MAX).unwrap()
}

#[test]
fn maps_provider_usage_shapes_and_keeps_missing_usage_null() {
    let (_dir, db) = open_db();
    let session_id = new_session(&db);

    // OpenAI-compatible chat usage with nested cached/reasoning details.
    let turn_openai =
        sessions::begin_turn(&db, &session_id, Some("openai"), Some("gpt-x")).unwrap();
    let outcome = record_usage_event(
        &db,
        &session_id,
        &turn_openai,
        Some(&json!({
            "operationId": "openai-1",
            "prompt_tokens": 100,
            "completion_tokens": 20,
            "prompt_tokens_details": { "cached_tokens": 30 },
            "completion_tokens_details": { "reasoning_tokens": 5 }
        })),
    )
    .unwrap();
    assert!(outcome.recorded);
    let row = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.ends_with(":openai-1"))
        .unwrap();
    assert_eq!(row.provider_id.as_deref(), Some("openai"));
    assert_eq!(row.model_id.as_deref(), Some("gpt-x"));
    assert_eq!(row.prompt_tokens, Some(100));
    assert_eq!(row.completion_tokens, Some(20));
    assert_eq!(row.cached_tokens, Some(30));
    assert_eq!(row.reasoning_tokens, Some(5));
    assert!(row.cost_estimate.is_none());
    assert!(row.currency.is_none());
    sessions::end_turn(&db, &turn_openai, "completed", None, None, false).unwrap();

    // Anthropic-style names and cache read field.
    let turn_anthropic =
        sessions::begin_turn(&db, &session_id, Some("anthropic"), Some("claude-x")).unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn_anthropic,
        Some(&json!({
            "input_tokens": 50,
            "output_tokens": 10,
            "cache_read_input_tokens": 7
        })),
    )
    .unwrap();
    let anthropic = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_anthropic))
        .unwrap();
    assert_eq!(anthropic.prompt_tokens, Some(50));
    assert_eq!(anthropic.completion_tokens, Some(10));
    assert_eq!(anthropic.cached_tokens, Some(7));
    sessions::end_turn(&db, &turn_anthropic, "completed", None, None, false).unwrap();

    // Gemini usage metadata names.
    let turn_gemini =
        sessions::begin_turn(&db, &session_id, Some("google"), Some("gemini-x")).unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn_gemini,
        Some(&json!({
            "promptTokenCount": 200,
            "candidatesTokenCount": 30,
            "cachedContentTokenCount": 10,
            "thoughtsTokenCount": 4
        })),
    )
    .unwrap();
    let gemini = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_gemini))
        .unwrap();
    assert_eq!(gemini.prompt_tokens, Some(200));
    assert_eq!(gemini.completion_tokens, Some(30));
    assert_eq!(gemini.cached_tokens, Some(10));
    assert_eq!(gemini.reasoning_tokens, Some(4));
    sessions::end_turn(&db, &turn_gemini, "completed", None, None, false).unwrap();

    // Provider with no usage: NULL token fields plus an unavailable marker.
    let turn_missing =
        sessions::begin_turn(&db, &session_id, Some("silent"), Some("silent-model")).unwrap();
    let unavailable = record_usage_event(&db, &session_id, &turn_missing, None).unwrap();
    assert!(unavailable.recorded);
    assert!(unavailable.usage_unavailable);
    let missing = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_missing))
        .unwrap();
    assert_eq!(
        missing.id,
        format!("unavailable:{session_id}:{turn_missing}")
    );
    assert_eq!(missing.provider_id.as_deref(), Some("silent"));
    assert_eq!(missing.prompt_tokens, None);
    assert_eq!(missing.completion_tokens, None);
    assert_eq!(missing.cached_tokens, None);
    assert_eq!(missing.reasoning_tokens, None);
    assert_eq!(missing.cost_estimate, None);
    sessions::end_turn(&db, &turn_missing, "completed", None, None, false).unwrap();

    // Partial report keeps the missing fields NULL, never inventing zeros.
    let turn_partial =
        sessions::begin_turn(&db, &session_id, Some("partial"), Some("partial-model")).unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn_partial,
        Some(&json!({ "prompt_tokens": 11 })),
    )
    .unwrap();
    let partial = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_partial))
        .unwrap();
    assert_eq!(partial.prompt_tokens, Some(11));
    assert_eq!(partial.completion_tokens, None);
    sessions::end_turn(&db, &turn_partial, "completed", None, None, false).unwrap();

    let summary = session_summary(&db, &session_id).unwrap().unwrap();
    assert!(summary
        .totals
        .usage_unavailable_providers
        .contains(&"silent".to_string()));
    assert!(summary
        .totals
        .usage_unavailable_providers
        .contains(&"partial".to_string()));
    assert!(summary.totals.unavailable_event_count >= 2);
    let missing_turn = summary
        .turns
        .iter()
        .find(|turn| turn.turn_id == turn_missing)
        .unwrap();
    assert!(!missing_turn.usage_available);
    assert!(missing_turn.usage_unavailable);
    assert_eq!(missing_turn.total_tokens, None);
}

#[test]
fn normalized_usage_records_ledger_and_turn_history_together() {
    let (_dir, db) = open_db();
    let session_id = new_session(&db);
    let turn = sessions::begin_turn(&db, &session_id, Some("prov"), Some("model")).unwrap();
    let usage = json!({
        "operationId": "req-1",
        "inputTokens": 1_000,
        "outputTokens": 200,
        "cacheReadTokens": 100,
        "totalTokens": 1_300
    });
    assert!(sessions::record_usage(&db, &session_id, &turn, &usage).unwrap());
    // Replaying the same operation is idempotent, not a second bill.
    assert!(sessions::record_usage(&db, &session_id, &turn, &usage).unwrap());
    let rows = event_rows(&db, &session_id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, format!("op:{session_id}:{turn}:req-1"));
    assert_eq!(rows[0].prompt_tokens, Some(1_000));
    assert_eq!(rows[0].completion_tokens, Some(200));
    assert_eq!(rows[0].cached_tokens, Some(100));
    let summary = session_summary(&db, &session_id).unwrap().unwrap();
    assert_eq!(summary.totals.prompt_tokens, Some(1_000));
    assert_eq!(summary.totals.total_tokens, Some(1_300));
}

#[test]
fn cost_uses_price_table_cache_price_and_returns_null_without_a_price() {
    let (_dir, db) = open_db();
    let session_id = new_session(&db);
    set_app_setting(
        &db,
        json!({
            "usage": {
                "retentionDays": 90,
                "pricing": [
                    {
                        "providerId": "priced",
                        "modelId": "model-a",
                        "inputPerMillion": 10.0,
                        "cachedPerMillion": 2.0,
                        "outputPerMillion": 30.0,
                        "currency": "usd"
                    },
                    {
                        "providerId": "priced",
                        "modelId": "no-cache-price",
                        "inputPerMillion": 10.0,
                        "cachedPerMillion": null,
                        "outputPerMillion": 30.0,
                        "currency": "USD"
                    },
                    {
                        "providerId": "priced",
                        "modelId": "zero-cache",
                        "inputPerMillion": 10.0,
                        "cachedPerMillion": null,
                        "outputPerMillion": 30.0,
                        "currency": "USD"
                    }
                ]
            }
        }),
    );
    let turn = sessions::begin_turn(&db, &session_id, Some("priced"), Some("model-a")).unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn,
        Some(&json!({ "prompt_tokens": 1_000, "completion_tokens": 500, "cached_tokens": 200 })),
    )
    .unwrap();
    let row = event_rows(&db, &session_id).pop().unwrap();
    let cost = row.cost_estimate.expect("priced usage has a cost");
    assert!((cost - 0.0254).abs() < 1e-12, "cost was {cost}");
    assert_eq!(row.currency.as_deref(), Some("USD"));
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();

    // Unknown model: cost and currency stay NULL, tokens still recorded.
    let turn_unknown = sessions::begin_turn(
        &db,
        &session_id,
        Some("unknown-provider"),
        Some("unknown-model"),
    )
    .unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn_unknown,
        Some(&json!({ "prompt_tokens": 1_000, "completion_tokens": 500 })),
    )
    .unwrap();
    let unknown = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_unknown))
        .unwrap();
    assert_eq!(unknown.prompt_tokens, Some(1_000));
    assert_eq!(unknown.cost_estimate, None);
    assert_eq!(unknown.currency, None);
    sessions::end_turn(&db, &turn_unknown, "completed", None, None, false).unwrap();

    // Cached tokens without a cache price cannot be priced honestly.
    let turn_no_cache =
        sessions::begin_turn(&db, &session_id, Some("priced"), Some("no-cache-price")).unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn_no_cache,
        Some(&json!({ "prompt_tokens": 100, "completion_tokens": 10, "cached_tokens": 5 })),
    )
    .unwrap();
    let no_cache = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_no_cache))
        .unwrap();
    assert_eq!(no_cache.cost_estimate, None);
    assert_eq!(no_cache.currency, None);
    sessions::end_turn(&db, &turn_no_cache, "completed", None, None, false).unwrap();

    // With zero cached tokens the cache price is not needed.
    let turn_zero_cache =
        sessions::begin_turn(&db, &session_id, Some("priced"), Some("zero-cache")).unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn_zero_cache,
        Some(&json!({ "prompt_tokens": 1_000, "completion_tokens": 500 })),
    )
    .unwrap();
    let zero_cache = event_rows(&db, &session_id)
        .into_iter()
        .find(|row| row.id.contains(&turn_zero_cache))
        .unwrap();
    assert!((zero_cache.cost_estimate.unwrap() - 0.025).abs() < 1e-12);
    assert_eq!(zero_cache.currency.as_deref(), Some("USD"));

    // Known-cost rows still contribute an estimate; unpriced rows are counted
    // separately and never presented as free usage.
    let summary = session_summary(&db, &session_id).unwrap().unwrap();
    assert_eq!(summary.totals.prompt_tokens, Some(3_100));
    assert_eq!(summary.totals.completion_tokens, Some(1_510));
    let known_cost = summary.totals.cost_estimate.unwrap();
    assert!((known_cost - 0.0504).abs() < 1e-12);
    assert_eq!(summary.totals.currency.as_deref(), Some("USD"));
    assert_eq!(summary.totals.unpriced_event_count, 2);
}

#[test]
fn aggregates_session_turns_range_by_day_and_today() {
    let (_dir, db) = open_db();
    let now = crate::db::now_ms();
    let (day_start, day_end) = today_bounds(now);
    assert!(day_start <= now && now <= day_end);
    let yesterday_ts = day_start.saturating_sub(1_000);
    let session_id = new_session(&db);
    set_app_setting(
        &db,
        json!({
            "usage": {
                "retentionDays": 90,
                "pricing": [{
                    "providerId": "p",
                    "modelId": "m1",
                    "inputPerMillion": 5.0,
                    "cachedPerMillion": 1.0,
                    "outputPerMillion": 10.0,
                    "currency": "USD"
                }]
            }
        }),
    );
    let turn_a = sessions::begin_turn(&db, &session_id, Some("p"), Some("m1")).unwrap();
    record_usage_at(
        &db,
        &session_id,
        &turn_a,
        Some(&json!({
            "operationId": "op-a1",
            "prompt_tokens": 1_000,
            "completion_tokens": 100,
            "cached_tokens": 100
        })),
        yesterday_ts,
        false,
    )
    .unwrap();
    record_usage_at(
        &db,
        &session_id,
        &turn_a,
        Some(&json!({
            "operationId": "op-a2",
            "prompt_tokens": 2_000,
            "completion_tokens": 200,
            "cached_tokens": 0
        })),
        now,
        false,
    )
    .unwrap();
    sessions::end_turn(&db, &turn_a, "completed", None, None, false).unwrap();
    let turn_b = sessions::begin_turn(&db, &session_id, Some("p"), Some("m2")).unwrap();
    record_usage_at(
        &db,
        &session_id,
        &turn_b,
        Some(&json!({
            "operationId": "op-b1",
            "prompt_tokens": 500,
            "completion_tokens": 50
        })),
        now,
        false,
    )
    .unwrap();
    sessions::end_turn(&db, &turn_b, "completed", None, None, false).unwrap();
    db.conn()
        .execute(
            "UPDATE turns SET started_at = ?1, ended_at = ?2 WHERE id = ?3",
            params![now - 5_000, now - 2_000, turn_a],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE turns SET started_at = ?1, ended_at = ?2 WHERE id = ?3",
            params![now - 4_000, now - 1_000, turn_b],
        )
        .unwrap();

    let summary = session_summary(&db, &session_id).unwrap().unwrap();
    assert_eq!(summary.totals.prompt_tokens, Some(3_500));
    assert_eq!(summary.totals.completion_tokens, Some(350));
    assert_eq!(summary.totals.cached_tokens, Some(100));
    assert_eq!(summary.totals.total_tokens, Some(3_950));
    assert!((summary.totals.cost_estimate.unwrap() - 0.0181).abs() < 1e-12);
    assert_eq!(summary.totals.currency.as_deref(), Some("USD"));
    assert_eq!(summary.turns.len(), 2);
    let first = summary
        .turns
        .iter()
        .find(|turn| turn.turn_id == turn_a)
        .unwrap();
    assert_eq!(first.provider_id.as_deref(), Some("p"));
    assert_eq!(first.model_id.as_deref(), Some("m1"));
    assert_eq!(first.duration_ms, Some(3_000));
    assert_eq!(first.prompt_tokens, Some(3_000));
    assert_eq!(first.completion_tokens, Some(300));
    assert_eq!(first.cached_tokens, Some(100));
    assert!(first.usage_available);
    let second = summary
        .turns
        .iter()
        .find(|turn| turn.turn_id == turn_b)
        .unwrap();
    assert_eq!(second.model_id.as_deref(), Some("m2"));
    assert_eq!(second.cost_estimate, None);
    assert_eq!(second.duration_ms, Some(3_000));

    let range = range_summary(&db, yesterday_ts, now).unwrap();
    assert_eq!(range.totals.event_count, 3);
    assert_eq!(range.by_day.len(), 2);
    assert!(range.by_day[0].date < range.by_day[1].date);
    assert_eq!(range.by_day[0].totals.event_count, 1);
    assert_eq!(range.by_day[1].totals.event_count, 2);
    assert_eq!(range.by_model.len(), 2);
    let m1 = range
        .by_model
        .iter()
        .find(|row| row.model_id.as_deref() == Some("m1"))
        .unwrap();
    assert_eq!(m1.totals.prompt_tokens, Some(3_000));
    assert_eq!(m1.totals.event_count, 2);
    assert!(m1.totals.cost_estimate.is_some());
    let m2 = range
        .by_model
        .iter()
        .find(|row| row.model_id.as_deref() == Some("m2"))
        .unwrap();
    assert_eq!(m2.totals.prompt_tokens, Some(500));
    assert_eq!(m2.totals.cost_estimate, None);
    assert!(!m2.usage_unavailable);

    let today = today_summary(&db, now).unwrap();
    assert_eq!(today.from, day_start);
    assert_eq!(today.to, day_end);
    assert_eq!(today.totals.event_count, 2);
    assert_eq!(today.totals.prompt_tokens, Some(2_500));
    assert_eq!(today.by_day.len(), 1);
}

#[test]
fn retention_trim_removes_usage_events_older_than_the_window() {
    let (_dir, db) = open_db();
    let now = crate::db::now_ms();
    let session_id = new_session(&db);
    let turn = sessions::begin_turn(&db, &session_id, Some("p"), Some("m")).unwrap();
    set_app_setting(
        &db,
        json!({ "usage": { "retentionDays": 1, "pricing": [] } }),
    );
    let old_ts = now - 2 * 86_400_000;
    record_usage_at(
        &db,
        &session_id,
        &turn,
        Some(&json!({
            "operationId": "old",
            "prompt_tokens": 9,
            "completion_tokens": 1
        })),
        old_ts,
        false,
    )
    .unwrap();
    assert_eq!(event_rows(&db, &session_id).len(), 1);
    let removed = trim_expired(&db, now).unwrap();
    assert_eq!(removed, 1);
    assert!(event_rows(&db, &session_id).is_empty());

    record_usage_at(
        &db,
        &session_id,
        &turn,
        Some(&json!({
            "operationId": "old-2",
            "prompt_tokens": 9,
            "completion_tokens": 1
        })),
        old_ts,
        false,
    )
    .unwrap();
    record_usage_event(
        &db,
        &session_id,
        &turn,
        Some(&json!({
            "operationId": "fresh",
            "prompt_tokens": 3,
            "completion_tokens": 2
        })),
    )
    .unwrap();
    let rows = event_rows(&db, &session_id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, format!("op:{session_id}:{turn}:fresh"));
}

#[test]
fn schema_v33_migrates_to_usage_events_without_touching_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let session_id = {
        let db = Database::open(&path).unwrap();
        let session = new_session(&db);
        db.conn()
            .execute_batch(
                "DROP TABLE usage_events;
                 PRAGMA user_version = 33;",
            )
            .unwrap();
        assert!(!crate::db::migration_backup_path(&path, 33).exists());
        session
    };
    let db = Database::open(&path).unwrap();
    assert_eq!(crate::db::SCHEMA_VERSION, 34);
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        34
    );
    assert!(crate::db::migration_backup_path(&path, 33).exists());
    let has_table: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(has_table);
    assert!(sessions::session_summary(&db, &session_id)
        .unwrap()
        .is_some());
}
