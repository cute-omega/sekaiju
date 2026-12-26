# 28. Usage ledger: tokens, cost estimates, and tool timing

- Status: implemented (schema v34)
- Scope: per-operation usage ledger, provider usage mapping, price-table cost
  calculation, aggregation RPCs, retention, the session usage panel, and the
  global Settings → General usage section.
- Related: [06-host-rpc-protocol.md](06-host-rpc-protocol.md),
  [09-logging-and-observability.md](09-logging-and-observability.md),
  [27-session-event-log.md](27-session-event-log.md).

## 1. Ledger source and schema

`usage_events` is the accounting source of truth for token counts and cost
estimates. Rows are filled from model-response usage reported through
`session.recordUsage` (the desktop outbox and headless host turn pipeline) and
from the terminal-turn sweep when a completed or error turn produced no usage
report at all. The existing `turns.usage_json` / `turns.input_tokens` /
`turns.output_tokens` snapshot remains for turn history and is not replaced.

Schema v34 adds:

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | deterministic `op:<session>:<turn>:<operationId>` or `unavailable:<session>:<turn>` |
| `session_id` | TEXT | owning session, cascade-deleted with the session |
| `turn_id` | TEXT NULL | owning turn |
| `provider_id` / `model_id` | TEXT NULL | physical provider and model binding |
| `prompt_tokens` | INTEGER NULL | input/prompt tokens, NULL when not reported |
| `completion_tokens` | INTEGER NULL | output/completion tokens, NULL when not reported |
| `cached_tokens` | INTEGER NULL | cached input (cache-read) tokens, NULL when not reported |
| `reasoning_tokens` | INTEGER NULL | reported reasoning/thinking tokens |
| `cost_estimate` | REAL NULL | computed price for this operation, NULL without a usable price |
| `currency` | TEXT NULL | currency copied from the matching price entry |
| `ts` | INTEGER | event timestamp (epoch ms) |

Ids are deterministic so an outbox replay or repeated snapshot upserts the same
physical operation instead of double-billing it. When a real report arrives, it
replaces the turn's `unavailable:` marker.

## 2. Provider field mapping and missing usage

Host-core accepts both the canonical `inputTokens` / `outputTokens` shape and
raw provider usage metadata:

| Field | Accepted provider keys (first present wins) |
|---|---|
| prompt tokens | `prompt_tokens`, `promptTokens`, `input_tokens`, `inputTokens`, `promptTokenCount`, `input` |
| completion tokens | `completion_tokens`, `completionTokens`, `output_tokens`, `outputTokens`, `candidatesTokenCount`, `completionTokenCount`, `output` |
| cached tokens | `cached_tokens`, `cachedTokens`, `cacheReadTokens`, `cache_read_tokens`, `cache_read_input_tokens`, `cachedContentTokenCount`, `cacheRead`, `prompt_tokens_details.cached_tokens`, `input_tokens_details.cached_tokens` |
| reasoning tokens | `reasoning_tokens`, `reasoningTokens`, `thoughtsTokenCount`, `reasoning`, `completion_tokens_details.reasoning_tokens`, `output_tokens_details.reasoning_tokens` |

`operations` arrays are mapped per operation using `operationId` (or a stable
fallback id). Negative or non-numeric token values are rejected as
`INVALID_PARAMS`; they are never coerced to zero.

If no usage object is available (`usage: null`) or a report contains no
recognized token fields, the ledger row keeps every token column NULL and
carries the provider/model. Aggregations expose `usageUnavailableProviders`
and per-row `usageUnavailable` / `unavailableEventCount` markers. No token count
or cost is estimated from an absent report.

## 3. Price table and cost calculation

Settings key `usage` lives in the app settings blob:

| Field | Default | Meaning |
|---|---|---|
| `retentionDays` | `90` | integer 1..3650; usage events older than this window are trimmed |
| `pricing` | `[]` | array of provider/model price entries, at most 500 |

Each price entry has `providerId`, `modelId`, optional `inputPerMillion`,
`cachedPerMillion`, `outputPerMillion` (non-negative numbers or null), and
optional `currency` (1..12 characters, stored uppercase). Prices are per one
million tokens.

Cost is calculated per operation only when:

1. both prompt and completion token counts are present;
2. a price entry matches the exact provider/model pair;
3. `inputPerMillion` and `outputPerMillion` are present;
4. a currency is present; and
5. if `cached_tokens > 0`, `cachedPerMillion` is also present.

Then `cost_estimate = prompt_tokens / 1e6 * input + completion_tokens / 1e6 *
output + cached_tokens / 1e6 * cached` and `currency` follows the entry. A
missing price, missing currency, partial token report, or cached tokens with no
cache price produces `NULL` cost; it never becomes zero. Aggregation sums known
costs sharing one currency and reports `mixedCostCurrencies` instead of
silently mixing currencies; `unpricedEventCount` records unpriced rows.

## 4. Aggregation RPCs

All usage RPCs are read-only and contain only numeric facts and provider/model
identifiers; no prompt or response text is stored in the ledger or returned.

| Method | Input | Result |
|---|---|---|
| `usage.sessionSummary` | `sessionId` | session totals plus one row per turn: provider/model, tokens, cost/currency, duration (`ended_at - started_at`), usage availability |
| `usage.range` | optional `from`, `to` (epoch ms, numeric string, RFC3339, or `YYYY-MM-DD` local midnight) | totals, `byDay` local-date buckets, `byModel` rows sorted by total tokens |
| `usage.today` | none | the same range shape for the local calendar day `[midnight, next midnight - 1ms]` |

Aggregation fields include `promptTokens`, `completionTokens`, `cachedTokens`,
`reasoningTokens`, `totalTokens`, `costEstimate`, `currency`, `eventCount`,
`unavailableEventCount`, `unpricedEventCount`, `usageUnavailableProviders`, and
`mixedCostCurrencies`. Missing token fields stay `null`; the sum of available
counts never invents values for unavailable rows. `session.recordUsage` accepts
`usage: null` (unavailable marker) and raw provider shapes in addition to the
normalized turn snapshot.

## 5. Retention and privacy

Every recording trims rows older than `usage.retentionDays`; startup also runs
the same trim. `usage_events` rows are cascade-deleted with their session.
Only token counts, cost, timestamp, session/turn ids, and provider/model ids
are stored: prompts, responses, tool arguments, attachments, and transcript
text never enter this table. The session usage panel reads transcript tool
rows locally for top tool durations (`toolName`, `toolDurationMs`) and sends
nothing to the host for that view.

## 6. Desktop surfaces

The conversation topbar adds a Usage action opening a read-only dialog with
session input/cache/output/total tokens, estimated cost, one row per turn
(tokens, duration, model, cost), and top tool time from the transcript. Numeric
columns are right-aligned in a tabular monospace face; missing usage and
missing price render as `—`.

Settings → General adds a Usage section showing today and last-7-day tokens and
estimated cost, a by-model table for the last 7 days, retention days, and the
provider/model price-table editor. Empty usage periods show an explicit empty
message, and unpriced rows always show `—` rather than zero.
