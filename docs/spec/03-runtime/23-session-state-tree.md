# 23. Session State Tree (Design Capture and Gap Analysis)

- Status: **Proposed design / gap analysis only; not implemented**
- Date: 2026-12-25
- Scope: compare the user's original state-machine design with the current
  `feat/session-tree` implementation and record a staged implementation plan.
- Related: [10-session-state-machine.md](10-session-state-machine.md),
  [04-ux/08-component-spec.md](../04-ux/08-component-spec.md) §20C,
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md), ADR 0043, ADR 0329.

This document captures an original product design that is broader than the
current `SessionTreeDialog` / `session.tree` feature. Nothing in this file
changes the shipped runtime, IPC, or persistence contract yet.

## 0. User's original design (verbatim, Chinese)

> 这个项目的最初设计是把整个agent的会话变成一个由若干不可变状态（既包括上下文，也包括外部资源）构成的状态机，并在单独的窗口里显示状态相关关系。如果从一个节点出发，只有上下文增加而外部资源不变，则构成状态树上的一条平行边；从一个节点出发造成了外部资源变化，则新的节点应该在树向下（树根在最顶端）长出的一层。用户可以通过鼠标悬浮预览节点状态摘要，然后双击切换到任何一个节点状态，尝试无数种可能。这个agent想起一个类似寻道大千的名字，突出状态树的特点

Working translation of the requirements:

1. The whole agent session is a state machine made of immutable states.
2. A state snapshot contains both the agent context and external resources.
3. A separate window displays the relationships between states.
4. A transition that only adds context while external resources stay unchanged
   is a **parallel edge** in the state tree.
5. A transition that changes external resources creates a new node **one layer
   lower** in the tree; the root is at the top.
6. Hovering a node previews its state summary.
7. Double-clicking a node switches the live session to that state, so the user
   can try many possible continuations.
8. The product wants a Chinese game-style name reminiscent of 寻道大千 that
   emphasizes the state tree.

## 1. What the repository implements today

The current `feat/session-tree` work is a **regenerate-history dialog**, not the
immutable context-plus-resource state machine described above.

### 1.1 Current `session.tree` read model and dialog

- `crates/host-core/src/session_tree.rs` reads one session and returns
  `{sessionId, leafId, running, messages, compactions, branches, truncated}`.
  `messages` is the live linear transcript, `compactions` is the compaction
  checkpoint chain, and `branches` groups the `message_revisions` families
  rooted at user turns by `rootUserId`.
- Archived variants are stored in `sessions/<id>.revisions.jsonl` and indexed
  by `message_revisions`; switching calls the existing
  archive-then-`session.activateRevision` path, which rewrites the live
  transcript. Fork reuses `session.fork` with a live message as
  `throughMessageId`.
- `apps/desktop/src/components/SessionTreeDialog.tsx` is a modal overlay inside
  the main renderer window, opened from the conversation topbar branch icon.
  The layout in `apps/desktop/src/features/session-tree/layout.ts` puts the
  linear transcript in column 0, hangs compactions below their rows, and puts
  every regenerate family in a column to the right.
- Node interaction is click-to-select, then buttons for switch / continue /
  fork. There is no hover summary and no double-click-to-switch.
- `docs/spec/03-runtime/10-session-state-machine.md` is a different concept: it
  defines session/turn lifecycle and Plan/Goal operating-mode transitions. It
  does not define immutable session snapshot states.

### 1.2 Requirement-by-requirement gap

