# 23. 会话状态树（原始设计记录与差距分析）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/23-session-state-tree) 一一对应的文档。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- 状态：**设计记录 / 差距分析；尚未实现**
- 日期：2026-12-25
- 范围：把用户的原始状态机设计与当前 `feat/session-tree` 实现逐项比对，并记录分期实现方案。
- 相关文档：[10-session-state-machine.md](10-session-state-machine.md)、
  [04-ux/08-component-spec.md](../04-ux/08-component-spec.md) §20C、
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md)、ADR 0043、ADR 0329。

本文记录一个比当前 `SessionTreeDialog` / `session.tree` 更大的原始产品设计。本文目前不改变任何已实现的运行时、IPC 或持久化契约。

## 0. 用户原始设计（原话）

> 这个项目的最初设计是把整个agent的会话变成一个由若干不可变状态（既包括上下文，也包括外部资源）构成的状态机，并在单独的窗口里显示状态相关关系。如果从一个节点出发，只有上下文增加而外部资源不变，则构成状态树上的一条平行边；从一个节点出发造成了外部资源变化，则新的节点应该在树向下（树根在最顶端）长出的一层。用户可以通过鼠标悬浮预览节点状态摘要，然后双击切换到任何一个节点状态，尝试无数种可能。这个agent想起一个类似寻道大千的名字，突出状态树的特点

按原话拆解出的要求：

1. 整个 agent 会话是由若干不可变状态构成的状态机。
2. 每个状态快照同时包含上下文（context）与外部资源（external resources）。
3. 用单独的窗口显示状态之间的关系。
4. 从一个节点出发只增加上下文、外部资源不变时，形成状态树上的**平行边**。
5. 从一个节点出发造成外部资源变化时，新节点在树中**向下一层**长出；树根在最顶端。
6. 鼠标悬浮节点时预览该节点的状态摘要。
7. 双击节点即可切换到任意节点状态，从而尝试无数种后续可能。
8. 需要一个类似“寻道大千”的中文游戏风格名字，突出状态树特点。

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
| 状态 = 上下文 + 外部资源 | `session.tree` 只建模转录消息与 compaction 检查点 | 外部资源不在状态模型或快照中 |
| 单独窗口 | 主窗口内通过 portal 渲染的模态 `SessionTreeDialog` | 没有独立窗口、独立路由或窗口级会话绑定 |
| 仅上下文增加 = 平行边 | 布局行按消息位置纵向排列；重生成家族用右侧列与 `branch` 边；资源变化不可见 | 边没有按资源是否变化分类；纵向位置也不是资源层级 |
| 外部资源变化 = 向下一层，根在顶端 | 消息行向下；没有资源迁移或深度计算 | 需要新的资源感知布局，现有布局无法表达该规则 |
| 鼠标悬浮预览状态摘要 | 无悬浮/焦点预览；先单击选中，右侧详情栏显示内容 | 需要懒加载预览接口与悬浮/焦点浮层 |
| 双击切换到任意节点状态 | 单击选中后点按钮调用 `session.activateRevision`；只有归档重生成变体可切换，消息和检查点不可切换 | 没有任意状态切换、没有双击路径、没有状态恢复 |
| 尝试无数种可能 | 只有重生成变体和 session fork；切换只重写转录 | 没有从任意状态分支的模型，不能恢复外部资源，也没有安全探索闭环 |
| 突出状态树的中文游戏风格名字 | 界面文案是通用的“会话树 / Session tree” | 命名仍待确定，候选见 §5 |

### 1.3 可复用的现有能力

| 现有资产 | 已有能力 | 限制 / 复用方式 |
|---|---|---|
| `crates/host-core/src/transcripts.rs` 与 `sessions.rs` | 规范的 `MessageRecord` / `CompactionRecord`、原子 JSONL 追加、转录/索引锁、消息 ID 稳定重写 | 上下文快照可引用规范化的消息/压缩记录 blob，避免重复复制不断增长的转录；`.revisions.jsonl` 已经证明复制增长后缀会呈二次增长，应使用内容寻址/增量上下文清单 |
| `message_revisions`、`session.tree`、`SessionTreeDialog` | 可工作的读模型 RPC、纯布局、i18n 键、守卫、测试、对话框外壳 | 可保留为**旧重生成历史视图**，并作为新状态树只读窗口的起点；不要直接复用它当前的语义 |
| `crates/host-core/src/review.rs` 与 `review-changes/` | 对 `Write`/`Edit` 捕获工具调用前的文件字节、前后哈希、16 MB 可逆快照、after-hash 不匹配时阻止回滚、`review.rollback` 恢复单文件或删除新建文件 | 可复用哈希/冲突/原子恢复思路和逐文件 CAS；但单独不够：只覆盖一次工具调用的单文件、只处理 `Write`/`Edit`、有大小限制、不覆盖完整工作区或 Bash 修改 |
| `session_worktrees`（ADR 0329） | 可选的隔离会话拥有独立 git worktree/分支、host 管理的 git 执行器、merge/sync/清理 | 可用于安全隔离外部资源及后续 git 感知快照；它当前是每会话一个 worktree，不是每个状态一个快照 |
| `attachments/` 与 `sessions/fork_files.rs` | 内容寻址的附件 blob；fork 复制并重写会话 scratch 中被引用的粘贴输入 | 可复用于会话自有资源快照，以及恢复上下文中引用的附件/scratch 文件 |
| `sessions.rs` 的消息替换/激活/fork 辅助函数与 host-core 锁/RPC 模型 | SQLite、转录文件、工作区解析、会话守卫和原子操作的唯一 host 拥有者 | 状态切换应沿用 host-core 所有权与会话级锁，在同一发布步骤里恢复上下文与资源 |
| `features/session-tree/layout.ts`、`actions.ts`、共享 `SessionTree` 类型、各语言文案 | 纯布局、纯守卫谓词、可测动作规则、九套本地化目录 | 可复用布局/边渲染基础，但要为资源深度与平行边重写布局语义；保留旧契约与测试通过 |

