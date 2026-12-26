# 17. Sekaiju Plugin Extensions v1

> **翻译说明：** 本页是与 [英文源规格](/spec/07-plugins/17-sekaiju-plugin-extensions) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

> 目录：`docs/spec/07-plugins`

## 1. 标准与上游的关系

归元千树沿用上游 PI-Desktop 的 `schemaVersion: 1` manifest 契约作为基础契约，
不分叉、不改名、不替换，因此现有插件照常安装和加载。

**Sekaiju Plugin Extensions v1** 是在该基础之上叠加的增量标准：

```text
Sekaiju Plugin Extensions v1 = 上游 schemaVersion: 1 manifest
                               + 可选扩展字段
                               + 由显式协商保护的宿主 API
```

两条规则划定了边界：

1. 新增内容都是可选、增量的。不使用扩展的插件就是普通的上下游 manifest，行为必须与以前
   完全一致。
2. 依赖扩展的插件在 `manifest.requiresExtensions` 中显式声明。未实现该扩展的宿主在安装
   或启用阶段拒绝该插件，而不是加载一个缺少所需 API 却看似正常的插件。

仅靠 `engines.piDesktop` 无法表达这一要求：上游 PI-Desktop 与归元千树都报告
`0.20.1`，任何 semver 范围都无法让 manifest 区分支持扩展的宿主和不支持的宿主。
显式 `requiresExtensions` 握手补上了这个缺口。

## 2. `requiresExtensions` 与能力协商

`manifest.requiresExtensions` 是可选的唯一扩展标识符数组。每个标识符的形态为
`<namespace>.<name>/<正整数版本>`，例如 `sekaiju.stateResources/1`；SDK 用
`^[a-z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+\/[1-9][0-9]*$` 校验。

本宿主实现的扩展：

| 扩展 | 状态 | 新增能力 |
|---|---|---|
| `sekaiju.stateResources/1` | 支持 | `contributes.stateResourceProviders`、`pi.stateResources` API 与会话环境覆盖层 |

### 2.1 校验与宿主行为

- **SDK**：`validateManifest` 校验 `requiresExtensions` 是形态正确、无重复的标识符数组。
  它不拒绝未知标识符，因为协商错误码由宿主负责。
- **Devkit**：`pi-plugin check` 将每项与已知扩展白名单比较。未知项报错误码
  `extension.unsupported`，并带 `location: "manifest.requiresExtensions[<index>]"`；CLI
  会打印该位置。
- **Host-core**：`read_manifest` 对 `requiresExtensions` 声明未知扩展的 manifest 返回
  `EXTENSION_UNSUPPORTED`（JSON-RPC 码 1025），启用已有插件时也做同样检查。覆盖本地
  路径/包安装、开发插件加载、重新启用与内置插件扫描；格式损坏的内置插件会被跳过，
  而不是阻止 host 启动。
- **桌面插件运行时**：`PluginRuntime.loadFromPath` 在启动插件进程前检查
  `requiresExtensions`，抛出的错误带 `EXTENSION_UNSUPPORTED` 代码。因此启用或加载该
  插件会明确失败并保持未加载状态。
- **能力查询**：每个插件进程都可以调用
  `pi.plugin.getCapabilities(): Promise<{ extensions: string[] }>`。它不需要额外权限，
  返回本宿主实现的扩展标识符（当前为 `["sekaiju.stateResources/1"]`）。

### 2.2 失败契约

不支持的扩展绝不能被当成空操作。宿主不得在插件所需 API 缺失时仍加载插件、忽略其贡献
却报告成功。插件可以通过 `pi.plugin.getCapabilities()` 探测可选能力，但运行所必需的
API 必须列入 `requiresExtensions`。

## 3. 扩展 `sekaiju.stateResources/1`

该扩展为会话状态树增加非目录资源，并增加会话级环境覆盖层。

### 3.1 权限与 manifest 贡献

