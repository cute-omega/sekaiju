# 26. 共享沙盒工作区与共享浏览器

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/26-shared-sandbox) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- Status: implemented (schema v32)
- 范围：宿主拥有的共享沙盒工作区、会话工作区绑定、目录快照重置、共享沙盒浏览器窗口、`Browser` 工具、Electron IPC 以及沙盒页面。
- 相关：
  [03-tools-and-permissions.md](/zh-CN/spec/03-runtime/03-tools-and-permissions)、
  [04-data-storage.md](/zh-CN/spec/03-runtime/04-data-storage)、
  [06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、
  [16-tool-result-limits.md](/zh-CN/spec/03-runtime/16-tool-result-limits)。

## 1. 语义与隔离边界

沙盒是用户与 Agent 共同使用的共享工作区。它的隔离范围只有两个面：由宿主持有的文件系统根目录，以及独立的持久浏览器 profile。它**不是**虚拟机、不是容器，也不是操作系统级进程隔离。Bash 等工具仍以用户进程运行；外部路径沿用既有权限流程；沙盒不会阻止网络请求、子进程，也不会阻止通过显式授权访问根目录之外的路径。

每个沙盒拥有固定根目录 `<data_dir>/sandboxes/<id>/`。绑定到沙盒的会话把该目录作为 Read、Glob、Grep、Write、Edit 和 Bash 的工作区根目录，因此相对路径落在沙盒内部；沙盒与会话 scratch 之外的路径继续遵循既有外部路径权限规则。普通项目会话与临时会话保持不变。

重置会把沙盒根目录恢复到初始空快照：丢弃创建以来写入根目录的所有文件、目录以及被忽略/未跟踪的产物，并移除根目录内产生的 `.git` 元数据。它不会删除指向该沙盒的会话，不会退出共享浏览器或清除 `persist:sandbox-browser` 中的 Cookie，也无法撤销外部网络副作用或通过显式授权写到根目录之外的文件。

归档后沙盒不能再打开新会话或执行浏览器动作。记录和文件仍保留在磁盘上；已有会话保留其绑定和文件根目录。

## 2. 存储与宿主 RPC（schema v31 → v32）

Schema v32 新增 `sandboxes` 表，包含 `id`、`name`、`root_path`、`created_at`、`updated_at` 和可空的 `archived_at`，并给 `sessions` 增加可空的 `sandbox_id`（`ON DELETE SET NULL`）以及绑定会话索引。迁移先备份 v31 数据库，再幂等创建表和列，并在一个事务中写入 `user_version = 32`。

| 列 | 类型 | 含义 |
|---|---|---|
| `id` | TEXT PK | UUID，同时作为 `<data_dir>/sandboxes/` 下的目录名 |
| `name` | TEXT | trim 后 1..80 个字符，不含 NUL 或换行 |
| `root_path` | TEXT UNIQUE | 规范的 `<data_dir>/sandboxes/<id>` 路径 |
| `created_at` | INTEGER | 创建时间（毫秒） |
| `updated_at` | INTEGER | 最近重命名、重置或归档时间（毫秒） |
| `archived_at` | INTEGER | 活跃时为 NULL；归档后为归档时间戳 |

创建时建立根目录，并使用现有 `session_states` 目录 git 快照能力记录空初始快照（不新建第二套快照系统）。快照仓库标识为 `sandbox-<id>`；初始 commit 与 tree 保存在 `kv` 的 `sandbox` 命名空间下 `initial:<id>` 中。

宿主 RPC 方法：

| 方法 | 输入 | 结果 |
|---|---|---|
| `sandbox.create` | 可选 `name` | 创建根目录与初始快照后返回 `{ sandbox }` |
| `sandbox.list` | 无 | `{ sandboxes }`，活跃在前、归档在后，按最近更新倒序 |
| `sandbox.rename` | `sandboxId`、`name` | `{ sandbox }`；已归档沙盒拒绝重命名 |
| `sandbox.reset` | `sandboxId`、`confirmed: true` | `{ sandbox, delta }`；缺少确认返回 `SANDBOX_CONFIRMATION_REQUIRED` |
| `sandbox.archive` | `sandboxId` | `{ sandbox }`；已归档时保持幂等 |
| `sandbox.openSession` | `sandboxId` 以及可选标题/模型/模式参数 | 返回绑定到该沙盒的 `{ session }`；已归档返回 `SANDBOX_ARCHIVED` |
| `sandbox.location` | `sessionId` 或 `sandboxId` | 返回 `{ path }` 供 Electron 启动链路使用；不作为沙盒根目录内的渲染器控制暴露 |

只有绑定到该沙盒的会话都没有运行中 turn 时才能重置（否则返回 `SANDBOX_BUSY`）。重置通过现有目录快照恢复路径把当前树恢复到初始树，清理剩余的忽略或未跟踪条目，并校验结果树哈希。

## 3. 共享浏览器窗口

Electron main 按沙盒 id 为每个沙盒至多持有一个 `BrowserWindow` 和一个页面 `WebContentsView`。页面使用持久、非无痕的独立分区 `persist:sandbox-browser`；登录 Cookie 与会话存储在重启后保留，并由沙盒浏览器窗口共享。用户地址栏与 Agent 的 `Browser` 工具操作同一个页面 `WebContents`，因此工具导航会通过页面事件同步地址栏，用户导航对下一次工具调用可见。地址栏只接受 http(s) URL；file、data 和 javascript URL 会被拒绝。

宿主使用共享契约中的 `SANDBOX_BROWSER_TOOLBAR_HEIGHT` 在页面上方渲染窄工具栏。CDP 调用沿用随应用打包的浏览器插件使用过的 `BrowserCdp` 白名单；Cookie、存储、目标与 fetch 拦截方法仍不可用。新窗口会被拒绝，http(s) 弹窗会导航同一个共享页面。

## 4. Browser 工具契约

`Browser` 是中等风险内置工具，仅当会话绑定到活跃沙盒时注册到 agent runtime。没有沙盒的会话不会获得该工具；直接调用返回 `CAPABILITY_UNAVAILABLE`。宿主在权限评估前校验每个调用，并通过宿主通知桥把规范化请求发送给 Electron。

| 动作 | 参数 | 权限 |
|---|---|---|
| `navigate` | `url`（http/https） | 自动放行 |
| `back` / `forward` / `reload` | 无 | 自动放行 |
| `screenshot` | 无 | 自动放行；返回顶层 `images` 块 |
| `read_page` | `format`：`text`、`links` 或 `dom` | 自动放行；内容截断到 20KB |
| `click` | `selector` 或 `text` 二选一 | 需要审批 |
| `type` | `selector`、`text`（非空，最多 10000 字符） | 需要审批；transcript 与审计只保留长度和 3+3 掩码 |
| `key` | `combo` 组合键，例如 `ctrl+a`、`shift+tab`、`Enter`、`F5` | 需要审批 |

`screenshot` 按现有 Read 图片约定返回内联图片块；页面文本与 base64 载荷不会进入日志或审计记录。`read_page` 在 Electron 与 host-core 两端都把 UTF-8 文本限制在 20KB 内，截断时设置 `truncated: true` 并附带标记。审计记录（`tool_execute`、`tool_denied`、`tool_aborted`）携带 `browser` 摘要，包含动作、脱敏后的目标细节、输入文本掩码、结果、错误码与耗时。输入文本也会从 transcript 工具参数中脱敏，方式与 Computer 工具一致。

在 Plan 和 Goal 模式下只有自动放行动作会被准入；click、type 和 key 在任何审批提示前即被拒绝。`permissions.evaluate` 使用相同的动作分类。中止或超时返回 `TOOL_ABORTED` 或 `TOOL_TIMEOUT`，并向 Electron 发送 `browser.abort`。

## 5. 桌面 UI 与 IPC

Electron IPC 暴露 `sandboxList`、`sandboxCreate`、`sandboxRename`、`sandboxReset`、`sandboxArchive`、`sandboxOpenSession`、`sandboxBrowserOpen`、`sandboxBrowserClose`、`sandboxBrowserGetState`、`sandboxBrowserNavigate` 和 `sandboxBrowserAction`，以及供浏览器外壳窗口使用的 `sandboxBrowserState` 事件。

侧栏底部新增沙盒入口，打开沙盒页面。页面显示每个沙盒的名称和创建时间，提供打开会话、共享浏览器、重命名、重置和归档操作，并提供新建表单。重置需要两步：行内按钮打开确认对话框，只有显式确认动作才会以 `confirmed: true` 调用 `sandbox.reset`。已归档行单独列出且操作禁用。打开会话会创建绑定沙盒的会话并切换到聊天；该会话激活期间，会话顶栏显示「沙盒中」徽标。全部新增文案覆盖九套随应用发布的语言。