### 1.4 现有组件未覆盖的硬差距

- 没有 `state` 实体、不可变快照存储、状态树边或当前状态游标。
- 没有覆盖工作区文件树、创建/删除状态、会话 scratch 或 `Bash`/插件/MCP 工具改动的资源清单。
- 没有在持久 agent 步骤上触发捕获的钩子，也没有捕获失败/缺口语义。
- 没有上下文与外部资源的事务式恢复，没有对当前工作区漂移的冲突检测，也没有切换中途崩溃的恢复日志。
- 没有独立 Electron 窗口、悬浮预览 API 或双击状态切换。
- `review.rollback` 不是状态恢复：它只是一次消息级单文件回滚，不恢复对话上下文或完整工作区。
- 远程会话、只读会话、运行中的回合、权限设置以及工作区外的副作用都需要明确守卫/限制规则。

## 2. 目标设计

### 2.1 定义与不变量

- **状态节点**：一个不可变快照引用加上不可变元数据。写入后，其上下文清单、资源清单和摘要不可再改。
- **迁移边**：新的持久 agent 步骤产生新状态时创建；树投影中每个子节点有一个父节点，根节点是初始会话快照并位于最顶端。
- **仅上下文变化（`context` 边 / 平行边）**：新状态的资源清单哈希与父节点相同；子节点保持父节点的 `resourceDepth`，在同一层作为平行边/兄弟节点绘制。
- **资源变化（`resources` 边 / 向下边）**：资源清单与父节点不同；子节点 `resourceDepth = 父节点 + 1`，绘制在下一层。
- **当前游标**：`currentStateId` 是可移动指针，不修改任何状态。切换到节点 X 只把游标设为 X，并让实时转录/资源匹配 X；下一次 agent 步骤在 X 下创建新的子节点。
- **捕获完整性**：只有上下文和资源清单都已持久化并校验通过的状态才是 `complete`；捕获失败要显式标记（`incomplete`/缺口），不能静默当作可切换目标。
- **安全不变量**：恢复旧状态绝不能恢复旧的权限授予、密钥或安全策略；这些始终使用当前会话/应用策略。上下文快照只记录模型/模式等上下文配置，不携带更弱安全配置。

### 2.2 存储模型

SQLite 继续只做 host-core 索引，大块不可变字节放在 host-core 管理的 `data_dir/state-snapshots/` 内容寻址存储中（遵循数据库不存大 payload 的规则）。

```text
<data_dir>/state-snapshots/
  objects/sha256/<hash>          # 规范化的消息/压缩/资源字节
  contexts/<contextSnapshotId>.json
  resources/<resourceSnapshotId>.json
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
  capture_status        TEXT NOT NULL, -- complete | incomplete
  transition_kind       TEXT,          -- user | assistant | tool | compaction | switch-branch
  summary_json          TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX idx_session_states_session_created
  ON session_states(session_id, created_at, id);

CREATE TABLE session_state_heads (
  session_id       TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  current_state_id TEXT NOT NULL REFERENCES session_states(id),
  updated_at       INTEGER NOT NULL
);
```