`contributes.stateResourceProviders` 需要高风险的 `state.resourceProvider` 权限，由
SDK 与 host-core 双重校验。provider 贡献的形状为：

```json
{
  "id": "notes",
  "title": "Notes JSON file",
  "capabilities": ["capture", "diff", "restore", "classify"]
}
```

规则：

- 每个插件最多 8 个 provider。
- `id` 匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$` 且在插件内唯一。
- `title` 为非空展示字符串。
- `capabilities` 为非空且无重复的 `capture | diff | restore | classify` 子集。
- provider 键为 `plugin:<plugin_id>:<provider_id>`。
- 空的 `contributes.stateResourceProviders` 不需要权限；任何非空声明都需要
  `state.resourceProvider`。

### 3.2 插件运行时 API

插件通过 `pi.stateResources` 注册回调；回调保留在插件宿主进程内，由 Electron main 在
host-core 请求时调用：

- `registerProvider({ id, capture?, diff?, restore?, classify? })`：回调键必须属于已声明
  能力，且每个已声明的 `capture`/`diff`/`restore` 都需要对应回调。`classify` 可以不提供
  单独回调，因为 capture/diff 结果通过 `changed` 与有界 `delta` 报告分类。
- `unregisterProvider(id)` 撤销 provider。
- `setEnvironment(providerId, entries)` 为当前活跃会话上下文替换该 provider 的会话环境
  覆盖层（`[]` 清空；`value: null` 删除变量）。provider 必须已在 manifest 声明且当前
  已注册，插件必须持有 `state.resourceProvider`；否则以 `PLUGIN_INVALID` 拒绝。
- `getEnvironment(providerId?)` 读取活跃会话的覆盖层条目，按 `providerId` 再按 `name`
  排序。不传参数返回该会话所有 provider 的条目；传入参数时必须是本插件 manifest 已声明
  且当前已注册的 provider，并只返回该项。

provider 回调收到 `operation`、`sessionId`、`pluginId`、`providerId`、`rootKey`、
`workspacePath`、`storageDir`，以及可选的 `targetStateId`、`parentSnapshotRef`、
`targetSnapshotRef`、`currentSnapshotRef` 与当前 `environment` 条目。回调返回
`{ managed, changed, snapshotRef?, delta?, unmanaged?, environment? }`。`managed: true`
要求非空不透明 `snapshotRef`；在 `restore` 时返回的 `environment` 会原子替换该 provider
的覆盖层，省略则保持不变。

**执行边界。** provider 回调运行在插件 Node 运行时中，而不是能力沙箱中。插件主进程具备
用户级权限和原生 Node 内置模块，因此 `state.resourceProvider` 是高危权限，必须经用户
明确授予。宿主负责校验、上限、审计记录与状态持久化；插件自行管理 `storageDir` 下的
快照文件。

宿主上限：

| 限制 | 值 |
|---|---|
| 单次回调超时 | 10 秒 |
| `delta` 每个列表的条目数 | 64 |
| `unmanaged` 条目数 | 64 |
| 序列化结果 | 1 MB |
| `snapshotRef` | 2048 字符 |
| 每个（会话，provider）的环境覆盖层条目数 | 128 |
| 环境覆盖层单个值 | 8192 字节 |

活跃 provider 失败、超时、结果无效或形状非法时，该 provider 标记为 `incomplete`（不可用
时记为 `unmanaged`），绝不报告成功。恢复失败会使状态切换或 fork 以 incomplete 失败。
覆盖层变量名匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；shell/解释器/git 配置键和任何 `PI_*` 键
都会被拒绝，值绝不写入日志。

### 3.3 内置资源插件

三个随应用发布的内置插件使用该扩展：

| 插件 id | Provider id | 能力 | 作用 |
|---|---|---|---|
| `sekaiju.env-resource` | `env` | capture, diff, restore | 会话环境覆盖层、`session_env` 工具、命令与掩码 `env-panel` 视图 |
| `sekaiju.state-resource` | `notes` | capture, diff, restore, classify | 工作区 `notes.json` 快照资源 |
| `sekaiju.sqlite-resource` | `sqlite` | capture, diff, restore | 工作区相对路径 SQLite 数据库资源（由 `databasePath` 配置） |

它们位于 `apps/desktop/resources/plugins/<plugin-id>`，随包携带 README 与
`package.json`（`"type": "commonjs"`），声明 `engines.piDesktop: ">=0.20.0"`、
`requiresExtensions: ["sekaiju.stateResources/1"]`、`categories: ["resources", "official"]`、
非空的 `safetyNotes` 与 `changelog`，以及 `en` / `zh-CN` 的 `name`、
`description`、`safetyNotes`。除 manifest 声明外，它们不获得额外权限。

Bundled 插件默认启用、不可卸载、允许更新，并在每次启动时从随包目录 reconcile，同时保留
用户的启用/作用域状态以及更新的用户安装版本（ADR 0241）。

## 4. 命名空间规则

| 命名空间 | 归属 | 规则 |
|---|---|---|
| `sekaiju.` | 归元千树内置插件 | 保留给本仓库 `apps/desktop/resources/plugins` 下的随包插件；不发给第三方 |
| `pi.` | 上游 / 第一方 | 不发给第三方 |
| `demo.` | 开发夹具 | 不发给第三方 |
| 第三方命名空间 | 插件作者 | 使用自有命名空间，例如 `io.github.<user>.<name>` |

manifest `id` 仍是符合基础 schema 的小写点分 id。第三方插件不得使用 `sekaiju.`、`pi.`
或 `demo.`。

## 5. 交付与分发

扩展插件通过本地插件包交付：

1. 用 `pnpm pi-plugin check` 校验（未知扩展以 `extension.unsupported` 失败并指出
   manifest 位置）。
2. 用 `pnpm pi-plugin pack` 打包；写出不压缩条目的
   `dist/<id>-<version>.piplug`。
3. 在应用中选择 **安装插件包**，选中该 `.piplug` 文件。

目前没有针对 Sekaiju 扩展插件的第三方提交入口。`plugins.aiuo.net` 是上游 PI-Desktop
市场，不接收依赖 Sekaiju 扩展的插件。不要宣称或宣传扩展插件已上架该市场。

## 6. 兼容性与版本

- 扩展标识符以 `<namespace>.<name>/<n>` 版本化。破坏性变更提升 `n`；宿主可以同时实现
  多个版本。破坏性变更不得静默重新定义 `/1`。
- 保持在 `sekaiju.stateResources/1` 内的变更是增量的：新的可选字段与能力不得破坏既有
  manifest 或回调。
- 基础 `schemaVersion: 1` 契约仍对所有上游字段权威。依赖扩展的插件只在通过
  `pi.plugin.getCapabilities()` 报告该扩展的宿主上得到保证；安装器与 README 必须写明
  所需扩展，且不得宣称上游市场兼容。
- `EXTENSION_UNSUPPORTED` 已登记在 `ErrorCodes`，并记录在
  [08-error-codes.md](/zh-CN/spec/03-runtime/08-error-codes)。

## 7. 验收

1. 不带 `requiresExtensions` 的现有插件照常加载。
2. 声明 `sekaiju.stateResources/1` 的 manifest 可以安装和加载；宿主对未知扩展在安装或
   加载时以 `EXTENSION_UNSUPPORTED` 失败并保持插件未加载。
3. `pi-plugin check` 对未知扩展报 `extension.unsupported` 并带
   `manifest.requiresExtensions[i]` 位置。
4. `sekaiju.env-resource`、`sekaiju.state-resource`、`sekaiju.sqlite-resource` 以
   bundled 出现、不可卸载、允许更新，并从随包目录 reconcile。
5. provider 回调、结果上限、环境覆盖层与失败状态符合第 3 节。
6. 命名空间保留与仅本地交付策略符合第 4、5 节。
