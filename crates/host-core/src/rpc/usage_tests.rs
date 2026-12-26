use super::*;
use std::sync::Arc;
use tokio::sync::Mutex;

async fn open_state() -> (tempfile::TempDir, Arc<Mutex<AppState>>) {
    let data_dir = tempfile::tempdir().unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    (data_dir, Arc::new(Mutex::new(app_state)))
}

async fn call(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

#[tokio::test]
async fn usage_settings_default_validate_pricing_and_retention() {
    let (_data, state) = open_state().await;
    let defaults = call(&state, "settings.get", json!({})).await.unwrap();
    assert_eq!(
        defaults["usage"],
        json!({ "retentionDays": 90, "pricing": [] })
    );
    call(
        &state,
        "settings.set",
        json!({
            "usage": {
                "retentionDays": 30,
                "pricing": [{
                    "providerId": "p",
                    "modelId": "m",
                    "inputPerMillion": 3.5,
                    "cachedPerMillion": null,
                    "outputPerMillion": 12,
                    "currency": "usd"
                }]
            }
        }),
    )
    .await
    .unwrap();
    let updated = call(&state, "settings.get", json!({})).await.unwrap();
    assert_eq!(updated["usage"]["retentionDays"], 30);
    assert_eq!(updated["usage"]["pricing"][0]["providerId"], "p");
    assert_eq!(updated["usage"]["pricing"][0]["modelId"], "m");
    assert_eq!(updated["usage"]["pricing"][0]["inputPerMillion"], 3.5);
    assert!(updated["usage"]["pricing"][0]["cachedPerMillion"].is_null());
    assert_eq!(updated["usage"]["pricing"][0]["outputPerMillion"], 12.0);
    assert_eq!(updated["usage"]["pricing"][0]["currency"], "USD");

    for invalid in [
        json!({ "usage": { "retentionDays": 0 } }),
        json!({ "usage": { "retentionDays": "90" } }),
        json!({ "usage": { "pricing": "not-an-array" } }),
        json!({ "usage": { "pricing": [{ "providerId": "", "modelId": "m" }] } }),
        json!({ "usage": { "pricing": [{ "providerId": "p", "modelId": "m", "inputPerMillion": -1 }] } }),
        json!({ "usage": { "pricing": [{ "providerId": "p", "modelId": "m", "outputPerMillion": "3" }] } }),
    ] {
        let error = call(&state, "settings.set", invalid).await.unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }
}

#[tokio::test]
async fn usage_rpc_records_mapped_provider_usage_and_summarizes() {
    let (_data, state) = open_state().await;
    call(
        &state,
        "settings.set",
        json!({
            "usage": {
                "retentionDays": 90,
                "pricing": [{
                    "providerId": "openai",
                    "modelId": "gpt-test",
                    "inputPerMillion": 10.0,
                    "cachedPerMillion": 2.0,
                    "outputPerMillion": 30.0,
                    "currency": "USD"
                }]
            }
        }),
    )
    .await
    .unwrap();
    let session_id = call(
        &state,
        "session.create",
        json!({ "title": "Usage RPC", "mode": "agent" }),
    )
    .await
    .unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let turn = call(
        &state,
        "session.beginTurn",
        json!({
            "sessionId": session_id,
            "providerId": "openai",
            "modelId": "gpt-test"
        }),
    )
    .await
    .unwrap()["turnId"]
        .as_str()
        .unwrap()
        .to_string();

    // Raw OpenAI-shaped usage maps in host-core and falls back to the turn's
    // provider/model when the object carries no explicit IDs.
    let recorded = call(
        &state,
        "session.recordUsage",
        json!({
            "sessionId": session_id,
            "turnId": turn,
            "usage": {
                "operationId": "req-1",
                "prompt_tokens": 1_000,
                "completion_tokens": 500,
                "prompt_tokens_details": { "cached_tokens": 200 },
                "completion_tokens_details": { "reasoning_tokens": 25 }
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(recorded["ok"], true);
    call(
        &state,
        "session.endTurn",
        json!({ "turnId": turn, "status": "completed", "createNotification": false }),
    )
    .await
    .unwrap();

    // A second turn receives an explicit null usage marker; a third completes
    // without any usage report and gets the null-token provider marker.
    let turn_missing = call(
        &state,
        "session.beginTurn",
        json!({
            "sessionId": session_id,
            "providerId": "silent",
            "modelId": "silent-model"
        }),
    )
    .await
    .unwrap()["turnId"]
        .as_str()
        .unwrap()
        .to_string();
    let missing = call(
        &state,
        "session.recordUsage",
        json!({ "sessionId": session_id, "turnId": turn_missing, "usage": null }),
    )
    .await
    .unwrap();
    assert_eq!(missing["ok"], true);
    call(
        &state,
        "session.endTurn",
        json!({ "turnId": turn_missing, "status": "completed", "createNotification": false }),
    )
    .await
    .unwrap();
    let turn_unreported = call(
        &state,
        "session.beginTurn",
        json!({
            "sessionId": session_id,
            "providerId": "silent-two",
            "modelId": "silent-model-two"
        }),
    )
    .await
    .unwrap()["turnId"]
        .as_str()
        .unwrap()
        .to_string();
    call(
        &state,
        "session.endTurn",
        json!({ "turnId": turn_unreported, "status": "completed", "createNotification": false }),
    )
    .await
    .unwrap();

    let summary = call(
        &state,
        "usage.sessionSummary",
        json!({ "sessionId": session_id }),
    )
    .await
    .unwrap();
    assert_eq!(summary["sessionId"], session_id);
    assert_eq!(summary["totals"]["promptTokens"], 1_000);
    assert_eq!(summary["totals"]["completionTokens"], 500);
    assert_eq!(summary["totals"]["cachedTokens"], 200);
    assert_eq!(summary["totals"]["reasoningTokens"], 25);
    assert_eq!(summary["totals"]["totalTokens"], 1_700);
    let cost = summary["totals"]["costEstimate"].as_f64().unwrap();
    assert!((cost - 0.0254).abs() < 1e-12, "cost {cost}");
    assert_eq!(summary["totals"]["currency"], "USD");
    let unavailable: Vec<&str> = summary["totals"]["usageUnavailableProviders"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(unavailable.contains(&"silent"));
    assert!(unavailable.contains(&"silent-two"));
    let turns = summary["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 3);
    let priced = turns.iter().find(|row| row["turnId"] == turn).unwrap();
    assert_eq!(priced["providerId"], "openai");
    assert_eq!(priced["modelId"], "gpt-test");
    assert_eq!(priced["promptTokens"], 1_000);
    assert_eq!(priced["costEstimate"].as_f64().unwrap(), cost);
    assert_eq!(priced["currency"], "USD");
    assert!(priced["durationMs"].as_i64().is_some());
    assert_eq!(priced["usageAvailable"], true);
    let silent = turns
        .iter()
        .find(|row| row["turnId"] == turn_missing)
        .unwrap();
    assert!(silent["promptTokens"].is_null());
    assert!(silent["costEstimate"].is_null());
    assert_eq!(silent["usageUnavailable"], true);
    let unreported = turns
        .iter()
        .find(|row| row["turnId"] == turn_unreported)
        .unwrap();
    assert!(unreported["promptTokens"].is_null());
    assert_eq!(unreported["usageUnavailable"], true);

    let now = crate::db::now_ms();
    let range = call(
        &state,
        "usage.range",
        json!({ "from": now - 86_400_000, "to": now + 1_000 }),
    )
    .await
    .unwrap();
    assert_eq!(range["totals"]["eventCount"], 3);
    let models = range["byModel"].as_array().unwrap();
    assert_eq!(models.len(), 3);
    let priced_model = models
        .iter()
        .find(|row| row["modelId"] == "gpt-test")
        .unwrap();
    assert_eq!(priced_model["promptTokens"], 1_000);
    assert!(priced_model["costEstimate"].as_f64().is_some());
    assert!(!range["byDay"].as_array().unwrap().is_empty());

    let today = call(&state, "usage.today", json!({})).await.unwrap();
    assert_eq!(today["totals"]["eventCount"], 3);

    // Invalid provider fields are rejected, not coerced to zero.
    let bad = call(
        &state,
        "session.recordUsage",
        json!({
            "sessionId": session_id,
            "turnId": turn,
            "usage": { "prompt_tokens": "bad" }
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(bad.data.unwrap()["errorCode"], "INVALID_PARAMS");
    let missing_session = call(
        &state,
        "usage.sessionSummary",
        json!({ "sessionId": "does-not-exist" }),
    )
    .await
    .unwrap_err();
    assert_eq!(missing_session.data.unwrap()["errorCode"], "NOT_FOUND");
    let bad_range = call(&state, "usage.range", json!({ "from": now, "to": now - 1 }))
        .await
        .unwrap_err();
    assert_eq!(bad_range.data.unwrap()["errorCode"], "INVALID_PARAMS");
}