- `ContextSnapshot`：按顺序引用规范化消息/压缩 blob（`kind + recordHash`），加上有界的会话上下文配置摘要（相关的 provider/model/thinking/mode）和摘要元数据。新状态共享未变消息 blob，只追加增量引用，不复制整份转录。
- `ResourceSnapshot`：按 provider 索引的清单，包含内容寻址的树/文件条目（类型、相对路径、权限、大小、SHA-256、是否存在）以及显式的 `unmanaged` 条目。初期 provider 覆盖会话工作区（项目/worktree/scratch 根）以及会话自有 scratch/附件；后续可加入 git worktree 元数据或其他显式 provider。
- 快照写入采用临时文件 + fsync + 原子 rename；仅当清单/blob 持久化后才写数据库行和 head。启动时清理孤立临时文件/对象，删除会话时删除该会话快照树。保留/GC 不得删除仍被可达状态或活跃会话 head 引用的 blob。

### 2.3 捕获边界与分类

- 只在持久 agent 边界捕获，绝不捕获流式 token：首个提示前创建根状态；用户消息提交后、助手消息完成后、compaction 后、工具结果提交后分别捕获。只读步骤在确认无变化后可复用父资源清单/根；任何可能修改资源的工具（`Write`、`Edit`、`Bash`、未知或外部工具）都要在下个步骤前做资源捕获/比较。
- 捕获由 host-core 在转录持久化和工具完成后执行，并持有会话迁移锁。捕获失败时记录为带原因的 incomplete 状态；跨 incomplete 状态的切换会被拒绝，而不是静默丢失状态。
- `resourcesEqual(parent, child)` 比较 provider 清单（包括文件创建/删除，不仅是修改）。相等 → `context` 边；不同 → `resources` 边；上下文和资源都没变化时不创建状态。
- 第一阶段范围：会话已解析工作区内的文件与会话自有 scratch/附件。工作区外文件系统写入、进程、网络调用、MCP/browser 服务状态、密钥和 OS 服务暂记为 unmanaged/unsupported；后续可增加带能力声明的 provider。该边界必须在摘要中可见，不能隐藏。

### 2.4 读模型、RPC 与独立窗口

保持现有 `session.tree` 不变以兼容旧客户端；新增增量接口（名称暂定），由 host-core 实现并通过现有 IPC/preload 白名单暴露：

- `session.states.list({sessionId})` → `{sessionId, currentStateId, states: [{id, parentId, edgeKind, resourceDepth, captureStatus, createdAt, summary}], truncated}`；返回窗口所需的紧凑节点/边元数据，不包含文件 payload。
- `session.states.preview({sessionId, stateId})` → 有界状态摘要：上下文增量（消息数、最后用户/助手文本预览、模型/模式）、资源增量（新增/修改/删除路径及计数和有界 diff 统计）、父节点/边/深度、以及 unsupported 资源警告。悬浮预览懒调用 `preview`，按状态 ID 缓存。
- `session.states.switch({sessionId, stateId, expectedCurrentStateId, confirmResourceRestore?})` → 校验后的切换/恢复结果；发出 host 状态变更事件，让主窗口和状态树窗口刷新。
- 后续可选 `session.states.fork({sessionId, stateId})`：以选中状态为根创建独立会话；第一阶段切换/继续闭环不要求它。

独立状态树窗口由瘦 Electron main 进程创建的 `BrowserWindow`（窗口路由 `state-tree?sessionId=...`、隔离 preload，渲染器不直接访问 SQLite/文件系统）。从顶栏/菜单作为独立窗口打开；保存自身选中节点，监听状态事件，会话删除或项目切换时干净关闭。切换后用户仍在主窗口输入框继续。

### 2.5 树布局、悬浮与双击

- **布局**：根在顶端。`y = resourceDepth`（资源变化迁移向下一层）；通过 `context` 边到达的节点停留在父节点同一层，作为平行兄弟/列排列并使用平行边样式。同一父节点的多个子节点不能重叠；边从父节点画到子节点，并用不同样式区分 `context`（平行边）与 `resources`（向下层变化）。
- **悬浮预览**：鼠标悬停或键盘聚焦节点时打开锚定浮层，显示有界状态摘要（懒调用 `preview`，带加载/错误态）；单击选中，浮层具备可访问性（`aria-describedby` 或等价带标签区域）。
- **双击切换**：双击节点触发带守卫的切换动作；必须提供键盘等价方式（Enter/显式切换按钮）。回合运行中、远程或只读会话禁用切换，并显示与现有守卫一致的警告；若切换会覆盖已漂移的外部资源，返回冲突摘要并要求显式确认，绝不静默覆盖用户工作。
- 切换后，树保留选中状态作为实时游标，主窗口转录显示恢复后的上下文；正常继续提问会创建新的子状态，允许用户尝试另一种后续。

### 2.6 事务式切换与资源恢复

