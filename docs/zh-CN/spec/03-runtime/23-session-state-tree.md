# 23. 归元千树 — 会话状态树（原始设计记录与差距分析）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/23-session-state-tree) 一一对应的文档。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- 状态：**阶段 1–7 与阶段 8a 网页访问已实现**
- 日期：2026-12-25
- 产品名：**归元千树**（Guiyuan Qianshu；英文/技术标识继续使用 `state tree`、`session_states`、`session.tree` 等）
- 范围：把用户的原始状态机设计与当前 `feat/session-tree` 实现逐项比对，并记录分期实现方案。
- 相关文档：[10-session-state-machine.md](/zh-CN/spec/03-runtime/10-session-state-machine)、
  [04-ux/08-component-spec.md](/zh-CN/spec/04-ux/08-component-spec) §20C、
  [06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、ADR 0043、ADR 0329。

归元千树把整个 agent 会话看作由若干不可变状态组成的状态机：一个状态是 agent 上下文与其外部资源状态的组合。名字中的“归元”指回到不可变快照，“千树”指根在顶端的状态树。上下文、目录快照以及把二者固定下来的不可变状态节点三位一体；同一节点分出的不同分支是彼此平行的世界，用户可以随时切换和探索。

阶段 1–7 实现了下文所述存储、只读 RPC、独立状态树窗口、带目录/转录恢复与漂移确认/备份状态的事务式切换、`directory-git` provider 加固、旧会话惰性导入、保留窗口/GC 覆盖、从任一不可变状态派生独立会话，插件提供的非目录资源 provider（捕获、diff、恢复、预览摘要、漂移冲突、fork 共享状态和显式 incomplete 语义），以及真正的会话环境覆盖层 provider：每个 provider 拥有自己的覆盖层条目，host-core 把它们应用到 Bash 子进程、通过 provider 回调快照，并在状态切换/fork 时恢复。

## 0. 用户原始设计（原话）

> 这个项目的最初设计是把整个agent的会话变成一个由若干不可变状态（既包括上下文，也包括外部资源）构成的状态机，并在单独的窗口里显示状态相关关系。如果从一个节点出发，只有上下文增加而外部资源不变，则构成状态树上的一条平行边；从一个节点出发造成了外部资源变化，则新的节点应该在树向下（树根在最顶端）长出的一层。用户可以通过鼠标悬浮预览节点状态摘要，然后双击切换到任何一个节点状态，尝试无数种可能。这个agent想起一个类似寻道大千的名字，突出状态树的特点

按原话拆解与当前范围解释：

1. 整个 agent 会话是由若干不可变状态构成的状态机。
2. 每个状态快照同时包含 agent 上下文与外部资源。
3. 用单独的窗口显示状态之间的关系。
4. 从一个节点出发只增加上下文、外部资源不变时，形成状态树上的**平行边**。
5. 从一个节点出发造成外部资源变化时，新节点在树中**向下一层**长出；树根在最顶端。
6. 鼠标悬浮节点时预览该节点的状态摘要。
7. 双击节点即可切换到该状态，从而尝试无数种后续可能。
8. 产品名已确定：**归元千树**。

**外部资源范围决定（按阶段 6 更新）：** 内置 provider 仍用 git 快照**一个受管目录**。阶段 6 增加声明的插件资源 provider 处理非目录资源（例如笔记文件或数据库状态）：每个 provider 在宿主提供的存储目录下捕获、比较并恢复不透明快照；不可用或无桌面运行时的 provider 降级为 `unmanaged`，同时保留既有目录行为。没有声明 provider 的资源仍为 `unmanaged`。

## 1. 当前仓库实际实现

当前 `feat/session-tree` 是一个**重生成历史会话树对话框**，不是原设计中的“上下文 + 外部资源”不可变状态机。

### 1.1 当前 `session.tree` 读模型与对话框

- `crates/host-core/src/session_tree.rs` 读取单个会话，返回
  `{sessionId, leafId, running, messages, compactions, branches, truncated}`。
  `messages` 是实时线性转录，`compactions` 是上下文压缩检查点链，
  `branches` 按 `rootUserId` 聚合 `message_revisions` 中用户轮次的重生成分支。
- 归档变体存于 `sessions/<id>.revisions.jsonl`，由 `message_revisions` 建索引；
  切换走已有的归档后 `session.activateRevision` 路径，重写实时转录。派生复用
  `session.fork`，以实时消息作为 `throughMessageId`。
- `apps/desktop/src/components/SessionTreeDialog.tsx` 是主窗口内的模态浮层，由
  会话顶栏的分支图标打开；`apps/desktop/src/features/session-tree/layout.ts`
  把线性转录放在第 0 列，把 compaction 挂在对应行下方，并把每个重生成家族
  放在右侧列中。
- 节点交互为单击选中，再点“切换到此分支 / 从这里继续 / 从此处派生会话”按钮；
  没有悬浮摘要，也没有双击切换。
- `docs/spec/03-runtime/10-session-state-machine.md` 是另一个概念：它描述
  session/turn 生命周期和 Plan/Goal 运行模式状态迁移，不定义不可变会话快照状态。

### 1.2 逐项差距

| 原始设计要求 | 当前实现 | 差距 |
|---|---|---|
| 整个会话 = 不可变状态组成的状态机 | 实时可变转录 JSONL + SQLite 索引；`message_revisions` 只归档用户轮次的重生成分支 | 没有不可变状态节点或整会话状态快照，只保留重生成变体 |
| 状态 = 上下文 + 外部资源（当前范围为一个目录的 git 状态） | `session.tree` 只建模转录消息与 compaction 检查点；每个状态没有目录快照 | 目录资源状态不在状态模型、快照或恢复路径中 |
| 单独窗口 | 主窗口内通过 portal 渲染的模态 `SessionTreeDialog` | 没有独立窗口、独立路由或窗口级会话绑定 |
| 仅上下文增加 = 平行边 | 布局行按消息位置纵向排列；重生成家族用右侧列与 `branch` 边；资源变化不可见 | 边没有按资源是否变化分类；纵向位置也不是资源层级 |
| 外部资源变化 = 向下一层，根在顶端 | 消息行向下；没有资源迁移或深度计算 | 需要新的资源感知布局，现有布局无法表达该规则 |
| 鼠标悬浮预览状态摘要 | 无悬浮/焦点预览；先单击选中，右侧详情栏显示内容 | 需要懒加载预览接口与悬浮/焦点浮层 |
| 双击切换到任意节点状态 | 单击选中后点按钮调用 `session.activateRevision`；只有归档重生成变体可切换，消息和检查点不可切换 | 没有任意状态切换、没有双击路径、没有目录恢复 |
| 尝试无数种可能 | 只有重生成变体和 session fork；切换只重写转录 | 没有从任意状态分支的模型，不能恢复目录资源，也没有安全探索闭环 |
| 以状态树为特点的产品名“归元千树” | 界面文案是通用的“会话树 / Session tree” | 本次仅确定设计名称，运行时文案待实现时调整 |

### 1.3 可复用的现有能力

| 现有资产 | 已有能力 | 限制 / 复用方式 |
|---|---|---|
| `crates/host-core/src/transcripts.rs` 与 `sessions.rs` | 规范的 `MessageRecord` / `CompactionRecord`、原子 JSONL 追加、转录/索引锁、消息 ID 稳定重写 | 上下文快照可引用规范化的消息/压缩记录 blob，避免重复复制不断增长的转录；`.revisions.jsonl` 已经证明复制增长后缀会呈二次增长，应使用内容寻址/增量上下文清单 |
| `message_revisions`、`session.tree`、`SessionTreeDialog` | 可工作的读模型 RPC、纯布局、i18n 键、守卫、测试、对话框外壳 | 可保留为**旧重生成历史视图**，并作为新状态树只读窗口的起点；不要直接复用它当前的语义 |
| `crates/host-core/src/review.rs` 与 `review-changes/` | 对 `Write`/`Edit` 捕获工具调用前的文件字节、前后哈希、16 MB 可逆快照、after-hash 不匹配时阻止回滚、`review.rollback` 恢复单文件或删除新建文件 | 可复用哈希/冲突/原子恢复思路；但单独不够：只覆盖一次工具调用的单文件、只处理 `Write`/`Edit`、有大小限制、不覆盖完整目录或 Bash 修改 |
| `session_worktrees`（ADR 0329） | 可选的隔离会话拥有独立 git worktree/分支、host 管理的 git 执行器、merge/sync/清理 | 可复用其 host 管理的 git 执行约定来做目录快照；它当前是每会话一个 worktree，不是每个状态一个快照 |
| `attachments/` 与 `sessions/fork_files.rs` | 内容寻址的附件 blob；fork 复制并重写会话 scratch 中被引用的粘贴输入 | 可复用于上下文中的附件/scratch 引用；它们不属于目录资源快照 |
| `sessions.rs` 的消息替换/激活/fork 辅助函数与 host-core 锁/RPC 模型 | SQLite、转录文件、工作区解析、会话守卫和原子操作的唯一 host 拥有者 | 状态切换应沿用 host-core 所有权与会话级锁，在同一发布步骤里恢复上下文与目录 |
| `features/session-tree/layout.ts`、`actions.ts`、共享 `SessionTree` 类型、各语言文案 | 纯布局、纯守卫谓词、可测动作规则、九套本地化目录 | 可复用布局/边渲染基础，但要为资源深度与平行边重写布局语义；保留旧契约与测试通过 |

### 1.4 现有组件未覆盖的硬差距

- 没有 `state` 实体、不可变快照存储、状态树边或当前状态游标。
- 没有在持久 agent 步骤上触发捕获的钩子，也没有捕获失败/缺口语义。
- 没有每状态的持久目录快照、通过 git 恢复的能力，也没有“目录未变/目录已变”的分类。
- 没有上下文与目录资源的事务式恢复，没有对工作区漂移的冲突检测，也没有切换中途崩溃的恢复日志。
- 没有独立 Electron 窗口、悬浮预览 API 或双击状态切换。
- `review.rollback` 不是状态恢复：它只是一次消息级单文件回滚，不恢复对话上下文或完整目录。
- 非目录资源（数据库、API、MCP/browser 状态、进程、网络服务）在最初记录时还没有 provider 契约；阶段 6 增加声明的插件资源 provider（§2.5）。没有 provider 的资源仍为 `unmanaged`。

## 2. 目标设计（归元千树）

### 2.1 定义与不变量

- **状态节点**：一个不可变快照引用加上不可变元数据。写入后，其上下文清单、目录快照引用和摘要不可再改。
- **迁移边**：新的持久 agent 步骤产生新状态时创建；树投影中每个子节点有一个父节点，根节点是初始会话快照并位于最顶端。
- **仅上下文变化（`context` 边 / 平行边）**：新状态的目录树哈希与父节点相同，并且每个受管且完整的插件资源 provider 都报告 `changed: false`；子节点保持父节点的 `resourceDepth`，在同一层作为平行边/兄弟节点绘制。
- **资源变化（`resources` 边 / 向下边）**：受管目录的 git 树哈希与父节点不同，或有受管插件 provider 报告 `changed: true`；子节点 `resourceDepth = 父节点 + 1`，绘制在下一层。
- **当前游标**：`currentStateId` 是可移动指针，不修改任何状态。切换到节点 X 只把游标设为 X，并让实时转录和受管目录匹配 X；下一次 agent 步骤在 X 下创建新的子节点。
- **捕获完整性**：只有上下文和目录快照都已持久化并校验通过的状态才是 `complete`；捕获失败要显式标记（`incomplete`/缺口），不能静默当作可切换目标。
- **安全不变量**：恢复旧状态绝不能恢复旧的权限授予、密钥或安全策略；这些始终使用当前会话/应用策略。上下文快照只记录模型/模式等上下文配置，不携带更弱安全配置。

### 2.2 存储模型

SQLite 继续只做 host-core 索引，大块不可变字节放在数据库外：上下文记录 blob 放在 host 管理的内容寻址存储中，目录快照作为 git 对象放在**host 管理的快照 git 仓库**中（绝不写入用户项目 `.git` 的 refs/index）。

```text
<data_dir>/state-snapshots/
  objects/sha256/<hash>          # 规范化的上下文消息/压缩字节
  contexts/<contextSnapshotId>.json
  git/<sessionId>.git/           # host 管理的目录快照 git 对象库
```

SQLite 新增表（新迁移，增量；旧数据库可无损打开）：

```sql
CREATE TABLE session_states (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_state_id       TEXT REFERENCES session_states(id),
  edge_kind             TEXT NOT NULL, -- root | context | resources
  resource_depth        INTEGER NOT NULL,
  context_snapshot_id   TEXT NOT NULL,
  resource_snapshot_id  TEXT NOT NULL,
  resource_tree_hash    TEXT NOT NULL, -- git 树哈希；用于快速相等判断
  capture_status        TEXT NOT NULL, -- complete | incomplete
  transition_kind       TEXT,          -- user | assistant | tool | compaction | switch-branch
  summary_json          TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX idx_session_states_session_created
  ON session_states(session_id, created_at, id);

CREATE TABLE session_state_resources (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,       -- 捕获该快照的会话；不设 FK（fork 会共享）
  provider        TEXT NOT NULL,       -- 内置：directory-git；插件键 plugin:<pluginId>:<providerId>
  root_key        TEXT NOT NULL,       -- 受管目录的规范化身份
  commit_hash     TEXT NOT NULL,       -- host 快照仓库中的快照提交；provider 行为 ''
  tree_hash       TEXT NOT NULL,       -- 目录状态的 git tree 对象；provider 行为 ''
  created_at      INTEGER NOT NULL,
  snapshot_ref    TEXT NOT NULL DEFAULT '', -- 插件不透明快照引用（schema v27）
  status          TEXT NOT NULL DEFAULT 'complete', -- complete | unmanaged | incomplete（schema v27）
  summary_json    TEXT NOT NULL DEFAULT '{}'        -- 有界 provider 摘要（schema v27）
);
CREATE INDEX idx_session_state_resources_session
  ON session_state_resources(session_id);

CREATE TABLE session_state_provider_resources (
  state_id             TEXT NOT NULL REFERENCES session_states(id) ON DELETE CASCADE,
  provider             TEXT NOT NULL,
  resource_snapshot_id TEXT NOT NULL REFERENCES session_state_resources(id) ON DELETE CASCADE,
  PRIMARY KEY (state_id, provider)
);
CREATE INDEX idx_session_state_provider_resources_resource
  ON session_state_provider_resources(resource_snapshot_id);

CREATE TABLE session_state_env_overlays (
  session_id   TEXT NOT NULL,       -- 所属会话（随 sessions 删除）
  provider_key TEXT NOT NULL,       -- plugin:<pluginId>:<providerId>
  name         TEXT NOT NULL,       -- ^[A-Za-z_][A-Za-z0-9_]*$
  value        TEXT,                -- NULL 表示明确删除该变量
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, provider_key, name)
);

CREATE TABLE session_state_heads (
  session_id       TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  current_state_id TEXT NOT NULL REFERENCES session_states(id),
  updated_at       INTEGER NOT NULL
);
```

- `ContextSnapshot`：按顺序引用规范化消息/压缩 blob（`kind + recordHash`），加上有界的会话上下文配置摘要（相关的 provider/model/thinking/mode）和摘要元数据。新状态共享未变消息 blob，只追加增量引用，不复制整份转录。
- `ResourceSnapshot`（`provider = directory-git`）：一个受管目录根的不可变 git tree（及其 host 快照提交）。该根是会话工作区目录（项目目录、隔离会话 worktree，或临时会话的 scratch 目录），由 `root_key` 标识；本期一个会话状态引用一个目录快照。SQLite 行只存哈希与元数据，文件字节存于 git 对象库。
- 上下文清单写入采用临时文件 + fsync + 原子 rename；git 对象写入与 commit/tree 发布必须先于 SQLite 状态行/head 更新。启动时清理孤立临时文件/对象和快照仓库，并执行保留/GC：列表返回最近最多 1000 个状态（超出时 `truncated`），启动 GC 删除未被任何状态引用的上下文清单/对象、未被任何状态或 `session_state_provider_resources` 链接引用的资源行、不再被活跃会话或具有 `commit_hash` 的可达资源行需要的快照仓库，以及不再被可达状态引用的快照 ref/提交；仍被可达状态或活跃会话 head 引用的对象绝不删除。派生会话共享源会话的上下文清单与资源行，并通过相对 git alternate 链接源快照仓库，因此删除源会话只移除它自己的转录与不可达数据；共享的清单、资源行和仓库会保留到最后一个引用状态消失。删除会话时仅在其不再被引用后删除该会话自身的快照树/仓库。
- **schema v27 provider 行**：`session_state_resources.snapshot_ref`、`status` 与 `summary_json` 在同一张表保存插件 provider 结果（目录行仍为 `provider = directory-git`、空 `snapshot_ref`、`status = complete` 与 `{}` 摘要）。`session_state_provider_resources` 为每个状态按 `provider` 关联一行 provider 资源；fork 根复制这些链接，使共享 provider 行在源会话删除和 GC 后仍保留到最后一个引用状态消失。目录仓库保留只考虑被 `session_states.resource_snapshot_id` 引用且 `commit_hash` 非空的行。
- **schema v28 环境覆盖层**：`session_state_env_overlays` 按 `(session_id, provider_key, name)` 保存某 provider 的会话环境覆盖层；`value = NULL` 表示明确从 Bash 子进程中删除该变量。写入校验每个 `(session_id, provider_key)` 最多 128 项、名称匹配 `^[A-Za-z_][A-Za-z0-9_]*$`、值最多 8192 字节，并直接拒绝禁键而不是悄悄丢弃：`PATH`、`PATHEXT`、`COMSPEC`、`SYSTEMROOT`、`WINDIR`、`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP`、`TMPDIR`、`SHELL`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_INSERT_LIBRARIES`、`DYLD_LIBRARY_PATH`、`NODE_OPTIONS`、`BASH_ENV`、`ENV`、`PS4`、`PROMPT_COMMAND`、`PYTHONSTARTUP`、`PYTHONPATH`、`RUBYOPT`、`PERL5OPT`、`GIT_CONFIG_GLOBAL`、`GIT_CONFIG_SYSTEM`、`GIT_CONFIG_COUNT`，以及任何 `PI_` 前缀（大小写不敏感）。整组替换在一个 SQLite 事务中先删除旧行再插入新行。fork 会话在创建事务中复制源会话的覆盖层行。
- **插件快照存储所有权**：host-core 在调用前创建并传入
  `data_dir/state-snapshots/providers/<sanitizedPluginId>/<sanitizedProviderId>/`
  作为 `storageDir`。插件拥有该目录内的快照文件、校验、保留与清理；host-core 只拥有不透明 `snapshotRef`、有界摘要、SQLite 行与链接。宿主 GC 不删除 `storageDir` 内插件拥有的文件，因此取消注册或卸载的插件需自行回收其快照文件。
- `directory-git` 加固：单状态最多 10,000 个受管文件（超限标记 `incomplete` 并停止扫描，不阻塞会话）；嵌套 `.gitignore`、`.git/info/exclude` 与 `core.excludesFile` 通过 git 自身规则统一应用（被忽略文件既不进快照也不被恢复删除）；符号链接按链接对象记录且不跟随（目录链接也不展开），恢复时重建链接；submodule gitlink 与 LFS 指针记录在 `unmanaged` 中，恢复不改子模块 HEAD 或其内容；Windows 长路径由 git `core.longpaths` 与 `\\?\`/UNC 归一化处理；git 缺失、不可用或过旧时以 `GIT_UNAVAILABLE`/`GIT_TIMEOUT`/`GIT_VERSION_UNSUPPORTED` 等可观察错误降级，不 panic 也不破坏会话。
- 旧会话在首次 `session.states.list` 或 `session.states.switch` 时惰性导入：根状态来自当前转录与受管目录，前缀可解析的已归档重生成变体映射为 context 边子状态，重复调用幂等，导入失败只留下 incomplete 根状态且旧会话仍可正常读取。

### 2.3 目录快照与 git 恢复

- **捕获内容**：把受管目录的工作树状态保存为 git tree——已跟踪文件、已修改文件、已删除文件以及未跟踪且未忽略的文件。未提交改动原样包含；不向用户分支提交，也不修改用户的 `HEAD`、分支、index、reflog、hooks 或 remote。被忽略的文件（例如构建产物或 `node_modules`）以及 `.git` 内部不在快照中，在清单/摘要中列为 `unmanaged`。
- **如何快照**：host-core 沿用现有 host 管理的 git 执行约定（禁用 hooks 和 fsmonitor、有界超时），在 `data_dir/state-snapshots/git/<sessionId>.git` 的 host 快照仓库上操作。临时 index 扫描受管目录（`GIT_DIR` = 快照仓库，`GIT_WORK_TREE` = 受管目录），遵守工作区 ignore 规则，用 `git write-tree` 写出 tree，并用 `git commit-tree` 创建 host 快照提交作为锚点。得到的 `commit_hash` 与 `tree_hash` 写入 `session_state_resources` / `session_states`。未变 blob 由 git 自动去重。符号链接按 git symlink 存储；submodule gitlink/LFS 指针先记为 unmanaged，除非后续明确支持。
- **恢复做什么**：host-core 在 host 快照仓库内计算当前状态 tree 与目标状态 tree 的差异，只把路径变更应用到受管目录：从目标 git blob 通过临时文件 + rename 写入/替换文件，并删除只存在于当前状态 tree、不存在于目标状态 tree 的路径。绝不触碰 `.git`、被忽略文件或受管目录之外的路径。恢复前镜像日志和最终树哈希校验使崩溃后可恢复；目标 git 对象永不修改。
- **切换时的未提交改动**：已包含在某状态快照中的未提交/未跟踪未忽略改动，会像已提交内容一样被精确恢复。切换前，host-core 捕获当前目录的 tree 哈希并与**当前 head 状态**的 `resource_tree_hash` 比较。若不同（用户编辑文件、其他会话/进程写入，或相关 ignored/范围外改动），即工作区漂移：返回带变更路径的 `STATE_CONFLICT`，不覆盖任何内容。用户显式确认覆盖时，必须先把该漂移目录保存为新的备份状态/快照，绝不静默丢失未提交工作。
- **git 元数据如何处理**：快照恢复的是受管目录文件，不是用户的 git 分支/HEAD/历史。捕获时观察到的源分支/HEAD/commit 可作为展示/调试用的信息性摘要元数据记录，但切换不会移动分支或改写历史。在隔离会话自己的 worktree 内创建目录状态同样适用；跨 worktree 恢复不在初始 provider 范围内。

### 2.4 捕获边界与分类

- 只在持久 agent 边界捕获，绝不捕获流式 token：首个提示前创建根状态；用户消息提交后、助手消息完成后、compaction 后、工具结果提交后分别捕获。只读步骤在确认无变化后可复用父目录快照；任何可能修改受管目录的工具（`Write`、`Edit`、`Bash`、未知或外部工具）都要在下个步骤前做目录快照/比较。
- 捕获由 host-core 在转录持久化和工具完成后执行，并持有会话迁移锁。捕获失败时记录为带原因的 incomplete 状态；跨 incomplete 状态的切换会被拒绝，而不是静默丢失状态。
- `resourcesEqual(parent, child)` 比较受管目录的 git tree 哈希（并校验快照提交/tree）与每个受管且完整插件资源 provider 的 `changed` 结果。目录 tree 相等且所有受管 provider 未变化 → `context` 边；否则 → `resources` 边；上下文和资源都没变化时不创建状态。
- 扩展范围（阶段 6）：通过 `directory-git` 捕获一个受管目录快照，加上声明的插件非目录资源 provider（§2.5）。没有声明 provider 的资源（数据库、API、MCP/browser 服务、进程、网络服务、密钥）仍在摘要中显示为 `unmanaged`，不捕获也不恢复。

### 2.5 非目录资源的插件扩展点（阶段 6，已实现）

- **manifest 声明**：`contributes.stateResourceProviders` 每个插件最多 8 项，每项为 `{ id, title, capabilities }`：`id` 匹配 `[a-zA-Z][a-zA-Z0-9_-]{0,63}` 且在插件内唯一，`title` 为非空展示名，`capabilities` 为非空且无重复的 `capture | diff | restore | classify` 子集。任何非空声明都需要高风险 `state.resourceProvider` 权限，由 SDK 与 host-core 以既有 `PLUGIN_INVALID` 错误风格校验。只考虑已启用插件的 manifest；provider 键为 `plugin:<pluginId>:<providerId>`。文档镜像、devkit 检查与插件权限矩阵都将该权限列为高风险。资源 provider 插件声明 `requiresExtensions: ["sekaiju.stateResources/1"]`；未实现该扩展的宿主以 `EXTENSION_UNSUPPORTED` 拒绝加载，而不是装上一个缺少所需 API 的插件（见 [17-sekaiju-plugin-extensions.md](/zh-CN/spec/07-plugins/17-sekaiju-plugin-extensions)）。
- **运行时注册**：插件主入口通过 `pi.stateResources.registerProvider({ id, capture?, diff?, restore?, classify? })` 注册回调，并可调用 `unregisterProvider(id)`。注册的回调键必须属于 manifest 声明的能力，且声明了 `capture`/`diff`/`restore` 就必须提供对应回调（声明了 `classify` 回调也接受；`classify` 同时是能力声明，因为 capture/diff 结果通过 `changed` 与有界 `delta` 报告分类）。卸载、禁用、崩溃与删除会清除已注册 provider；Electron main 通过 RPC `stateResources.configure` 把实时声明与注册的交集推给 host-core，host-core 再与当前已启用 manifest 取交集。
- **回调输入**由 host-core 传入：`operation`、`sessionId`、`pluginId`、`providerId`、`rootKey`、`workspacePath`、`storageDir`、`targetStateId`（capture 时）、`parentSnapshotRef`（最近的完整祖先快照）、`targetSnapshotRef`（diff/restore 目标）、可用时的 `currentSnapshotRef`，以及 `environment`：该 provider 当前会话覆盖层条目 `Array<{ name, value: string | null }>`（按 name 排序；没有覆盖层时为空数组；`value: null` 为明确删除语义）。`capture` 与 `diff` 都会收到 `environment`；`restore` 也会收到当前覆盖层。回调在插件宿主进程运行并返回 `{ managed, changed, snapshotRef?, delta?, unmanaged?, environment? }`：`managed` 与 `changed` 为必需布尔值；`managed: true` 要求非空不透明 `snapshotRef`（≤2048 字符，不含 NUL/CR/LF）；`delta` 含 `added`/`modified`/`deleted` 路径列表（每列表最多 64 项、每项 512 字符、`truncated`）；`unmanaged` 含 `entries`（最多 64 项、每项 512 字符）、`truncated` 及可选 `note`；序列化结果限制为 1 MB。`environment` 可选；`restore` 返回时宿主用同一事务先删旧行再写新行，整组替换该 provider 的会话覆盖层（`[]` 清空，`value: null` 删除变量）；未返回则覆盖层不动。返回的 environment 条目同样经过名称/值/禁键校验，非法条目会使 provider 结果失败而不是写入。
- **捕获**：每个持久上下文捕获边界后，host-core 用各 provider 的活跃运行时调用所有声明 provider 的 `capture`。每个结果成为 `summary.resource.providers` 下的 `StateResourceProviderSummary`（未声明任何 provider 时该字段整体省略），并写入经 `session_state_provider_resources` 关联的 `session_state_resources` 行。`managed: true` 且 `changed: true` 会把迁移分类为 `resources` 边并增加 `resourceDepth`，即使目录未变化；根状态强制 `changed: false`。`managed: false` 记录 `unmanaged` 摘要。缺失、禁用或没有活跃运行时（包括没有桌面/插件运行时的 headless host-core）的 provider 记录为带说明的 `unmanaged`，不会使状态 incomplete，既有目录状态机行为保持不变。活跃 provider 失败、超时（每次调用默认 10 秒上界）、结果无效或形状非法时，该 provider 标记为带 `error` 的 `incomplete`，追加 `summary.captureError`，并把状态 `captureStatus` 标记为 `"incomplete"`，但不会丢失状态行或中止会话。快照文件由插件在 `storageDir` 下拥有；host-core 拥有行、链接、摘要与 GC 可达性。
- **会话环境覆盖层与 Bash 注入**：provider 可通过 `pi.stateResources.setEnvironment(providerId, entries)`（`entries: Array<{ name, value: string | null }>`；`[]` 清空；只允许 manifest 已声明且当前已注册的 provider，否则 `PLUGIN_INVALID`；要求活跃会话上下文与既有 `state.resourceProvider` 权限）管理自己的会话环境覆盖层。host-core 暴露 `stateResources.setEnvironment({ sessionId, pluginId, providerId, entries })` 与只读 `stateResources.getEnvironment({ sessionId })`；查询结果按 `providerKey` 分组并带 `pluginId`、`providerId` 与排序后的 entries。Bash 子进程环境为继承的宿主环境 + 宿主注入项（`PI_SCRATCH_DIR`、登录 PATH、worktree/委派 `extra_env`）+ 所有会话 provider 覆盖层（最后应用，按 `provider_key` 字典序、再按变量名排序）：字符串值设置变量，`null` 删除变量（可压过宿主注入的 `extra_env`）；禁键永远无法进入覆盖层。没有覆盖层行时 Bash 行为不变。覆盖层只保存覆盖值，绝不复制宿主进程环境中的凭据。
- **漂移与冲突**：switch/fork 对目标状态中每个受管且完整的 provider 快照调用 `diff`，传入实时工作区与 `targetSnapshotRef`。结果为 `changed: true`（或 `managed: false`）即算 provider 漂移，并返回与目录漂移同形的 `STATE_CONFLICT`（`kind: "resource_drift"`、`paths`、`changedPaths`、`treeHash`、`expectedTreeHash`），provider 键进入 `paths`，其 delta 合并进 `changedPaths`；目录与 provider 漂移合并为同一冲突。若需要某 provider 的快照但其声明/运行时/diff 能力不可用，switch/fork 以 incomplete 失败而不是跳过。
- **确认恢复**：`confirmResourceRestore: true` 先捕获当前 head 的备份子状态（包含当前 provider 状态；备份捕获失败会在任何恢复前中止），再先恢复目录、后对每个漂移 provider 用目标快照调用 `restore`；返回的 `environment` 在同一 SQLite 事务中替换该 provider 的会话覆盖层。`restore` 必须报告 `managed: true`；返回 unmanaged、回调错误、超时、结果无效、provider 缺失、缺少 restore 能力或不可用都会使 switch/fork 以 incomplete 错误失败，绝不假装成功。恢复日志记录 `providerRestores`；若需要 provider 恢复但从未到达 `providers-restored` 阶段，启动恢复会拒绝发布目标 head，并保留日志以保持可观察恢复，而不是假装成功。
- **fork 与 GC**：fork 根复制目标状态的 provider 摘要（`changed: false` 且空 delta），并复制 `session_state_provider_resources` 链接指向同一批共享资源行，使不可变 provider 快照引用与行在源会话删除和启动 GC 后仍保留到最后一个引用状态消失。`storageDir` 下的插件文件不由宿主 GC 删除。
- fork 会话还会在创建事务中复制源会话的环境覆盖层行，使新分支在任何确认的 provider 恢复后仍保留该环境。
- 三个内置资源插件随安装包放在 `apps/desktop/resources/plugins`，并声明 `requiresExtensions: ["sekaiju.stateResources/1"]`（规格 17），均通过插件 devkit `check` 命令：`sekaiju.env-resource` 快照会话环境覆盖层（capture/diff/restore、仅变量名 delta、规范的 `storageDir/<sha256>.json` 快照，不访问 `.env` 文件），并提供 `session_env` agent 工具（在活跃会话中 list/set/unset）、清空/查看命令，以及由 `stateResources.getEnvironment` / `setEnvironment` 支撑的掩码 `env-panel` 工作面板视图；`sekaiju.state-resource` 是 notes 文件 provider；`sekaiju.sqlite-resource` 是工作区相对路径的 SQLite 数据库资源 provider，使用 `VACUUM INTO` 并在不可用时退化到 `file-copy`。详见各自 README。

### 2.6 读模型、RPC 与独立窗口

保持现有 `session.tree` 不变以兼容旧客户端；新增增量接口（名称暂定），由 host-core 实现并通过现有 IPC/preload 白名单暴露：

- `session.states.list({sessionId})` → `{sessionId, currentStateId, states: [{id, parentId, edgeKind, resourceDepth, captureStatus, createdAt, summary}], truncated}`；返回窗口所需的紧凑节点/边元数据，不包含文件 payload。
- `session.states.preview({sessionId, stateId})` → 有界状态摘要：上下文增量（消息数、最后用户/助手文本预览、模型/模式）、目录增量（新增/修改/删除路径及计数和有界 diff 统计）、`resource.providers` 下声明的插件 provider 摘要（`provider`、`pluginId`、`providerId`、`title`、`capabilities`、`status`、`managed`、`changed`、`snapshotRef?`、`delta`、`unmanaged`、`error?`）、父节点/边/深度，以及 `unmanaged`/不支持资源警告。悬浮预览懒调用 `preview` 并按状态 ID 缓存。
- `session.states.switch({sessionId, stateId, expectedCurrentStateId, confirmResourceRestore?})` → 校验后的切换/恢复结果；发出 host 状态变更事件，让主窗口和状态树窗口刷新。
- `session.states.fork({sessionId, stateId, confirmResourceRestore?})` → `{sessionId, stateId, backupStateId?}`：以选中状态为根创建一个独立的新会话，不移动源会话的转录与当前 head。源会话必须本地、空闲，目标状态必须完整；在源会话迁移锁内把受管目录当前 tree 哈希与**目标状态**的 `resource_tree_hash` 比较（不同于 switch 对比当前 head）。漂移时返回与 switch 同形的 `STATE_CONFLICT`；`confirmResourceRestore: true` 时先把漂移目录保存为源会话当前 head 的子备份状态（`backupStateId`，不移动源 head），再用 switch 的恢复原语把目录恢复到目标 tree。新会话复制源会话的项目绑定/工作区（`project_id`/cwd）与当前 `permission_mode`；标题规则为源标题加 `" (branch)"`；转录与索引由目标上下文快照重写并保留不可变消息 ID（schema v26 将 `messages.id` 唯一性限定在会话内），上下文配置（provider/model/thinking/mode）取自目标状态捕获时的配置。根状态为 `edge_kind='root'`、`resource_depth=0`、`capture_status='complete'`，直接复用目标状态的 `context_snapshot_id` / `resource_snapshot_id` / `resource_tree_hash`（不复制快照或提交），`transition_kind='fork'`，摘要写入 `origin: { kind: "fork", sessionId, stateId }`（源会话与源状态），head 指向该根状态。源会话转录和 head 不变；确认恢复后源目录与源 head 不一致会在源会话下次切换时表现为漂移冲突，这是预期。共享的源会话上下文/资源数据会在源会话删除后保留到最后一个引用状态消失；派生会话仓库通过相对 git alternate 链接源快照对象。新会话行、索引、根状态与 head 在一个 SQLite 事务中落库，转录先行写入并在失败时清理，崩溃时通过 `state-snapshots/restore/` 的 `kind: "fork"` 日志前滚。成功后发 `session.statesForked` host 事件；Electron main 将其转成 `sessionsChanged`（`reason: "session.states.fork"`, `selectSessionId` 为新会话），主窗口刷新列表并切到新会话，状态树窗口仍留在源会话。

独立状态树窗口由瘦 Electron main 进程创建的 `BrowserWindow`（窗口路由 `state-tree?sessionId=...`、隔离 preload；渲染器不直接访问 SQLite/文件系统）。从顶栏/菜单作为独立窗口打开；保存自身选中节点，监听状态事件，会话删除或项目切换时干净关闭。切换后用户仍在主窗口输入框继续。

### 2.7 树布局、悬浮与双击

- **布局**：根在顶端。`y = resourceDepth`（目录变化迁移向下一层）；通过 `context` 边到达的节点停留在父节点同一层，作为平行兄弟/列排列并使用平行边样式。同一父节点的多个子节点不能重叠；边从父节点画到子节点，并用不同样式区分 `context`（平行边）与 `resources`（向下层变化）。
- **悬浮预览**：鼠标悬停或键盘聚焦节点时打开锚定浮层，显示有界状态摘要（懒调用 `preview`，带加载/错误态），并包含插件资源区，列出每个 provider 的标题、已托管/未托管/不完整徽标、已变化/未变化状态、有界 delta 路径、unmanaged 条目/说明及错误（如有）；所有标签在九套语言中本地化。单击选中，浮层具备可访问性（`aria-describedby` 或等价带标签区域）。
- **双击切换**：双击节点触发带守卫的切换动作；必须提供键盘等价方式（Enter/显式切换按钮）。回合运行中、远程或只读会话禁用切换，并显示与现有守卫一致的警告；若切换会覆盖已漂移的目录文件，返回冲突摘要并要求显式确认，绝不静默覆盖用户工作。
- 切换后，树保留选中状态作为实时游标，主窗口转录显示恢复后的上下文；正常继续提问会创建新的子状态，允许用户尝试另一种后续。

### 2.8 事务式切换与目录恢复

1. Host 校验会话空闲、本地权限/能力、目标状态完整，以及 `expectedCurrentStateId`（乐观并发）。
2. Host 获取会话迁移/工具写锁，使 hashline 缓存失效，并校验当前受管目录等于当前状态的 `resource_tree_hash`；若用户/其他进程造成漂移则返回带路径的 `STATE_CONFLICT`，不产生部分写入。
3. Host 按 provider 恢复受管资源：先恢复内置 `directory-git` provider（对比当前与目标 git tree，只对变更路径从 git blob 通过临时文件 + rename 写入/替换/删除，并保留恢复前的镜像日志用于崩溃恢复），目录恢复后再对每个漂移的插件资源 provider 调用 `restore`。provider 冲突计入 `STATE_CONFLICT`，provider 恢复失败报告为 incomplete 而不是成功。
4. Host 用同一套 host 管理的重写原语把实时转录/索引重写为目标上下文快照，然后在同一次发布步骤中更新 `session_state_heads.current_state_id`。携带 `environment` 的 provider 恢复结果会在发布 head 前原子替换该 provider 的会话覆盖层；替换失败会使 switch/fork 以 incomplete 失败。
5. 目标状态快照保持不可变，旧状态仍在树中；之后新的持久 agent 步骤以目标为父节点创建子节点并重新判定边类型。任何阶段失败都报告阶段并留下可观察、可恢复的日志状态。

### 2.9 状态树网页访问（阶段 8a–8c）

- **按需启用与绑定**：设置 `webAccess.enabled` 默认为 `false`，因此在用户启用之前不会启动监听器或创建令牌。`webAccess.port` 默认为 `8378`。`webAccess.lan` 默认为 `false`，服务器只绑定 `127.0.0.1`；启用 `lan` 后绑定 `0.0.0.0`，让同一网络中的设备可以访问该页面。若端口被占用，设置页会显示可读的启动错误，同时保留已持久化的 `enabled` 值。禁用后立即停止监听。
- **令牌认证**：首次启动时服务器生成至少 32 随机字节（base64url）的令牌，并保存到 `<data_dir>/web-access.json`，仅授予所有者权限（POSIX 位可用时为 `0600`）。令牌绝不写入日志。轮换令牌（设置页按钮）会替换文件，并使所有旧链接、Cookie 与 Bearer 头立即失效。状态树页面和所有 `/api/*` 端点都需要令牌：页面接受 `?t=` 或通过合法 `?t=` 后设置的会话 Cookie，API 请求接受 `Authorization: Bearer` 或 `?t=`（同源 Cookie 同样有效）。缺失或无效凭据始终返回不带细节的通用 `401`，比较采用常量时间。
- **HTTP 接口**：`GET /` 提供静态状态树客户端；`GET /api/sessions` 从 `session.list` 返回 `{id, title, projectPath}`；`GET /api/states?sessionId=` 代理 `session.states.list`；`GET /api/states/preview?sessionId=&stateId=` 代理 `session.states.preview`；`POST /api/states/switch {sessionId, stateId, confirm?}` 从当前列表填入 `expectedCurrentStateId`（也接受显式传入）并调用 `session.states.switch`；`POST /api/states/fork {sessionId, stateId, title?, confirm?}` 调用 `session.states.fork`，并在提供 `title` 时通过 `session.rename` 应用。既有 host-core RPC 契约保持不变。错误体为 `{error, code}` 并保留宿主错误码（`STATE_CONFLICT` 原样返回冲突对象，供客户端确认后重试；以及 `AGENT_BUSY`、`STATE_INCOMPLETE`、`PERMISSION_DENIED`、`NOT_FOUND` 等）。JSON 请求体必须使用 `Content-Type: application/json`，大小上限 64 KiB；所有响应都带 `Cache-Control: no-store`。
- **浏览器客户端**：静态原生 JS/CSS 资源随 `resources/web-access/` 发布，无构建步骤或外部依赖。顶部会话选择器支持 `?session=` 直达链接；树布局复现状态树规则（`y = resourceDepth`、根在顶端、按层分列）；悬浮/聚焦预览显示有界摘要、变更路径和插件 provider 摘要；双击或按 Enter 切换，沿用同样的守卫与冲突确认后重试流程；Fork 按钮从选中状态创建独立会话。浏览器语言以 `zh` 开头时页面使用中文，否则使用英文，并适配窄屏。样式沿用桌面状态树的深色圆角卡片与 `prefers-color-scheme`。
- **安全边界**：端点能够以本地用户权限切换状态并 fork 会话，因此默认只监听回环地址。LAN 模式在没有任何 TLS 的明文 HTTP 下提供服务，仅应在可信局域网或隧道后启用，妥善保管令牌并保护数据目录。设置界面提供启用、端口、LAN 开关、实时状态与错误、复制链接和重新生成令牌操作。
- **传输降级（阶段 8b–8c）**：网页客户端统一使用 `request(method, path, body)` 与 `subscribe(status)` 传输接口，按 LAN 直连 → P2P WebRTC → Cloudflare Worker 中继的顺序降级。顶部连接徽标显示当前类型：`direct`（直连）、`p2p`（P2P）或 `relay`（中继）。直连模式沿用同源 fetch；当页面由桌面监听器而非中继 Worker 提供时选择直连。已配对浏览器保存了中继凭据时，中继模式会先尝试建立 WebRTC DataChannel（超时 6 秒），若 P2P 超时、被拒绝或浏览器不支持 WebRTC，则自动改用中继数据帧。P2P 建立后若断开同样回退到中继；已在关闭通道上发送的请求以 `P2P_DISCONNECTED` 失败，不会自动重放。页面不使用 `sessionStorage`。
- **经中继信令**：WebRTC SDP offer/answer 与 ICE candidate 作为 `{v: 1, id, type: "signal", signal, clientId?}` 帧走现有中继 WebSocket。房间核心只允许 host 与仍处于配对状态的 client 之间转发信令：client→host 帧由核心附加已认证的 `clientId`，host→client 帧必须指向活跃的 `clientId`，撤销或未知 client 的信令会被丢弃。单条信令上限 16 KiB（client 超限以 1009 断开），计入现有每 client 帧速率限制，且绝不写入日志。配对码、TTL、撤销与普通请求/响应帧行为保持不变。
- **P2P 与 ICE 策略**：Electron main 为每个已配对 client 维护一条 `werift` `RTCPeerConnection`（并发上限 8 条；同一 client 的新 offer 会替换旧连接；client 撤销或中继隧道断开时关闭）。浏览器使用原生 `RTCPeerConnection` 创建 `pi-web-access-p2p` DataChannel，host 应答，双方逐条交换本地 candidate。host 在现有 web-access 状态的 `relay.p2p = { connecting, connected }` 中报告计数，供设置页状态行展示。`webAccess.stunUrls` 配置 STUN 服务器，默认 `stun:stun.cloudflare.com:3478` 与 `stun:stun.l.google.com:19302`；空数组只使用主机候选地址。不支持 TURN，因此对称 NAT 或严格防火墙路径会回退到中继。WebRTC DataChannel 端到端使用 DTLS 加密；Worker 只看到信令元数据，看不到页面数据。
- **P2P 请求仍在主机执行**：经 DataChannel 收到的请求/响应帧交给与 LAN、中继完全相同的 `WebAccessRequestHandler` 处理（沿用配对后授予的同一 Bearer 令牌、64 KiB JSON 请求体上限、Content-Type 校验、RPC 映射及冲突载荷）。P2P 连接期间中继隧道保持打开，用于信令与回退。非 Windows 主机不支持 P2P。
- **跨网中继（阶段 8b）**：直连模式沿用同源 fetch；中继模式使用版本化 WSS 帧 `{v: 1, id, type: "req" | "res" | "err" | "event" | "signal", ...}`，请求/响应带自增 id，错误沿用 `{error, code}`（包括 `STATE_CONFLICT`）。新设置 `webAccess.relayUrl` 可选且默认为空（关闭）；远程中继必须使用 `https://` 或 `wss://`，明文 `http://`/`ws://` 仅允许回环开发地址。启用且填写中继地址时，Electron main 出站连接 `wss://<relay>/ws?role=host&room=<roomId>&token=<deviceToken>`；`roomId` 与 `deviceToken` 随机生成并持久化在 `<data_dir>/web-access-relay.json`，权限仅限所有者，与 LAN 访问令牌分开存储且绝不写入日志。
- **配对与中继房间**：host 生成 8 位 Crockford Base32 配对码（40 随机位，排除 I/L/O/U），TTL 为 10 分钟。设置页显示中继地址和配对码；在 Worker 上 `POST /pair {code}` 可一次性换取 `clientToken`（保存在浏览器 `localStorage`），浏览器用它在 `/ws?role=client&room=…` 连接。Worker 每个房间支持 1 个 host 与最多 8 个 client，强制 256 KiB 帧大小上限与每 client 每秒 50 帧限制，对失败的配对尝试限速，并在 host 断开时向 client 发送 `host_disconnected` 后关闭连接。host 可重新生成配对码而不影响现有 client、踢掉单个 client，或撤销全部 client（生成新配对码、断开现有连接并拒绝旧令牌）。Worker 不记录帧内容、URL、配对码或令牌；Durable Object 存储只保存转发所需的最小房间绑定与令牌状态。
- **中继路径仍在主机执行**：中继 `req` 帧携带请求头，包括已配对 client 加入后由 host 授予的访问令牌，并交给与 LAN HTTP 完全相同的 `WebAccessRequestHandler` 处理，因此令牌鉴权、64 KiB JSON 请求体上限、Content-Type 校验、RPC 映射及冲突载荷不会在 LAN 与中继路径之间分叉。中继连接期间 LAN 监听保持可用；中继隧道按指数退避重连（上限 30 秒），在禁用或应用退出时断开。Worker 部署、静态资源同步与测试位于 `workers/web-access-relay/`。

## 3. 分期实现计划

### 阶段 0 — 设计记录（本轮）

- 新增本文及英文源规格，同步导航与规格交叉引用。
- 不写实现代码，不改运行时/RPC，不跑 Electron 测试，不跑 E2E。
- 退出条件：原始需求、差距分析以及目录 + git 的缩小范围可在仓库审阅。

### 阶段 1 — 状态记录器、不可变存储与读 RPC

- 在 `data_dir/state-snapshots/git/` 下增加 `directory-git` 快照仓库、上下文快照存储、schema 迁移、持久边界状态捕获、目录树比较/分类、当前状态 head、保留/孤立清理，以及 `session.states.list` / `preview`。
- 保持所有现有会话、重生成、review、worktree 行为不变；状态捕获是增量能力。其他资源 provider 不实现，其缺失报告为 `unmanaged`。
- 验证：host-core 单元/集成测试覆盖确定性哈希、上下文清单共享、脏文件/未跟踪/被忽略/删除/二进制/符号链接目录捕获、不修改用户分支/HEAD/index/refs、`Bash`/Write/Edit/未知工具变更检测、相等 tree 分类、incomplete 捕获失败、快照仓库清理/孤立恢复和 RPC 契约测试。本阶段不需要 E2E。

### 阶段 2 — 独立状态树窗口与悬浮预览（只读）

- 添加 Electron 独立窗口、IPC/preload 接口、状态树 reducer 与布局：`resourceDepth` 分层、平行上下文边、向下资源边、大树的缩放/平移/虚拟化。
- 添加悬浮/焦点预览浮层，懒调用 `session.states.preview`，带加载/错误态、九套语言 i18n、键盘和读屏等价支持。
- 双击切换在阶段 3 前保持禁用；保留现有 `SessionTreeDialog` 作为旧重生成视图。
- 验证：纯布局测试覆盖层级/平行边几何，预览缓存与过期请求保护，窗口生命周期/IPC 安全，可访问性与 i18n 目录测试。不跑 E2E。

### 阶段 3 — 双击切换、目录恢复与分支

- 添加 `session.states.switch`：校验、乐观并发、上下文/索引事务恢复、`directory-git` 恢复、冲突报告、恢复日志与 host 事件刷新。
- 接入双击及键盘等价操作、运行中/远程/只读会话守卫、漂移资源确认，以及从恢复节点创建分支。验证目标状态切换后仍不可变。
- 验证：host-core 集成测试对临时目录和真实 git 仓库验证精确恢复文件/重命名/删除、已捕获的未提交状态、漂移冲突、被忽略/范围外路径不被触碰、崩溃恢复、切换后继续产生正确边/深度的子状态；渲染器交互测试覆盖双击、焦点、守卫和状态刷新。
- E2E/UI 走查推迟；仅在用户确认桌面无操作至少 10 分钟后运行。

### 阶段 4 — 目录/git provider 加固、旧数据导入与性能

- 加固 `directory-git` 边界情况（大仓库、符号链接、submodule 作为 unmanaged、git 缺失/不可用、路径长度/Windows 行为、嵌套 ignore 规则），非目录资源仍不在范围内。
- 惰性导入已有会话（当前转录 + 当前目录作为根状态；可选择性把旧重生成变体映射为 context 边分支），不破坏旧数据。
- 增加保留上限/GC 验证、大会话性能基准、迁移/升级测试和完整回归覆盖。插件 provider 接口仅作为文档化扩展点，不在本期实现。E2E 仍须遵守同样的 10 分钟空闲约束。

### 阶段 5 — 从状态派生会话

- 添加 `session.states.fork`：校验源会话本地/空闲与目标状态完整，按目标 tree 做漂移冲突与显式备份/恢复，创建同项目、同上下文配置及权限策略的新会话；根状态直接引用目标状态的上下文/资源快照并写入 `origin`，源会话转录与 head 不变。
- 接入状态树窗口的「从此状态新建会话」动作与冲突确认流程，守卫复用运行中/远程/只读守卫；成功后发 host 事件让主窗口刷新并切到新会话，状态树窗口保持源会话。schema v26 将消息 ID 唯一性限定到会话以支持共享不可变快照。
- 验证：host-core 覆盖 fork 正常路径、incomplete/运行中/远程拒绝、漂移确认备份与恢复、失败原子性、崩溃恢复日志、fork 后继续捕获的边/深度，以及删除源会话与启动 GC 后共享快照仍可用；desktop JS 覆盖动作可见性与守卫、冲突确认、fork 调用载荷及主窗口通知；迁移与全量回归保持通过。

### 阶段 6 — 插件非目录资源 provider

- manifest/SDK：新增 `contributes.stateResourceProviders`（`id`、`title`、能力子集 `capture/diff/restore/classify`，每插件最多 8 项）与高风险 `state.resourceProvider` 权限；在 SDK 与 host-core 校验；在插件宿主进程暴露 `pi.stateResources.registerProvider` / `unregisterProvider`，回调受限为已声明能力。
- host-core/运行时桥：schema v27 增加 provider 列与 `session_state_provider_resources`；host-core 通过 `stateResources.configure` 接收实时 provider，经 `stateResources.invoke` 调用回调并以 `stateResources.resolve` 回答；没有插件运行时的 headless host 将其视为不可用/unmanaged，不改变既有状态行为。
- 状态机：把 provider 摘要捕获进 `summary.resource.providers` 并写入关联行；provider 变化产生 `resources` 边/深度；活跃回调失败、超时或结果无效会标记 provider 与状态 incomplete，但仍持久化状态；diff 漂移合并进 `STATE_CONFLICT` 且 provider 键进入 `paths`；确认恢复先保存 provider 感知的备份，先恢复目录再恢复 provider，任何恢复错误都 incomplete 失败；fork 根共享 provider 行/链接，GC 保留可达共享行。
- UI/文档/示例：预览浮层在九套语言中渲染 provider 摘要；同步规格 23、RPC 协议、manifest/API/IPC/权限文档与组件规格的中英文版本；内置的 `apps/desktop/resources/plugins/sekaiju.state-resource` 示例通过 `pi-plugin check`。
- 验证：host-core 覆盖 provider 捕获/unmanaged/失败/超时/限制、switch 与 fork 漂移/备份/恢复/失败/不可用、共享行 GC、schema v26→v27 迁移与 RPC 分发；desktop 桥覆盖注册/调用/卸载与 host 通知响应；状态树预览夹具；i18n 目录与文档检查。Electron/E2E 走查仍按环境规则手工进行。

### 阶段 7 — 会话环境覆盖层资源 provider

- 存储：schema v27→v28 增加 `session_state_env_overlays`，支持按 provider 条目上限、名称/值/禁键校验、整组替换事务语义与 fork 复制。
- provider 契约：`PluginStateResourceInput.environment` 向 capture/diff 传入当前 provider 覆盖层（没有时为空数组）；可选 `PluginStateResourceResult.environment` 让 restore 原子替换该 provider 覆盖层。host-core 生成 Bash 子进程时按 provider 键顺序最后应用所有 provider 覆盖层，支持 `null` 删除，没有覆盖层时保持既有行为。
- 插件 API：`pi.stateResources.setEnvironment(providerId, entries)` 对未声明/未注册 provider 返回 `PLUGIN_INVALID`；host-core 增加 RPC `stateResources.setEnvironment` / `stateResources.getEnvironment`。内置的 `apps/desktop/resources/plugins/sekaiju.env-resource` 改为快照覆盖层而不再读取工作区 `.env` 文件；移除临时 dotenv 加载器。
- 验证：v27→v28 迁移幂等；覆盖层写入/替换/上限/名称/禁键测试；provider capture/diff environment 输入与 restore 覆盖层替换；跨 shell dialect 的 Bash 设置/删除/顺序测试；插件 JS `setEnvironment` 转发；既有状态树与插件测试保持通过。

## 4. 待评审决策

1. 目录快照范围细节：具体 workspace-ignore 语义、被 `.gitignore` 忽略的文件是否需要显式包含，以及 submodule/LFS 如何作为 unmanaged 报告。
2. 捕获粒度预算：每条提交的消息/工具步骤是最忠实模型；需要确定延迟/存储预算，以及超大目录是否需要增量捕获或带明确标记的回合级回退。
3. 旧不可变状态的保留策略与快照仓库 GC，以及跨 incomplete 捕获切换是永远阻止还是允许显式确认。
4. 远程会话是否永远只读（当前远程安全约束要求本地独占修改）。
5. 产品名“归元千树”在初始实现中是否立即成为可见 UI 标签，还是先作为内部设计名使用。