| Original design requirement | Current implementation | Gap |
|---|---|---|
| Whole agent session = state machine of immutable states | Mutable live transcript JSONL plus SQLite index; `message_revisions` archives only regenerate branches per user turn | No immutable state node or whole-state snapshot; only regenerate variants are retained |
| State = context + external resources | `session.tree` models transcript messages and compaction checkpoints only | External resources are not part of a state model or snapshot |
| Separate window | Modal `SessionTreeDialog` rendered in the main window via a portal | No independent window, route, or window-level session binding |
| Context-only transition = parallel edge | Layout rows follow transcript position; regenerate families use right-side columns and `branch` edges; resource changes are invisible | Edges are not classified by resource equality; y-position is not resource depth |
| External-resource change = next layer down, root at top | Message rows go downward; no resource transition or depth calculation | Need a new resource-aware layout; current layout cannot express the rule |
| Hover preview of state summary | No hover/focus preview; click selects a node and fills the right detail pane | Need lazy preview API plus hover/focus popover |
| Double-click to switch to any state | Click selects, then a button calls `session.activateRevision`; only archived regenerate variants can switch; messages and checkpoints cannot be selected as switch targets | No arbitrary state switch, no double-click path, no state restoration |
| Try many possible continuations | Regenerate variants and session fork; switching rewrites the live transcript only | No branch-from-any-state model, no external resource restore, no safe exploration loop |
| Game-style name emphasizing the state tree | UI copy is generic "Session tree" / "会话树" | Naming is still open; candidates are listed in §6 |

### 1.3 What can be reused

| Existing asset | What it already does | Limits / reuse path |
|---|---|---|
| `crates/host-core/src/transcripts.rs` and `sessions.rs` | Canonical `MessageRecord` / `CompactionRecord`, atomic JSONL append, transcript/index locking, message-id stable rewrites | Context snapshots can reference canonical message/compaction blobs instead of copying growing transcripts; reuse persistence and rewrite primitives. `.revisions.jsonl` already showed why copying growing suffixes is quadratic — use content-addressed/delta context manifests |
| `message_revisions` + `session.tree` + `SessionTreeDialog` | Working read-model RPC, pure layout, i18n keys, guards, tests, dialog shell | Reuse as the **legacy regenerate-history view** and as the starting point for a new read-only state-tree window; do not overload its semantics |
| `crates/host-core/src/review.rs` and `review-changes/` | Captures pre-tool bytes for `Write`/`Edit`, hashes before/after, stores bounded reversible snapshots (16 MB), blocks rollback on after-hash mismatch, `review.rollback` restores one file/removes a created file | Reuse hash/conflict/atomic-restore ideas and per-file CAS; not enough alone: it is one tool-call file scope, only `Write`/`Edit`, bounded, and does not snapshot a full workspace or Bash changes |
| `session_worktrees` (ADR 0329) | Opt-in isolated session gets its own git worktree/branch, host-owned git runner, merge/sync, cleanup | Reuse for safe external-resource isolation and later git-aware snapshots; it creates one worktree per session, not one snapshot per state |
| `attachments/` and `sessions/fork_files.rs` | Content-addressed attachment blobs; fork copies/rewrites referenced pasted inputs in session scratch | Reuse for session-owned resource snapshots and restore of referenced attachments/scratch files |
| `sessions.rs` replace/activate/fork helpers and host-core lock/RPC model | One host owner for SQLite, transcript files, workspace resolution, session guards, and atomic operations | Use the same host-core ownership and guard style for state switching; switching must restore both transcript and resources under a session-scoped transition lock |
| `features/session-tree/layout.ts`, `actions.ts`, shared `SessionTree` types, locale catalogs | Pure layout, pure guard predicates, testable action rules, nine localized catalogs | Reuse layout/edge rendering infrastructure, but replace the layout semantics for resource depth and parallel edges; keep old tests/contracts green |

### 1.4 Hard gaps not covered by existing pieces

- No `state` entity, immutable snapshot store, state tree edges, or current-state
  cursor.
- No resource manifest covering a workspace tree, deletion/creation state,
  session scratch, or changes made by `Bash`/plugin/MCP tools.
- No capture hook at durable agent steps and no failure/gap semantics when a
  snapshot cannot be captured.
- No transactional restore of context and external resources, no conflict
  detection against current workspace drift, and no crash-recovery journal for
  a switch.
- No separate Electron window, hover preview API, or double-click state switch.
- `review.rollback` is not a state restore: it is one message-scoped file
  rollback, and it does not restore conversation context or a full workspace.