1. Host 校验会话空闲、本地权限/能力、目标状态完整，以及 `expectedCurrentStateId`（乐观并发）。
2. Host 获取会话迁移/工具写锁，使 hashline 缓存失效，并按当前状态资源清单校验当前工作区；若用户/其他进程造成漂移则返回带路径的 `STATE_CONFLICT`，不产生部分写入。
3. Host 按 provider 从目标清单恢复资源：从 CAS blob 通过临时文件 + rename 写入/替换/删除文件，必要时恢复 scratch/附件引用，在声明范围内保留权限和符号链接。恢复日志记录 before-images，崩溃后可在服务新回合前完成或回滚。
4. Host 用同一套 host 管理的重写原语把实时转录/索引重写为目标上下文快照，然后在同一次发布步骤中更新 `session_state_heads.current_state_id`。
5. 目标状态快照保持不可变，旧状态仍在树中；之后新的持久 agent 步骤以目标为父节点创建子节点并重新判定边类型。任何阶段失败都报告阶段并留下可观察、可恢复的日志状态。

## 3. 分期实现计划

### 阶段 0 — 设计记录（本轮）

- 新增本文及英文源规格，同步导航与规格交叉引用。
- 不写实现代码，不改运行时/RPC，不跑 Electron 测试，不跑 E2E。
- 退出条件：原始需求与差距分析可在仓库审阅，且下述分期方案获得认可。

### 阶段 1 — 状态记录器、不可变存储与读 RPC

- 实现快照存储/provider、数据库迁移、持久边界捕获、上下文/资源清单、边分类、当前状态 head、保留/孤立清理，以及 `session.states.list` / `preview`。
- 保持所有现有会话、重生成、review、worktree 行为不变；状态捕获是增量能力。
- 验证：host-core 单元/集成测试覆盖确定性哈希、上下文清单共享、文件新增/修改/删除/二进制/符号链接/ignore 规则、`Bash`/Write/Edit/未知工具变更检测、相等清单分类、incomplete 捕获失败、崩溃/孤立恢复和 RPC 契约测试。本阶段不需要 E2E。

### 阶段 2 — 独立状态树窗口与悬浮预览（只读）

- 添加 Electron 独立窗口、IPC/preload 接口、状态树 reducer 与布局：`resourceDepth` 分层、平行上下文边、向下资源边、大树的缩放/平移/虚拟化。
- 添加悬浮/焦点预览浮层，懒调用 `session.states.preview`，带加载/错误态、九套语言 i18n、键盘和读屏等价支持。
- 双击切换在阶段 3 前保持禁用；保留现有 `SessionTreeDialog` 作为旧重生成视图。
- 验证：纯布局测试覆盖层级/平行边几何，预览缓存与过期请求保护，窗口生命周期/IPC 安全，可访问性与 i18n 目录测试。不跑 E2E。

### 阶段 3 — 双击切换、资源恢复与分支

- 添加 `session.states.switch`：校验、乐观并发、上下文/索引事务恢复、provider 资源恢复、冲突报告、恢复日志与 host 事件刷新。
- 接入双击及键盘等价操作、运行中/远程/只读会话守卫、漂移资源确认，以及从恢复节点创建分支。验证目标状态切换后仍不可变。
- 验证：host-core 集成测试对临时工作区和真实 git 仓库验证精确恢复文件/删除/附件、漂移冲突、崩溃恢复、切换后继续产生正确父节点/边/深度的子状态；渲染器交互测试覆盖双击、焦点、守卫和状态刷新。
- E2E/UI 走查推迟；仅在用户确认桌面无操作至少 10 分钟后运行。

### 阶段 4 — 资源覆盖扩展、旧数据导入与加固

- 增加 git 感知/worktree 资源 provider 及任何获批的外部资源 provider；明确 `managed`/`unmanaged` 报告和远程会话能力检查。
- 惰性导入已有会话（当前转录 + 当前工作区作为根状态；可选择性把旧重生成变体映射为 context 边分支），不破坏旧数据。
- 增加保留上限/GC 验证、大会话性能基准、迁移/升级测试和完整回归覆盖。E2E 仍须遵守同样的 10 分钟空闲约束。

## 4. 待评审决策

1. 除工作区文件和会话 scratch/附件外，第一阶段支持哪些外部资源？（git 元数据、MCP 状态、浏览器、外部服务可作为候选，但需要明确的 provider 契约。）
2. 捕获粒度预算：每条提交的消息/工具步骤是最忠实模型；需要确定延迟/存储预算，以及大工作区是否使用增量 provider 或带明确标记的回退策略。
3. 旧不可变状态的保留策略与 blob GC，以及跨 incomplete 捕获切换是永远阻止还是允许显式确认。
4. 远程会话是否永远只读（当前远程安全约束要求本地独占修改）。
5. 产品名称从下面候选中选择。

## 5. 候选名称

- **溯道千枝** — 谐音“寻道大千”，突出回溯任意状态与枝状状态树。
- **归元千树** — “归元”对应回到不可变快照，“千树”对应根在顶端的因果状态树。
- **演道万象** — “演”对应推演和尝试无数种可能，“万象”对应每个状态是一个世界。
