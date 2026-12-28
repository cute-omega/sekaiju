<div align="center">

<img src="docs/assets/guanyuan-qianshu/wordmark.png" width="420" alt="归元千树 · Sekaiju" />

# 归元千树 · Sekaiju

### Every state of your work is a node in the tree.

**A local-first desktop workspace for AI agents — a state tree that remembers, a body that can use the computer, a remote window you can open from anywhere, and a plugin platform built for resources.**

[简体中文](README.md) · [Documentation](docs/index.md) · [Build a plugin](docs/plugin-development.md) · [License](LICENSE)

<img src="docs/image/readme/home.webp" width="92%" alt="Sekaiju" />

</div>

> Current release line: 0.22.x (current 0.22.1, Early Preview).

---

## Why Sekaiju?

Terminal agents are good at executing. IDE agents are good at editing. Neither remembers **what the world looked like before the last step** — and none of them gives you a way to go back there.

归元千树 (Sekaiju) is a desktop workspace for AI agents built around one idea: **a session is not a chat log, it is a tree of states.**

Every meaningful point in your work becomes an immutable state node. You can switch back to it, fork a new branch from it, restore the working directory to it, and watch the whole history grow as a tree instead of scrolling away in a transcript.

Around that tree is a complete agent workspace: projects, sessions, models, tools, skills, MCP, plugins — local-first, model-agnostic, plugin-powered.

## What's inside

<table>
<tr>

<td width="50%" valign="top">

### 归元千树 · the state tree

- Every session is recorded as an append-only tree of states
- **Fork** any past state into a new session branch
- **Switch / restore** transactionally, with git-backed directory snapshots for managed paths
- Legacy sessions imported lazily on first access
- A separate read-only tree window — zoomed far out, nodes collapse to dots
- Plugin-contributed **state resources** captured per node (see below)

</td>

<td width="50%" valign="top">

### Computer Use (CUA)

- `Computer` tool: screenshot, list windows, move, click, drag, scroll, type, key, wait
- **Live screen view** streamed to the authenticated panel, with a canvas annotation layer
- Click-through **action overlay** showing where the agent is acting
- Hard rules, not suggestions: off by default, approvals for input actions, refuses input while the screen is locked, `Ctrl+Alt+Esc` emergency stop, action-level audit masks
- Windows first; other platforms report `NOT_SUPPORTED` instead of pretending

</td>

</tr>
<tr>

<td width="50%" valign="top">

### Open the tree from anywhere

- Web client for the state tree behind token authentication
- Transport order: **LAN → WebRTC P2P → relay**
- STUN-based P2P with DTLS; signaling relayed by a small Cloudflare Worker
- The relay never sees session keys; pairing and relay settings live in the app
- Check on a run from your phone even when P2P is blocked

</td>

<td width="50%" valign="top">

### Plugins, and resources as first-class

- Panels, views, commands, agent tools, themes, skills, MCP servers, background services
- **Sekaiju Plugin Extensions v1** — our additive standard on top of the plugin manifest:
  - `stateResourceProviders`: plugins **capture / diff / restore** resources inside each state node
  - Session **environment overlays** with plugin-declared env values
  - Built-in resource plugins: `sekaiju.env-resource`, `sekaiju.state-resource`, `sekaiju.sqlite-resource`
  - Explicit capability negotiation via `requiresExtensions` — no silent no-ops

</td>

</tr>
</table>

## Quick start

Requirements: **Node.js ≥ 22.19**, **pnpm ≥ 10**, and a stable Rust toolchain (the host core is Rust).

```bash
git clone https://github.com/cute-omega/sekaiju.git
cd sekaiju

pnpm install
pnpm build          # build JS packages and the release host-core
pnpm dev            # start the Electron app
pnpm test           # JS suites + host-core tests
```

Build outputs: the Electron bundle lands in `apps/desktop/out/` (git-ignored), and the Rust host binary lands in `target/debug/pi-desktop-host-core` or `target/release/…`; there is no top-level `dist/`.

Docs site (VitePress) lives in `docs/`:

```bash
pnpm docs:dev       # local docs server
pnpm docs:check     # verify locales, links and spec mirrors
```

## Where things live

| Path | What it is |
| --- | --- |
| `apps/desktop` | Electron app: main process, preload bridges, renderer |
| `crates/host-core` | Rust host: sessions, tools, state tree, plugin host |
| `packages/` | Shared TS packages: plugin SDK, devkit, host runtime, agent runtime |
| `workers/web-access-relay` | Cloudflare Worker relay (web access fallback path) |
| `apps/desktop/resources/plugins` | Built-in plugins shipped with the app |
| `docs/spec` · `docs/adr` | Specifications and decision records |

## Plugin standard

Sekaiju keeps the upstream PI-Desktop `schemaVersion: 1` manifest contract so existing plugins keep working, and adds **Sekaiju Plugin Extensions v1**: the `state.resourceProvider` permission, `contributes.stateResourceProviders`, the `pi.stateResources` API (including environment overlays), and the `requiresExtensions` capability handshake. `sekaiju.*` ids are reserved for built-in plugins; third-party plugins use their own namespace and install `.piplug` packages locally.

## License & provenance

Sekaiju is a **modified fork of [PI-Desktop](https://github.com/vastsa/PI-Desktop)** by vastsa, distributed under the **GNU Lesser General Public License v3.0** (see [LICENSE](LICENSE)). The state tree, computer use, web access / P2P and the Sekaiju Plugin Extensions are additions made in this repository.
