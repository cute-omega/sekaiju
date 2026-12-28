<div align="center">

<img src="docs/assets/guanyuan-qianshu/wordmark.png" width="420" alt="归元千树 · Sekaiju" />

# 归元千树 · Sekaiju

### 你干过的每一步，都是树上节点。

**给 AI Agent 的本地优先桌面工作台——会记住的千树、能动手的身体、随时随地能打开的远程窗口，以及把「资源」当一等公民的插件平台。**

[English](README.en.md) · [文档](docs/index.md) · [开发插件](docs/plugin-development.md) · [License](LICENSE)

<img src="docs/image/readme/home.webp" width="92%" alt="归元千树 · Sekaiju" />

</div>

> 当前发布线：0.22.x（当前 0.22.1，Early Preview）。

---

## 为什么是归元千树？

终端 Agent 擅长执行，IDE Agent 擅长改文件。但它们都不记得**上一步之前世界是什么样**，也没有一个让你「回去」的按钮。

归元千树（Sekaiju）只围绕一件事做：**一次会话不是一份聊天记录，而是一棵状态树。**

每个有意义的节点都是一个不可变状态：可以切回去、可以从它分叉出新分支、可以把工作目录事务性地还原到那一刻；历史不再被聊天流冲走，而是作为一棵树持续生长。

树之外，它仍然是一整套 Agent 工作台：项目、会话、模型、工具、技能、MCP、插件——本地优先、模型自由、插件驱动。

## 里面有什么

<table>
<tr>

<td width="50%" valign="top">

### 归元千树 · 状态树

- 每次会话都记录成一棵只追加的状态树
- 从任意历史状态**分叉**出新会话
- **切换 / 还原**事务化执行；托管路径用 git 快照兜底
- 旧会话首次访问时懒导入
- 独立的只读树窗口；缩得很小时节点会退化成点
- 插件可以给每个状态节点贡献**状态资源**（见右）

</td>

<td width="50%" valign="top">

### Computer Use（CUA）

- `Computer` 工具：截图、列窗口、移动、点击、拖拽、滚轮、输入、按键、等待
- **实时看屏**推送到带鉴权的面板，带画布标注层
- 桌面上的穿透式**动作覆盖层**，显示 Agent 正在点哪里
- 硬规则而不是建议：默认关闭、输入动作要审批、锁屏直接拒绝、`Ctrl+Alt+Esc` 急停、审计里对文本做掩码
- 先做 Windows；其他平台明确返回 `NOT_SUPPORTED`，不假装支持

</td>

</tr>
<tr>

<td width="50%" valign="top">

### 随时随地打开这棵树

- 状态树网页端，token 鉴权
- 传输顺序：**LAN → WebRTC P2P → 中继**
- 基于 STUN 的 P2P + DTLS；信令由一个小 Cloudflare Worker 转发
- 中继拿不到会话密钥；配对与中继设置都在应用里
- P2P 被挡时，用手机也能看任务跑得怎么样

</td>

<td width="50%" valign="top">

### 插件，以及把资源做成一等公民

- 面板、视图、命令、Agent 工具、主题、技能、MCP、后台服务
- **Sekaiju Plugin Extensions v1**——在插件清单之上加的一套标准：
  - `stateResourceProviders`：插件在每个状态节点里 **capture / diff / restore** 资源
  - 会话**环境覆盖层**：插件声明的环境变量按层叠加
  - 内置资源插件：`sekaiju.env-resource`、`sekaiju.state-resource`、`sekaiju.sqlite-resource`
  - `requiresExtensions` 显式能力协商——不支持就报错，不会静默失效

</td>

</tr>
</table>

## 快速开始

要求：**Node.js ≥ 22.19**、**pnpm ≥ 10**，以及稳定的 Rust 工具链（宿主核心是 Rust）。

```bash
git clone https://github.com/cute-omega/sekaiju.git
cd sekaiju

pnpm install
pnpm build          # 构建 JS 包与 release 版 host-core
pnpm dev            # 启动 Electron 应用
pnpm test           # JS 测试套件 + host-core 测试
```

构建产物位置：Electron 打包结果在 `apps/desktop/out/`（git 忽略），Rust 宿主在 `target/debug/pi-desktop-host-core` 或 `target/release/…`；没有顶层 `dist/`。

文档站（VitePress）在 `docs/`：

```bash
pnpm docs:dev       # 本地文档服务
pnpm docs:check     # 校验多语言、链接与规范镜像
```

## 目录怎么放

| 路径 | 是什么 |
| --- | --- |
| `apps/desktop` | Electron 应用：主进程、preload 桥、渲染层 |
| `crates/host-core` | Rust 宿主：会话、工具、状态树、插件宿主 |
| `packages/` | 共享 TS 包：插件 SDK、devkit、宿主运行时、agent 运行时 |
| `workers/web-access-relay` | Cloudflare Worker 中继（网页访问的兜底路径） |
| `apps/desktop/resources/plugins` | 随安装包发布的内置插件 |
| `docs/spec` · `docs/adr` | 规范与决策记录 |

## 插件标准

归元千树沿用上游 PI-Desktop 的 `schemaVersion: 1` 插件清单契约，现有插件照常工作；在此之上加 **Sekaiju Plugin Extensions v1**：`state.resourceProvider` 权限、`contributes.stateResourceProviders`、`pi.stateResources` API（含环境覆盖层），以及 `requiresExtensions` 能力协商。`sekaiju.*` 保留给内置插件；第三方插件使用自己的命名空间，以 `.piplug` 包本地安装。

## 许可证与来源

归元千树是 vastsa 的 **[PI-Desktop](https://github.com/vastsa/PI-Desktop) 的修改版分支**，按 **GNU Lesser General Public License v3.0** 发布（见 [LICENSE](LICENSE)）。状态树、Computer Use、网页访问 / P2P 以及 Sekaiju Plugin Extensions 都是本仓库新增的部分。
