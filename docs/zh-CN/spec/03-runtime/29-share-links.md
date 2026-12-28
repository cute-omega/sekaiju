# 29. 分享链接与导出：只读分享、Markdown/JSON/状态树导出

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/29-share-links) 一一对应的机器辅助翻译

- Status: implemented (schema v35)
- 范围：`shares` 表、`share.*` 与 `session.export` / `stateTree.export` RPC、
  本机 web-access 的 `GET /share/<token>` 路由、分享与导出对话框、只读分享页渲染。
- 相关：[06-host-rpc-protocol.md](/zh-CN/spec/03-runtime/06-host-rpc-protocol)、
  [25-background-agents.md](/zh-CN/spec/03-runtime/25-background-agents)、
  [28-usage-ledger.md](/zh-CN/spec/03-runtime/28-usage-ledger)。

## 1. 分享记录

schema v35 新增一张表：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | 随机 id |
| `session_id` | TEXT | 指向的会话（随会话级联删除） |
| `scope` | TEXT | `transcript` \| `stateTree` \| `artifact` |
| `token_hash` | TEXT | 链接 token 的 SHA-256；明文 token 不落库 |
| `created_at` | INTEGER | 毫秒 |
| `expires_at` | INTEGER NULL | 毫秒；NULL 表示不过期 |
| `revoked_at` | INTEGER NULL | 毫秒；非 NULL 表示已撤销 |
| `view_count` | INTEGER | 每次成功访问页面加一 |

token 为 32 字节随机数，base64url 编码（43 字符）。`share.create` 只返回一次
链接；之后所有读取（`share.list`）只带元数据，哈希不会离开 host。

## 2. RPC

- `share.create { sessionId, scope, ttlSeconds? }` → `{ share, url }`。url 由本机
  web-access 源加上 `/share/<token>` 组成。
- `share.list { sessionId }` → `{ shares: [...] }`，每条含 `active`、`expiresAt`、
  `revokedAt`、`viewCount`。
- `share.revoke { id }` → `{ ok, share }`；已撤销的链接从下一次请求起被拒绝。
- `share.page { token }` → `{ share, title, scope, html }`：解析 token、`view_count`
  加一、渲染只读页面。过期、已撤销、未知 token 一律返回 `NOT_FOUND`。
- `share.view { token }` → 分享页背后的结构化数据（不含 system prompt 与工具参数的
  对话消息；状态树快照；产物元数据）。
- `session.export { sessionId, format: "markdown" | "json" }` → `{ format,
  filename, mimeType, text }`。
- `stateTree.export { sessionId }` → 同样的信封，内容为自包含、离线可开、只读的
  HTML 文档。

## 3. 导出与分享页包含什么

- system prompt（`role: "system"`、`modelSystem`）不会出现在任何导出或分享页里。
- 工具参数与凭据在离开 host 前脱敏为 `[redacted]`；`shared_transcript` 完全省略
  工具参数，只保留工具名、状态、耗时与截断后的摘录。
- Markdown 导出：标题、会话 id、创建/更新/导出时间（RFC 3339 UTC），每个 turn 一节，
  含模型、token 行（有用量账本时）、耗时、状态，以及各消息的代码块。
- JSON 导出：`schema: 1`、`format: "sekaiju.session.export"`、会话元数据
  （provider/model 为空时回退到第一条带该字段的消息）、脱敏后的消息，以及
  `messageRevisions` 指针。
- 状态树导出：单文件 HTML，内联样式、无脚本、无网络请求。尚未捕获状态的旧会话会
  先懒导入根状态（与 `session.states.list` 一致）；`stateTree` 分享页和 API 视图也
  同样处理。

## 4. web-access 路由

本机 web-access 监听器提供 `GET /share/<token>`，不需要 web-access 凭据：路径里的
token 就是能力。路由返回渲染后的 HTML，`Content-Type: text/html; charset=utf-8`，
并带严格 CSP（`default-src 'none'; style-src 'unsafe-inline'; img-src data:`）。
只允许 `GET`，其他方法返回 `405`。

同一能力路径还提供只读 JSON 数据：

- `GET /share/<token>/api/share` -> `{ share, title, scope, data }` 元数据与范围数据；
- `GET /share/<token>/api/transcript` -> 脱敏对话（仅 transcript 范围）；
- `GET /share/<token>/api/stateTree`（别名 `/api/states`）-> 只读状态列表（仅
  stateTree 范围）；
- `GET /share/<token>/api/artifacts` -> 产物元数据（仅 artifact 范围）。

API 路由不增加 `view_count`（由页面访问计数）；范围不匹配或未知子路径返回 `404`，
非 `GET` 方法返回 `405`。缺失、格式错误、过期、已撤销 token 均返回相同内容的
`404`。relay 传输上分享路由被拒绝（`404`）——分享链接只在本机应用运行、通过本机
web-access 地址访问时有效。不记录任何访问者信息或分享 token。

## 5. 界面

会话顶栏新增「分享与导出」按钮（`data-action="open-share"`），侧边栏会话菜单新增
「分享与导出」入口（`data-action="share-session"`），两者打开同一对话框：选择范围与
有效期（1 小时 / 24 小时 / 永久）、生成链接（只显示一次，带复制按钮）、列出已有链接
（状态与访问次数）、复制本次对话框中创建的链接、撤销有效链接，以及通过渲染器 blob
下载导出 Markdown / JSON / 状态树 HTML。文案九套语言齐全。

## 6. 测试

- host-core：分享 CRUD、token 哈希查找、TTL/撤销判定、`view_count`、导出快照
  （Markdown、JSON、状态树）、脱敏与 system prompt 省略。
- 桌面端：`web-access-server` 分享页面与 API 路由（有效、不存在、方法错误、范围
  不匹配、非法 token、路径穿越、relay 拒绝）；分享对话框模型与九套语言文案；
  IPC/RPC 接线与侧边栏菜单入口。