- Remote sessions, read-only sessions, running turns, permissions, and
  out-of-workspace side effects still need explicit guard/limitation rules.

## 2. Proposed target model

### 2.1 Definitions and invariants

- **State node**: one immutable snapshot reference plus immutable metadata.
  Once written, a state's context manifest, resource manifest, and summaries
  never change.
- **Transition edge**: created when a new durable agent step produces a new
  state. Each child has one parent in the tree projection; the root starts at
  the initial session snapshot and sits at the top.
- **Context-only transition (`context` edge / parallel edge)**: the new state's
  resource manifest hash equals its parent's resource manifest hash. The child
  keeps the parent's `resourceDepth` and is drawn as a parallel edge/sibling in
  the same layer.
- **Resource change (`resources` edge / downward edge)**: the resource manifest
  differs from the parent's. The child gets `resourceDepth = parent + 1` and is
  drawn one layer lower.
- **Current cursor**: `currentStateId` is a movable pointer, not a mutation of
  any state. Switching to node X sets the cursor to X and makes the live
  transcript/resources match X; the next agent step creates a new child of X.
- **Capture completeness**: a state is `complete` only when both context and
  resource manifests are durable and verified. A failed capture is explicit
  (`incomplete`/gap), never silently treated as a valid switch target.
- **Security invariant**: restoring an old state never restores old permission
  grants, secrets, or security policy. Those stay at the current session/app
  policy; context snapshots record model/mode context but not a weaker security
  profile.

### 2.2 Storage model

Keep SQLite as the host-core index and large immutable bytes in a host-owned
content-addressed store under `data_dir/state-snapshots/` (following the
existing rule that the DB does not store large payloads).

```text
<data_dir>/state-snapshots/
  objects/sha256/<hash>          # canonical message/compaction/resource bytes
  contexts/<contextSnapshotId>.json
  resources/<resourceSnapshotId>.json
```

SQLite additions (new migration, additive; old databases open without data
loss):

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

- `ContextSnapshot`: ordered references to canonical message/compaction blobs
  (`kind + recordHash`), plus a bounded session-context config digest
  (provider/model/thinking/mode where relevant) and summary metadata. New
  states share unchanged message blobs and append delta references; they do not
  copy the whole transcript.
- `ResourceSnapshot`: a provider-indexed manifest with content-addressed
  tree/file entries (type, relative path, mode, size, SHA-256, exists) and
  explicit `unmanaged` entries. Start with providers for the session workspace
  (project/worktree/scratch root) and session-owned scratch/attachments; later
  add git-worktree metadata or other explicit providers.
- Snapshot writes use temp file + fsync + atomic rename; the DB row and head
  update happen only after manifests/blobs are durable. Startup reconciles
  orphan temp/objects, and session deletion removes that session's snapshot
  tree. Retention/GC must never delete blobs referenced by a reachable state or
  a live session head.

### 2.3 Capture boundaries and classification

- Capture at durable agent boundaries, never during streaming tokens: root
  before the first prompt; after a committed user message; after an assistant
  message finalizes; after a compaction; after a tool result commits. Read-only
  steps may reuse the parent resource manifest/root after a verified no-change
  check; any tool that can mutate resources (`Write`, `Edit`, `Bash`, unknown or
  external tools) runs a resource capture/diff before the next step proceeds.
- Capture is performed by host-core after transcript persistence and tool
  completion, under a session transition lock. If capture fails, the state is
  recorded as incomplete with a reason; switching across an incomplete state is
  refused instead of silently losing state.
- `resourcesEqual(parent, child)` compares provider manifests (including
  creation/deletion of files, not only modifications). Equal → `context` edge;
  different → `resources` edge. A state with neither context nor resource
  changes is not created.
- First implementation scope: files inside the session's resolved workspace and
  session-owned scratch/attachments. Out-of-workspace filesystem writes,
  processes, network calls, MCP/browser server state, secrets, and OS services
  are recorded as unmanaged/unsupported for now; a capability-aware provider
  can be added later. This boundary must be visible in summaries, not hidden.

