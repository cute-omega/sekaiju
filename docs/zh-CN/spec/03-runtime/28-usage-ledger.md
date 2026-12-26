# 28. 用量账本：token、估算成本与工具耗时

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/28-usage-ledger) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- Status: implemented (schema v34)
- 范围：逐操作用量账本、provider 用量字段映射、价格表成本计算、聚合 RPC、保留策略、会话用量面板，以及设置 → 常规的全局用量小节。
- 相关：
  [06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、
  [09-logging-and-observability.md](/zh-CN/spec/03-runtime/09-logging-and-observability)、
  [27-session-event-log.md](/zh-CN/spec/03-runtime/27-session-event-log)。

## 1. 账本源与表结构

`usage_events` 是 token 数量与估算成本的记账事实源。数据来自通过 `session.recordUsage` 上报的模型响应用量（桌面 outbox 与 headless host 回合管道），以及已完成或错误回合完全没有用量上报时由回合收尾扫描生成的标记。原有 `turns.usage_json` / `turns.input_tokens` / `turns.output_tokens` 快照继续保留用于回合历史，不会被替换。

Schema v34 新增：

| 列 | 类型 | 含义 |
|---|---|---|
| `id` | TEXT PK | 确定性的 `op:<session>:<turn>:<operationId>` 或 `unavailable:<session>:<turn>` |
| `session_id` | TEXT | 所属会话，随会话级联删除 |
| `turn_id` | TEXT NULL | 所属回合 |
| `provider_id` / `model_id` | TEXT NULL | 实际 provider 与模型绑定 |
| `prompt_tokens` | INTEGER NULL | 输入/prompt token；未上报为 NULL |
| `completion_tokens` | INTEGER NULL | 输出/completion token；未上报为 NULL |
| `cached_tokens` | INTEGER NULL | 缓存输入（cache read）token；未上报为 NULL |
| `reasoning_tokens` | INTEGER NULL | 上报的推理/思考 token |
| `cost_estimate` | REAL NULL | 该操作的估算价格；没有可用价格时为 NULL |
| `currency` | TEXT NULL | 从匹配价格条目复制的币种 |
| `ts` | INTEGER | 事件时间（毫秒时间戳） |

确定性 id 让 outbox 重放或重复快照对同一个物理操作执行 upsert，而不会重复计费。真实上报到达后会替换该回合的 `unavailable:` 标记。

## 2. Provider 字段映射与缺失用量

Host-core 同时接受规范的 `inputTokens` / `outputTokens` 形状与原始 provider 用量元数据：

| 字段 | 接受的 provider 键（取第一个存在的） |
|---|---|
| 输入 token | `prompt_tokens`、`promptTokens`、`input_tokens`、`inputTokens`、`promptTokenCount`、`input` |
| 输出 token | `completion_tokens`、`completionTokens`、`output_tokens`、`outputTokens`、`candidatesTokenCount`、`completionTokenCount`、`output` |
| 缓存 token | `cached_tokens`、`cachedTokens`、`cacheReadTokens`、`cache_read_tokens`、`cache_read_input_tokens`、`cachedContentTokenCount`、`cacheRead`、`prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens` |
| 推理 token | `reasoning_tokens`、`reasoningTokens`、`thoughtsTokenCount`、`reasoning`、`completion_tokens_details.reasoning_tokens`、`output_tokens_details.reasoning_tokens` |

`operations` 数组按操作逐个映射，使用 `operationId`（或稳定回退 id）。负数或非数字 token 值会以 `INVALID_PARAMS` 拒绝，绝不强制转为 0。

没有可用用量对象（`usage: null`）或上报中没有任何可识别 token 字段时，账本行的所有 token 列保持 NULL 并记录 provider/model。聚合会暴露 `usageUnavailableProviders` 和逐行 `usageUnavailable` / `unavailableEventCount` 标记。不会根据缺失上报估算 token 或成本。

## 3. 价格表与成本计算

设置中的 `usage` 键位于应用设置对象内：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `retentionDays` | `90` | 整数 1..3650；早于该窗口的用量事件会被裁剪 |
| `pricing` | `[]` | provider/model 价格条目数组，最多 500 条 |

每个价格条目包含 `providerId`、`modelId`，可选的 `inputPerMillion`、`cachedPerMillion`、`outputPerMillion`（非负数字或 null），以及可选的 `currency`（1..12 个字符，存储为大写）。价格单位为每百万 token。

只有同时满足以下条件时才为单个操作计算成本：

1. 输入和输出 token 数量都存在；
2. 价格条目精确匹配 provider/model；
3. `inputPerMillion` 和 `outputPerMillion` 都存在；
4. 存在币种；
5. 若 `cached_tokens > 0`，`cachedPerMillion` 也存在。

计算为 `cost_estimate = prompt_tokens / 1e6 * input + completion_tokens / 1e6 * output + cached_tokens / 1e6 * cached`，`currency` 跟随价格条目。缺少价格、缺少币种、token 上报不完整、有缓存 token 但未配置缓存价时，成本均为 `NULL`，绝不会变成 0。聚合只累加币种相同的已知成本，遇到多币种时返回 `mixedCostCurrencies` 而不会静默混加；`unpricedEventCount` 记录未定价行数。

## 4. 聚合 RPC

所有用量 RPC 都是只读的，只包含数字事实与 provider/model 标识；账本和返回值都不包含 prompt 或响应文本。

| 方法 | 输入 | 结果 |
|---|---|---|
| `usage.sessionSummary` | `sessionId` | 会话合计以及每回合一行：provider/model、token、成本/币种、耗时（`ended_at - started_at`）、用量可用性 |
| `usage.range` | 可选 `from`、`to`（毫秒时间戳、数字字符串、RFC3339 或本地零点 `YYYY-MM-DD`） | 合计、按本地日期分桶的 `byDay`、按总 token 降序的 `byModel` 行 |
| `usage.today` | 无 | 本地日历日 `[零点, 次日零点 - 1ms]` 的同构范围结果 |

聚合字段包含 `promptTokens`、`completionTokens`、`cachedTokens`、`reasoningTokens`、`totalTokens`、`costEstimate`、`currency`、`eventCount`、`unavailableEventCount`、`unpricedEventCount`、`usageUnavailableProviders` 与 `mixedCostCurrencies`。缺失的 token 字段保持 `null`；对可用值的求和不会为不可用行编造数值。`session.recordUsage` 除了规范化的回合快照外，也接受 `usage: null`（不可用标记）与原始 provider 形状。

## 5. 保留策略与隐私

每次写入都会裁剪早于 `usage.retentionDays` 的行；启动时也执行同样的裁剪。`usage_events` 行随会话级联删除。表中只存 token 数、成本、时间戳、会话/回合 id 与 provider/model id：prompt、响应、工具参数、附件和转录文本从不进入该表。会话用量面板的 Top 工具耗时由本地转录工具行（`toolName`、`toolDurationMs`）计算，该视图不会向宿主发送内容。

## 6. 桌面界面

会话顶栏新增用量操作，打开只读对话框：显示本会话输入/缓存/输出/总 token、估算成本、每回合一行（token、耗时、模型、成本），以及来自转录的工具耗时排行。数字列使用右对齐等宽表格数字；缺失用量与缺失价格显示 `—`。

设置 → 常规新增用量小节，显示今日与近 7 天 token 和估算成本、近 7 天按模型分布表、保留天数以及 provider/model 价格表编辑器。空用量的时间段会显示明确空状态，未定价行始终显示 `—` 而不是 0。
