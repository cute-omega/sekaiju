# 25. 常驻后台智能体

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/25-background-agents) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- Status: implemented (schema v31)
- 范围：绑定到单个会话的、由宿主拥有的常驻后台智能体、`BackgroundAgent` 工具、定时/到期运行、向所属会话投递报告、Electron runner 与 IPC，以及桌面 UI。
- 相关：
  [03-tools-and-permissions.md](/zh-CN/spec/03-runtime/03-tools-and-permissions)、
  [04-data-storage.md](/zh-CN/spec/03-runtime/04-data-storage)、
  [06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、
  [19-remote-agent-control-protocol.md](/zh-CN/spec/03-runtime/19-remote-agent-control-protocol)。

常驻后台智能体属于某个主会话，在每次醒来之间保留自己的内部会话，并把结论回报到该主会话。它不同于定时任务：定时任务每次运行会新建一次性会话，而后台智能体会持久保留
`idle`/`running`/`paused`/`finished` 状态，在同一个内部会话里积累运行历史，并可暂停、恢复、停止或手动触发。

## 1. 存储（schema v30 → v31）

Schema v31 新增 `background_agents`，并重建 `turn_queue`，使其 `kind` CHECK 允许
`background_report`，并新增可空的 `source_json` 来源列。迁移先备份 v30 数据库，再创建新表、原样复制所有已有队列行及其全部列、重建队列索引，并在一个事务中把
`PRAGMA user_version` 推进到 31。v31 之后重复执行迁移是空操作；已有数据保持不变。

| 列 | 类型 | 含义 |
|---|---|---|
| `id` | TEXT PK | `bga_` 加 12 位十六进制字符 |
| `session_id` | TEXT | 所属主会话（`sessions.id`） |
| `title` | TEXT | 1..80 字符，不含 NUL |
| `instructions` | TEXT | 1..4000 字符，不含 NUL |
| `trigger_kind` | TEXT | `manual`、`interval` 或 `cron` |
| `trigger_spec` | TEXT | manual 为 NULL；interval 为秒数；cron 为表达式或计划 JSON |
| `status` | TEXT | `idle`、`running`、`paused` 或 `finished` |
| `created_at` | INTEGER | 创建时间（毫秒） |
| `updated_at` | INTEGER | 最近编辑或生命周期变化时间（毫秒） |
| `last_run_at` | INTEGER | 最近一次运行开始时间（毫秒），可空 |
| `next_run_at` | INTEGER | 下次到期时间（毫秒），可空 |
| `last_error` | TEXT | 最近失败码或中断标记 |
| `last_report` | TEXT | 最近投递的报告（最多 2000 字符） |
| `run_count` | INTEGER | 已开始的运行次数，默认 0 |
| `active_run` | INTEGER | 0/1 运行中守卫，独立于 paused/finished 状态 |

索引覆盖 `(session_id, created_at, id)`，以及针对
`(status, next_run_at) WHERE status = 'idle' AND next_run_at IS NOT NULL` 的到期扫描。
每个所属会话最多 8 个后台智能体。

每个智能体拥有确定性内部会话 `bg-<agentId>`。host-core 在首次运行时懒创建它，继承所属会话的项目、使用 `mode: agent`、`permission_mode: ask`，标题为 `Background: <title>`。它是 `sessions` 中的正常行，可用 `session.get` 读取，但 `session.list` 默认隐藏 `bg-` 会话。其 transcript 就是智能体的运行记忆。

## 2. 触发与调度

`trigger` 为 `{ kind, spec? }`：

- `manual`：无 spec；只有显式 `run_now` 才会启动运行。
- `interval`：spec 为 `>= 60` 的整数秒（数字或十进制字符串）；`next_run_at = after + 秒数 × 1000`。
- `cron`：spec 可以是五字段 cron 表达式（`分钟 小时 日 月 星期`，支持 `*`、列表、区间、步长，星期 `0`/`7` 表示周日），也可以复用 `scheduled::timing::Schedule` 的 JSON/对象计划，包含 `cadence: hourly|daily|weekly` 以及可选 `hour`/`minute`/`weekday`/`weekdays`。本地时间调度沿用共享 timing 实现。

`next_run_at` 严格晚于参考时间。非法表达式、不存在的日期、低于 60 秒的间隔以及未知 trigger 字段返回 `INVALID_ARGUMENT`；没有下一次触发时间的智能体无法创建或更新为这种状态。

生命周期转换：

| 动作 | 起始状态 | 结果 |
|---|---|---|
| `pause` | `idle` 或 `running` | 变为 `paused`，`next_run_at = NULL`；不终止正在运行的 turn |
| `resume` | `paused` | 变为 `idle` 并重算 `next_run_at`；若仍有活动 turn 则回到 `running` |
| `stop` | 非 `finished` | 变为 `finished`，`next_run_at = NULL`，调度终止 |
| `run_now` | `idle` 或 `paused` | 变为 `idle`，`next_run_at = now`，唤醒调度器 |
| `update` | 任意 | 编辑标题/指令/触发；仅在 idle 时重算下次时间 |

到期选择只返回 `status = 'idle'`、`active_run = 0`、`next_run_at IS NOT NULL` 且
`next_run_at <= now` 的行，按 `next_run_at` 和 id 排序。运行中的任务（`active_run = 1`）绝不会被重复准入。启动时 `AppState::open` 恢复 `active_run = 1` 的行：idle 行按 trigger 重新排期，paused/finished 行保持状态；没有其他错误时保留中断标记 `BACKGROUND_AGENT_INTERRUPTED`。重启后到期的 idle 行继续运行。

## 3. 运行执行与报告投递

Electron main 复用定时任务的 30 秒节拍（`SCHEDULED_POLL_MS`）运行后台智能体 runner。对到期 id 调用 `backgroundAgent.beginRun`，再通过现有 `agentPrompt` 路径在返回的内部会话中启动 turn。因此运行复用现有 turn 引擎、持久化、transcript 和权限模型。由于内部会话的
`permission_mode = ask`，需要审批的工具绝不会自动放行，即使主会话处于 `auto`。

host-core 构建的 prompt 包含智能体标题和指令、触发摘要、内部会话 transcript 中最近三条非空 assistant 结论，以及该会话最多二十条未完成（`pending`/`in_progress`）todo。

来自 `bg-` 会话的权限请求保留现有宿主请求与通知流程。Electron Main 通过
`backgroundAgent.lookupInternal` 把通知的显示会话映射到所属主会话，使正常权限卡出现在该会话（或其桌面通知）上，并仍以原 request id 解决。既有拒绝与超时行为不变。ask 请求和工具调用不会被绕过。

Main 从内部会话的 `message_end` 事件捕获最终 assistant 消息，并在 `agent_end` 或
`error` 时结束运行。宿主 RPC `backgroundAgent.finishRun` 也可读取 transcript 中最后一条
assistant 行；`session.endTurn` 对中止、崩溃或不回报最终文本的客户端执行同样的完成逻辑作为兜底。完成操作通过 `active_run` 保持幂等：首个终态结果之后，重复 finish 不会再次入队报告。

完成时：

- 最终 assistant 文本 trim 后截取前 2000 个 Unicode 字符作为报告。
- 失败的运行把 `last_error` 设为错误码（或 `RUN_FAILED`），并回报包含该错误码和可能最终文本的失败摘要。
- `last_report` 保存已投递报告，`run_count` 在运行开始时递增，`idle` 运行完成后按 trigger 重算 `next_run_at`。
- host-core 把报告以 `kind = background_report`、`permission_mode = ask`、
  `source = { agentId, title }` 入队到所属会话的 `turn_queue`。主会话下一轮会把它当作
  user 角色报告看到并可自然回应。若队列已满，失败记入 `last_error`
  （`report delivery failed: QUEUE_FULL`）。

入队的 `background_report` 条目通过 `session.queueList`、Agent Host 队列恢复/刷新、
RuntimeService 和 Electron IPC 投影其 source。被取出执行时，持久化 user 消息携带
`backgroundSource: { agentId, title }`，保存在 transcript 元数据中，并以独立的来源徽标和气泡样式渲染。

## 4. 工具、RPC 与桌面 UI

`BackgroundAgent` 是中等风险内置工具，没有 `planSafeActions`（Agent 模式沿用正常权限；Plan 和 Goal 拒绝）。其描述写明后台智能体会周期性醒来并向本会话回报。动作：

| 动作 | 参数 |
|---|---|
| `create` | `title`、`instructions`、`trigger { kind, spec? }` |
| `update` | `id`，可选 `title`、`instructions`、`trigger` |
| `pause` / `resume` / `stop` / `run_now` | `id` |
| `list` | 无 |

工具从可信传输参数取得所属会话，并且只操作该会话拥有的智能体；未知参数以
`INVALID_ARGUMENT` 拒绝，第九个智能体返回 `LIMIT_EXCEEDED`。

RPC 方法：`backgroundAgent.list`、`backgroundAgent.get`、`backgroundAgent.create`、
`backgroundAgent.update`、`backgroundAgent.pause`、`backgroundAgent.resume`、
`backgroundAgent.stop`、`backgroundAgent.runNow`、`backgroundAgent.delete`，以及 runner 内部使用的 `backgroundAgent.due`、`backgroundAgent.beginRun`、
`backgroundAgent.finishRun`、`backgroundAgent.failRun` 和
`backgroundAgent.lookupInternal`。受追踪的变更操作还接受可选的 `now` 时间戳以便确定性调用。Electron IPC 暴露 `backgroundAgentList`、`backgroundAgentCreate`、
`backgroundAgentUpdate`、`backgroundAgentPause`、`backgroundAgentResume`、
`backgroundAgentStop`、`backgroundAgentRunNow` 和 `backgroundAgentDelete`。运行中的智能体在活动 turn 结束前不能删除。

会话顶栏有后台智能体按钮，打开绑定当前会话的对话框。对话框列出标题、状态、触发方式、上次/下次运行时间、运行次数、最近错误和最近报告，每行提供立即运行、暂停、恢复、停止、删除操作，并提供标题、指令、触发方式和触发参数的简单新建表单。文案覆盖九套语言。后台报告在 transcript 中显示来源智能体标题和 id，并带有区别于普通用户消息的徽标。