### 2.4 Read model, RPC, and separate window

Keep existing `session.tree` unchanged for compatibility. Add a new additive
surface (names are provisional) implemented in host-core and exposed through
the existing IPC/preload allowlist:

- `session.states.list({sessionId})` →
  `{sessionId, currentStateId, states: [{id, parentId, edgeKind,
  resourceDepth, captureStatus, createdAt, summary}], truncated}`. Returns
  compact node/edge metadata for the window without file payloads.
- `session.states.preview({sessionId, stateId})` → bounded state summary:
  context delta (message count, last user/assistant text preview, model/mode),
  resource delta (`added/modified/deleted` paths with counts and bounded diff
  stats), parent/edge/depth, and any unsupported-resource warnings. Hover
  preview calls this lazily and caches per state id.
- `session.states.switch({sessionId, stateId, expectedCurrentStateId,
  confirmResourceRestore?})` → validated switch/restore result; emits a host
  state-changed event so the main window and tree window refresh.
- Optional later `session.states.fork({sessionId, stateId})` to create an
  independent session whose root is a selected state; not required for the
  first switch/continue loop.

The separate state-tree window is an Electron `BrowserWindow` created by the
thin main process (window URL/route `state-tree?sessionId=...`, isolated
preload; no SQLite/filesystem access in the renderer). It opens from the
topbar/menu as a dedicated window, keeps its own selected node, listens to
state events, and closes cleanly on session deletion or project switch. The
main renderer's composer remains the place where the user continues after a
switch.

### 2.5 Tree layout, hover, and double-click

- **Layout**: root at top. `y = resourceDepth` (resource-changing transitions
  move down one layer); nodes reached by `context` edges stay in the parent's
  layer and are arranged as parallel siblings/columns with parallel-edge
  styling. Multiple children of the same node cannot overlap; edges are drawn
  from parent to child with a distinct style for `context` (parallel) and
  `resources` (downward layer change).
- **Hover preview**: hovering or keyboard-focusing a node opens an anchored
  popover with the bounded state summary (lazy `preview` fetch, loading/error
  states); clicking selects, and the popover is accessible (`aria-describedby`
  or an equivalent labeled region).
- **Double-click switch**: double-clicking a node invokes the guarded switch
  action; a keyboard equivalent (Enter / explicit Switch button) is required
  for accessibility. While a turn is running, or for remote/read-only sessions,
  switching is disabled with the existing warning/guard vocabulary. A switch
  that would overwrite drifted external resources returns a conflict summary
  and requires explicit confirmation; it never silently overwrites user work.
- After switching, the tree keeps the selected state as the live cursor, the
  main window transcript reflects the restored context, and normal prompting
  creates a new child state so the user can try another continuation.

### 2.6 Transactional switch and resource restore

1. Host validates idle session, local permission/capability, target state
   completeness, and `expectedCurrentStateId` (optimistic concurrency).
2. Host acquires the session transition/tool write lock, invalidates hashline
   caches, and verifies current workspace against the current state's resource
   manifest. Drift from the user/another process yields `STATE_CONFLICT` with
   paths; no partial write occurs.
3. Host restores resources provider-by-provider from the target manifest:
   write/replace/delete files from CAS blobs via temp+rename, restore
   scratch/attachment references as needed, preserve modes/symlinks within the
   stated scope. A restore journal records the before-images so crash recovery
   can finish or roll back before serving a new turn.
4. Host rewrites the live transcript/index to the target context snapshot
   using the same host-owned rewrite primitives, then updates
   `session_state_heads.current_state_id` in the same publication step.
5. Target state snapshots remain untouched; the previous state remains in the
   tree. A subsequent durable agent step creates a new child of the target
   state and classifies its edge again. Any failure reports the stage and
   leaves a recoverable, observable journal state.

## 3. Phased implementation plan

### Phase 0 — Design capture (this round)

