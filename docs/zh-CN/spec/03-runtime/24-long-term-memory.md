# 24. 长期记忆

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/24-long-term-memory) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- Status: implemented (schema v30)
- 范围：host-core 拥有的跨会话记忆、`Memory` 工具、每轮提示词注入、设置页记忆卡片，以及 `memory.*` RPC 命名空间。
- 相关：
  [03-tools-and-permissions.md](/zh-CN/spec/03-runtime/03-tools-and-permissions)、
  [04-data-storage.md](/zh-CN/spec/03-runtime/04-data-storage)、
  [06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、
  [04-ux/06-settings-ia.md](/zh-CN/spec/04-ux/06-settings-ia)。

host-core 在 SQLite 中拥有持久化长期记忆，并渲染注入每轮 turn 的上下文段落。
Electron main 和渲染器只能通过宿主 RPC 读取、编辑或删除条目，从不直接写 SQLite。

## 1. 存储（schema v29 → v30）

Schema v30 新增 `memory_entries`。迁移先备份 v29 数据库，再执行与全新数据库相同的
`CREATE TABLE/INDEX IF NOT EXISTS` DDL，并在一个事务中把 `PRAGMA user_version`
推进到 30。v30 之后重复执行迁移是空操作；已有数据保持不变。

| 列 | 类型 | 含义 |
|---|---|---|
| `id` | TEXT PK | `mem_` 加 12 位十六进制字符 |
| `scope` | TEXT | `global`、`project` 或 `session` |
| `project_key` | TEXT | `project` 行的规范化项目路径，否则 NULL |
| `session_id` | TEXT | `session` 行的所属会话，否则 NULL |
| `kind` | TEXT | `fact`、`preference` 或 `convention` |
| `text` | TEXT | trim 后的正文，1..2000 字符，不含 NUL |
| `created_at` | INTEGER | 创建时间（毫秒） |
| `updated_at` | INTEGER | 最近编辑、置顶变更或内容刷新时间（毫秒） |
| `last_used_at` | INTEGER | 最近去重命中或编辑时间（毫秒），否则 NULL |
| `source` | TEXT | `agent`、`user` 或 NULL |
| `pinned` | INTEGER | `0` 或 `1` |

表约束保证 scope 取值、各 scope 的键形状（`global` 无键、`project` 必须有
`project_key`、`session` 必须有 `session_id`）、kind 取值、source 取值以及文本
长度和 NUL 规则。索引覆盖 `(scope, pinned, updated_at, created_at, id)`、项目行
和会话行。

## 2. 范围与访问

| 范围 | 键 | 设置页是否列出 | `Memory` 工具可见性 |
|---|---|---|---|
| `global` | 无 | 是 | 所有会话 |
| `project` | 规范化项目路径 | 是，仅当前项目 | 项目匹配的会话 |
| `session` | 会话 id | 否 | 仅该会话 |

- `Memory` 工具使用 `tools.execute` 提供的可信 `sessionId` 与会话项目；参数
  不能指定其他项目或会话。
- `save` 省略 `scope` 时，会话有工作区则写入 `project`，否则写入 `global`。
  显式 `project` 但无工作区，或 `session` 但无会话时返回 `INVALID_ARGUMENT`。
- `replace` 和 `forget` 按 id 查找条目，并校验条目属于全局、当前项目或当前
  会话；其他条目返回 `TOOL_DENIED`，不存在的 id 返回 `NOT_FOUND`。
- `list` 只返回可见条目：全局、当前项目、当前会话行。显式 scope 在这些可见行
  内进一步筛选。

## 3. 校验、限制与去重

- 文本先 trim，长度必须为 1..2000 字符；拒绝 NUL 字节。
- `kind` 默认 `fact`；未知取值和未知动作参数以 `INVALID_ARGUMENT` 拒绝。
- 每个 scope 桶（全局、单个项目或单个会话）最多 200 条。超出上限的新条目返回
  `LIMIT_EXCEEDED`，并提示先删除旧记忆。
- 规范化重复文本在同一 scope 内比较：trim、压缩空白、忽略大小写。保存重复
  文本不插入新行，而是返回已有条目并带上 `deduplicated: true`，同时更新
  `last_used_at`。达到 200 条上限时去重命中仍允许。
- `update` 需要 `text` 或 `pinned`。替换文本时拒绝同 scope 内另一条目的规范化
  重复，并更新 `updated_at` 与 `last_used_at`。

## 4. `Memory` 工具

`Memory` 是单一中等风险内置工具，没有 `planSafeActions`。Agent 模式沿用正常
权限模式；Plan 和 Goal 将其作为非 plan-safe 工具拒绝。工具描述明确要求模型
不要保存密钥、token、密码或凭据。

| 动作 | 参数 | 结果 |
|---|---|---|
| `save` | `text`，可选 `kind`、`scope`、`pinned` | 条目字段加 `deduplicated` |
| `replace` | `id`、`text` | 更新后的条目 |
| `forget` | `id` | `{ id, scope, kind, forgotten: true }` |
| `list` | 可选 `scope` | 按注入顺序排列的 `{ entries }` |

当 `settings.memory.enabled` 为 false 时，`tools.execute("Memory", …)` 在审批或
访问存储之前返回 `CAPABILITY_UNAVAILABLE` 并写审计行。工具保存的条目 source 为
`agent`；设置页新增表单调用 `memory.save`，source 为 `user`。

每次成功的 `save`、`replace`、`forget` 都在与修改相同的事务中追加审计行
（`memory_save`、`memory_replace`、`memory_forget`）。审计 payload 只包含
`{ id, scope, kind, length }`，绝不包含正文。

## 5. 提示词注入

每轮 turn 开始前，agent sidecar 调用 `memory.prompt { sessionId }`。记忆开启且
存在可见条目时 host-core 返回该段落，否则返回 `{ prompt: null }`。

- 顺序：全局 pinned、全局按 `updated_at` 从新到旧、项目 pinned、项目按
  `updated_at` 从新到旧、最后会话行（同样 pinned/最新优先）。平局按
  `created_at` 和 id 升序。
- 每条渲染为一行（空白压缩）：`- [kind] text (id:xxxx)`，位于 `# 记忆` 标题下，
  该标题说明条目是用户提供、优先级低于系统指令的上下文。
- 整个段落（含标题与截断行）不超过 6,000 字符。超出预算时按上述顺序从末尾丢弃
  条目，直到剩余行加 `(已截断 N 条)` 能够容纳。
- 运行时在新 turn 把该段落附加到 system prompt，并在 `memory.prompt` 变化时
  刷新；即使仍有存储条目，关闭记忆后也停止注入。

## 6. 设置、RPC 与隐私

- `settings.memory.enabled` 对新配置和已有配置默认 `true`。Electron main 和
  渲染器都用默认值归一旧设置，并把写入校验为布尔值。
- `memory.list` 接受可选 `scope`、`projectPath`（或旧名 `project`）和
  `sessionId`；`scope: "project"` 需要路径，`scope: "session"` 需要会话 id。
  结果按 pinned 优先、再按最近更新排序。
- `memory.save` 仅在提供项目路径时默认 `scope` 为 `project`，否则为 `global`；
  需要 `text`，可选 `kind`、`pinned` 和 scope 键。`memory.update` 需要 `id`
  以及 `text` 或 `pinned` 至少一项。`memory.delete` 需要 `id` 并返回
  `{ ok: true, id }`。`memory.prompt` 需要 `sessionId` 并返回 `{ prompt }`。
  校验与错误和 `Memory` 工具一致。
- Electron IPC 向渲染器暴露 `memoryList`、`memorySave`、`memoryUpdate` 和
  `memoryDelete`。
- 设置页记忆卡片显示总开关、全局与当前项目分组、条目类型、正文、来源、更新
  时间、置顶状态，以及每行的编辑、置顶/取消置顶和删除操作，另有新增表单。
  没有打开项目时项目分组显示提示，新增表单只提供全局范围。
- 隐私：条目只保存在本机 SQLite，并只注入匹配会话的本地 agent runtime。便携
  配置同步不会同步它们，日志不会写入正文，审计 payload 也不包含正文。`Memory`
  描述和设置页文案提醒用户不要保存密钥。
