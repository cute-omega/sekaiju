# 27. 可重放运行时：追加式会话事件日志

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/27-session-event-log) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- Status: implemented (schema v33)
- 范围：host-core 会话事件日志、哈希链、重放 RPC、崩溃恢复、保留设置、模型/工具/权限/状态树接入点，以及只读事件日志查看器。
- 相关：
  [04-data-storage.md](/zh-CN/spec/03-runtime/04-data-storage)、
  [06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、
  [23-session-state-tree.md](/zh-CN/spec/03-runtime/23-session-state-tree)、
  [26-shared-sandbox.md](/zh-CN/spec/03-runtime/26-shared-sandbox)。

## 1. 事件模型

会话的每个关键事件都在同步的单写者事务中追加到 `session_events`。对于原本已经拥有事务的写入路径，投影变化（回合状态、转录行、消息版本指针、清单、状态头）和描述它的事件共用同一个事务；外部事件（模型请求/响应、工具调用、权限决定）使用各自的同步写事务。追加失败会让操作失败，或报告为 `EVENT_LOG_DEGRADED`；不会静默丢弃后仍让回合继续。

Schema v33 新增：

| 列 | 类型 | 含义 |
|---|---|---|
| `seq` | INTEGER PK AUTOINCREMENT | 全库单调递增的事件序号 |
| `session_id` | TEXT | 所属会话，随会话删除级联删除 |
| `ts` | INTEGER | 事件时间（毫秒时间戳） |
| `kind` | TEXT | 事件类型，长度 1..64 |
| `turn_id` | TEXT NULL | 已知时的所属回合 |
| `payload` | TEXT | 该类型专属的 JSON 对象 |
| `prev_hash` | TEXT NULL | 同会话上一条事件哈希；创世行为 NULL |
| `hash` | TEXT | 当前行的 SHA-256 链式哈希 |

日志是追加式的，不回溯生成：已有会话保留各自投影，初始没有事件；重放会明确报告这种状态，而不是把空日志当作完整历史。

事件类型（至少）：

| 类型 | 写入方 | 载荷摘要 |
|---|---|---|
| `turn.started` | 回合开始 | 已知时的 provider/model |
| `turn.finished` | 回合结束/恢复 | 状态、错误码、用量；启动收尾时带 `recovered` |
| `model.request` | sidecar 模型请求 RPC | provider/model、消息数；超过 4KB 的字符串变为 `{truncated,sha256,bytes,chars,preview}` |
| `model.response` | sidecar 模型响应 RPC | 消息 id/引用、状态、用量、工具调用标志、受限文本摘要 |
| `tool.call` | 工具执行入口 | 工具名、调用 id、受限参数摘要（浏览器/计算机输入文本使用掩码） |
| `tool.result` | 工具执行入口 | 工具名、调用 id、成功/错误码、耗时、受限结果摘要 |
| `permission.requested` | 权限审批 | 请求 id、工具调用/名称、风险、原因、受限预览 |
| `permission.resolved` | 权限决定 | 请求 id、工具调用/名称、决定 |
| `state.switched` | 状态捕获/恢复 | 操作、前一个/当前状态 id、转换类型；快照恢复时还可携带转录 |
| `message.appended` | 转录追加/更新 | 规范的 UI 消息投影和转录序号 |
| `message.revised` | 重写/截断/版本标记 | 操作、结果转录和/或消息版本行 |
| `todo.updated` | 清单替换 | 清单项、修订号、更新时间 |
| `error` | 工具失败回合路径/宿主错误 | 错误码、受限消息、可选工具标识 |
| `recovery` | 启动恢复 | 动作、状态、最后已提交序号/类型、可选工具/消息标识 |
| `log.trimmed` | 保留裁剪 | 删除数量、保留天数、单会话上限、首个保留序号 |

## 2. 哈希链与校验

`hash = sha256(prev_hash + seq + session_id + kind + payload)`，其中 NULL 的 `prev_hash` 不贡献字节，`payload` 是实际存储的 JSON 文本。每个会话是一条独立链。链校验会重算每一行，并检查当前行 `prev_hash` 是否等于前一行 `hash`。被篡改的载荷或缺失的中间行会在第一个受影响的 `seq` 报告为 `CHAIN_BROKEN`；校验不会修复或改写任何行。

## 3. 重放

`session.replay {sessionId}` 按 `seq` 顺序读取该会话的事件行并重建：

- 由 `message.appended`、`message.revised` 和 `state.switched` 恢复快照重建转录列表；
- 由 `message.revised` 载荷中的版本行重建消息版本（槽位、活动指针、数量、时间戳）；
- 由 `todo.updated` 重建清单、修订号和更新时间；
- 由 `state.switched` 重建当前状态树头指针。

随后与实时投影对比：转录存储、`message_revisions`、`session_todo` / `sessions` 标记以及 `session_state_heads`。响应包含逐字段一致性（`transcript`、`messageRevisions`、`todos`、`currentState`）、不一致列表以及重放投影。

空日志（`EMPTY`）、已禁用且无记录（`DISABLED`）、被保留策略裁剪（`TRIMMED`）、始于旧版历史之后（`INCOMPLETE`）或哈希链损坏（`CHAIN_BROKEN`）时，返回 `replayable: false` 并显式给出 `reason` 与 `detail`；不会静默报告为一致。只读 `session.events` RPC 返回带 `seq`、`ts`、`kind`、`turnId`、单行 `summary` 的事件行、链状态（`ok`、`brokenAtSeq`、`truncated`、`trimmedAtSeq`、`eventCount`）、生效设置以及同样的重放可用性字段。

## 4. 崩溃恢复

`Database::open` 在提供任何 RPC 前执行事件感知恢复。对每个仍为 `status = 'running'` 的回合：

1. 若会话没有该回合的记录事件（旧版回合），沿用旧版 `aborted` / `TURN_ABORTED` 收尾。若启用了事件日志，恢复会写入 `recovery` 和 `turn.finished` 事件；重放将该日志报告为 `INCOMPLETE`。
2. 若最后一条已提交事件在匹配的 `tool.result` 之前（最后事件是 `tool.call`、待处理的权限事件，或存在未匹配工具调用时的工具错误），则把该工具标记为 `interrupted`（已落盘的工具行设置 `toolStatus: "interrupted"`），回合以 `TURN_INTERRUPTED` 收尾为 `interrupted`，且绝不重跑工具。恢复事件记录工具调用 id/名称。
3. 若最后事件是 `model.response`，则将其 in-flight 转录检查点提升为一条 `message.appended` 行并沿用响应状态；响应完整且无工具调用时回合收尾为 `completed`，否则为 `interrupted`（错误响应为 `error`）。检查点缺失或不匹配时，回合收尾为 `interrupted`，并在恢复事件中记录动作，不编造消息。
4. 其他任何最后事件（`turn.started`、`model.request`、`message.appended`、`message.revised`、`todo.updated`、`state.switched`、`tool.result`、`error`）都将回合收尾为 `interrupted`，不重放工具或模型调用。

所有恢复路径都与回合状态更新在同一事务中写入 `recovery` 和 `turn.finished` 事件。恢复是幂等的：重新打开已恢复的数据库不会找到运行中回合，也不会再追加恢复事件或重复消息。测试通过在每个事件点复制数据库/转录状态、按该前缀截断后重新打开两次，覆盖每种事件后的崩溃截断。

## 5. 保留策略与隐私

应用设置中的 `sessionEvents` 键控制日志：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 追加事件；关闭后停止新写入，已有行仍可读取 |
| `retentionDays` | `30` | 整数 1..3650；早于该时间窗口的事件会被裁剪 |

追加时还会强制执行单会话 10,000 条事件的硬上限。裁剪只删除最旧的连续前缀，保留最新后缀并写入带删除数量与首个保留序号的 `log.trimmed` 标记；不会删除中间行。裁剪后剩余哈希链仍可校验，但重放报告 `TRIMMED`。

载荷隐私规则：

- `model.request` / `model.response` 只保存用量、受限摘要、消息引用/id、状态和工具调用标志。任何超过 4KB 的字符串替换为 `{truncated: true, sha256, bytes, chars, preview}`（preview 最多 512 UTF-8 字节）；API 密钥、authorization、cookie、secret 或 token 命名的键会被脱敏。
- 工具调用/结果与权限参数只保存受限摘要；`Browser` 与 `Computer` 的 `type` 文本只保留长度和既有审计记录使用的 3+3 掩码，不保存原始输入文本。
- `message.appended` / `message.revised` 为精确重放保留规范转录投影；它们属于本地会话数据，并随会话级联删除。

## 6. RPC、桌面 IPC 与查看器

宿主 RPC：

| 方法 | 输入 | 结果 |
|---|---|---|
| `session.events` | `sessionId` | 只读事件行、链状态、设置、重放可用性 |
| `session.replay` | `sessionId` | 重放投影、逐字段差异、明确的不可用原因 |
| `session.recordModelEvent` | `sessionId`、`turnId?`、`kind`（`model.request`/`model.response`）、`payload` | 宿主校验的同步追加；仅 sidecar 代理白名单可用 |
| `settings.get` / `settings.set` | 设置对象 | 规范化 `sessionEvents` 默认值并校验 |

Electron IPC 新增由上述 RPC 支撑的 `sessionEvents` 与 `sessionReplay` 通道。会话右键菜单新增事件日志入口，打开只读对话框，显示链状态（`哈希链完整` 或在第 N 条起损坏）、裁剪/禁用/损坏提示、类型筛选下拉框、包含 `seq`、本地时间、`kind` 和 `summary` 的行，以及显式检查重放按钮。设置 → 常规新增会话事件日志控制，可配置 `enabled` 与 `retentionDays`，覆盖九套语言。不可重放（禁用、空、被裁剪、不完整或链损坏）始终以警告展示，绝不会显示为成功的空结果。