- Add this spec and the Chinese mirror; sync navigation/spec cross-references.
- No implementation code, no runtime/RPC changes, no Electron tests, no E2E.
- Exit criterion: the original requirement and gap analysis are reviewable in
  the repository and the implementation phases below are agreed.

### Phase 1 — State recorder, immutable store, and read RPC

- Add snapshot stores/providers, schema migration, state capture at durable
  boundaries, context/resource manifests, edge classification, current-state
  head, retention/orphan cleanup, and `session.states.list` / `preview`.
- Keep all existing session, regenerate, review, and worktree behavior
  unchanged; state capture is additive.
- Tests: host-core unit/integration tests for deterministic hashing,
  context-manifest sharing, file create/modify/delete/binary/symlink/ignored
  handling, `Bash`/Write/Edit/unknown-tool change detection, equal-manifest
  classification, incomplete capture failure, crash/orphan recovery, and RPC
  contract tests. This phase needs no E2E.

### Phase 2 — Separate state-tree window and hover preview (read-only)

- Add the Electron separate window, IPC/preload surface, state-tree reducer and
  layout: `resourceDepth` layers, parallel context edges, downward resource
  edges, zoom/pan/virtualization for large trees.
- Add hover/focus preview popover using `session.states.preview`, loading/error
  states, i18n in all shipped locales, keyboard and screen-reader parity.
- Keep double-click switch disabled until Phase 3; retain the existing
  `SessionTreeDialog` as the legacy regenerate view.
- Tests: pure layout tests for layer/parallel-edge geometry, preview cache and
  stale-request guards, window lifecycle/IPC safety, accessibility and i18n
  catalog tests. No E2E.

### Phase 3 — Double-click switch, resource restore, and branching

- Add `session.states.switch` with validation, optimistic concurrency,
  transactional context/index restore, provider restore, conflict reporting,
  recovery journal, and host event refresh.
- Wire double-click + keyboard equivalent, guards for running/remote/read-only
  sessions, confirmation for drifted resources, and branch creation from the
  restored node. Verify target state immutability after switching.
- Tests: host-core integration against temporary workspaces and real git
  repositories (restore exact files/deletions/attachments, drift conflict, crash
  recovery, switch then continue produces a child with correct edge/depth);
  renderer interaction tests for double-click, focus, guards, and state refresh.
- E2E/UI walkthrough is deferred; run only when the user confirms at least 10
  minutes with no desktop operations, per the current environment constraint.

### Phase 4 — Resource breadth, legacy import, and hardening

- Add git-aware/worktree resource provider and any approved external resource
  providers; define explicit `managed`/`unmanaged` reporting and capability
  checks for remote sessions.
- Import existing sessions lazily (current transcript + current workspace as
  root state; optionally map legacy regenerate variants into context-edge
  branches) without rewriting old data destructively.
- Add retention caps/GC verification, large-session performance benchmarks,
  migration/upgrade tests, and full regression coverage. E2E only under the
  same 10-minute idle constraint.

## 4. Open decisions for review

1. Which external resources are in the first supported scope beyond workspace
   files and session scratch/attachments? (git metadata, MCP state, browser,
   external services are candidates but need explicit provider contracts.)
2. Capture granularity budget: every committed message/tool step is the
   faithful model; decide the latency/size budget and whether large workspaces
   use incremental providers or a turn-level fallback marked as such.
3. Retention policy for old immutable states and blob GC, including whether
   switching across an incomplete capture is always blocked or can be
   explicitly confirmed.
4. Whether switching a remote session is ever supported (current remote safety
   requires local-only mutation) or remains read-only.
5. Product name choice from the candidates below.

## 5. Candidate names

- **溯道千枝** — 谐音“寻道大千”，突出回溯任意状态与枝状状态树。
- **归元千树** — “归元”对应回到不可变快照，“千树”对应根在顶端的因果状态树。
- **演道万象** — “演”对应推演和尝试无数种可能，“万象”对应每个状态是一个世界。
