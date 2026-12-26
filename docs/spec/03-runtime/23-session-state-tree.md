# 23. 归元千树 — Session State Tree (Design Capture and Gap Analysis)

- Status: **Phases 1–7 and Stage 8a web access implemented**
- Date: 2026-12-25
- Product name: **归元千树** (Guiyuan Qianshu; English/technical identifiers
  keep using `state tree`, `session_states`, `session.tree`, etc.)
- Scope: compare the user's original state-machine design with the current
  `feat/session-tree` implementation and record a staged implementation plan.
- Related: [10-session-state-machine.md](10-session-state-machine.md),
  [04-ux/08-component-spec.md](../04-ux/08-component-spec.md) §20C,
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md), ADR 0043, ADR 0329.

归元千树 treats an agent session as a state machine of immutable states: one state
is the agent context plus its external resource state. The name combines “归元”
(returning to an immutable snapshot) with “千树” (a state tree rooted at the
top). Context, directory snapshot, and the immutable state node that ties them
together form one indivisible unit (“三位一体”); branches growing from the same
node are parallel worlds the user can switch between and explore.

Phases 1–7 add the storage/read RPC, the separate state-tree window,
transactional switching with directory/transcript restore, drift confirmation
and backup states, `directory-git` provider hardening, lazy legacy-session
import, retention-window/GC coverage, deriving an independent forked session
from any immutable state, plugin-provided non-directory resource providers
(capture, diff, restore, preview summaries, drift conflicts, shared fork state,
and explicit incomplete semantics), and a true session environment overlay
provider: each provider owns its overlay entries, host-core applies them to Bash
children, snapshots them through provider callbacks, and restores them on state
switch/fork.

## 0. User's original design (verbatim, Chinese)

> 这个项目的最初设计是把整个agent的会话变成一个由若干不可变状态（既包括上下文，也包括外部资源）构成的状态机，并在单独的窗口里显示状态相关关系。如果从一个节点出发，只有上下文增加而外部资源不变，则构成状态树上的一条平行边；从一个节点出发造成了外部资源变化，则新的节点应该在树向下（树根在最顶端）长出的一层。用户可以通过鼠标悬浮预览节点状态摘要，然后双击切换到任何一个节点状态，尝试无数种可能。这个agent想起一个类似寻道大千的名字，突出状态树的特点

Working translation and scoped interpretation:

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
8. The product name is now decided: **归元千树**.

**External-resource scope decision (updated for Phase 6):** the built-in
provider snapshots **one managed directory** with git. Phase 6 adds declared
plugin resource providers for non-directory resources (for example a notes file
or database state): each provider captures, diffs, and restores opaque
snapshots under a host-supplied storage directory; unavailable or headless
providers degrade to `unmanaged` while existing directory behavior is
preserved. Resources without a declared provider remain `unmanaged`.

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
| State = context + external resources (scoped to one directory with git) | `session.tree` models transcript messages and compaction checkpoints only; no directory snapshot per state | Directory resource state is not part of a state model, snapshot, or restore path |
| Separate window | Modal `SessionTreeDialog` rendered in the main window via a portal | No independent window, route, or window-level session binding |
| Context-only transition = parallel edge | Layout rows follow transcript position; regenerate families use right-side columns and `branch` edges; resource changes are invisible | Edges are not classified by resource equality; y-position is not resource depth |
| External-resource change = next layer down, root at top | Message rows go downward; no resource transition or depth calculation | Need a new resource-aware layout; current layout cannot express the rule |
| Hover preview of state summary | No hover/focus preview; click selects a node and fills the right detail pane | Need lazy preview API plus hover/focus popover |
| Double-click to switch to any state | Click selects, then a button calls `session.activateRevision`; only archived regenerate variants can switch; messages and checkpoints cannot be selected as switch targets | No arbitrary state switch, no double-click path, no directory restoration |
| Try many possible continuations | Regenerate variants and session fork; switching rewrites the live transcript only | No branch-from-any-state model, no directory resource restore, no safe exploration loop |
| Product name 归元千树 emphasizing the state tree | UI copy is generic "Session tree" / "会话树" | Only the design name is decided in this capture; runtime copy is unchanged until implementation |

### 1.3 What can be reused

| Existing asset | What it already does | Limits / reuse path |
|---|---|---|
| `crates/host-core/src/transcripts.rs` and `sessions.rs` | Canonical `MessageRecord` / `CompactionRecord`, atomic JSONL append, transcript/index locking, message-id stable rewrites | Context snapshots can reference canonical message/compaction blobs instead of copying growing transcripts; reuse persistence and rewrite primitives. `.revisions.jsonl` already showed why copying growing suffixes is quadratic — use content-addressed/delta context manifests |
| `message_revisions` + `session.tree` + `SessionTreeDialog` | Working read-model RPC, pure layout, i18n keys, guards, tests, dialog shell | Reuse as the **legacy regenerate-history view** and as the starting point for a new read-only state-tree window; do not overload its semantics |
| `crates/host-core/src/review.rs` and `review-changes/` | Captures pre-tool bytes for `Write`/`Edit`, hashes before/after, stores bounded reversible snapshots (16 MB), blocks rollback on after-hash mismatch, `review.rollback` restores one file/removes a created file | Reuse hash/conflict/atomic-restore ideas; not enough alone: it is one tool-call file scope, only `Write`/`Edit`, bounded, and does not snapshot a full directory or Bash changes |
| `session_worktrees` (ADR 0329) | Opt-in isolated session gets its own git worktree/branch, host-owned git runner, merge/sync, cleanup | Reuse its host-owned git execution conventions for directory snapshots; it creates one worktree per session, not one snapshot per state |
| `attachments/` and `sessions/fork_files.rs` | Content-addressed attachment blobs; fork copies/rewrites referenced pasted inputs in session scratch | Reuse for context-owned attachments/scratch references; they are not part of the directory resource snapshot |
| `sessions.rs` replace/activate/fork helpers and host-core lock/RPC model | One host owner for SQLite, transcript files, workspace resolution, session guards, and atomic operations | Use the same host-core ownership and guard style for state switching; switching must restore both transcript and directory under a session-scoped transition lock |
| `features/session-tree/layout.ts`, `actions.ts`, shared `SessionTree` types, locale catalogs | Pure layout, pure guard predicates, testable action rules, nine localized catalogs | Reuse layout/edge rendering infrastructure, but replace the layout semantics for resource depth and parallel edges; keep old tests/contracts green |

### 1.4 Hard gaps not covered by existing pieces

- No `state` entity, immutable snapshot store, state tree edges, or current-state
  cursor.
- No capture hook at durable agent steps and no failure/gap semantics when a
  snapshot cannot be captured.
- No durable per-state directory snapshot, no restore through git, and no
  classification of "directory unchanged" vs "directory changed".
- No transactional restore of context and directory resources, no conflict
  detection against workspace drift, and no crash-recovery journal for a switch.
- No separate Electron window, hover preview API, or double-click state switch.
- `review.rollback` is not a state restore: it is one message-scoped file
  rollback, and it does not restore conversation context or a full directory.
- Non-directory resources (databases, APIs, MCP/browser state, processes,
  network services) had no provider contract at initial capture; Phase 6 adds
  declared plugin resource providers (§2.5). Resources without a provider
  remain `unmanaged`.

## 2. Proposed target model (归元千树)

### 2.1 Definitions and invariants

- **State node**: one immutable snapshot reference plus immutable metadata.
  Once written, a state's context manifest, directory snapshot reference, and
  summaries never change.
- **Transition edge**: created when a new durable agent step produces a new
  state. Each child has one parent in the tree projection; the root starts at
  the initial session snapshot and sits at the top.
- **Context-only transition (`context` edge / parallel edge)**: the new state's
  directory tree hash equals its parent's directory tree hash and every managed
  complete plugin resource provider reports `changed: false`. The child keeps
  the parent's `resourceDepth` and is drawn as a parallel edge/sibling in the
  same layer.
- **Resource change (`resources` edge / downward edge)**: the managed
  directory's git tree hash differs from the parent's, or a managed plugin
  provider reports `changed: true`. The child gets `resourceDepth = parent + 1`
  and is drawn one layer lower.
- **Current cursor**: `currentStateId` is a movable pointer, not a mutation of
  any state. Switching to node X sets the cursor to X and makes the live
  transcript and managed directory match X; the next agent step creates a new
  child of X.
- **Capture completeness**: a state is `complete` only when both context and
  directory snapshot are durable and verified. A failed capture is explicit
  (`incomplete`/gap), never silently treated as a valid switch target.
- **Security invariant**: restoring an old state never restores old permission
  grants, secrets, or security policy. Those stay at the current session/app
  policy; context snapshots record model/mode context but not a weaker security
  profile.

### 2.2 Storage model

Keep SQLite as the host-core index and large immutable bytes outside the DB:
context record blobs in a host-owned content-addressed store, and directory
snapshots as git objects in a **host-owned snapshot git repository** (never in
the user's project `.git` refs/index).

```text
<data_dir>/state-snapshots/
  objects/sha256/<hash>          # canonical context message/compaction bytes
  contexts/<contextSnapshotId>.json
  git/<sessionId>.git/           # host-owned git object store for directory snapshots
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
  resource_tree_hash    TEXT NOT NULL, -- git tree hash; quick equality check
  capture_status        TEXT NOT NULL, -- complete | incomplete
  transition_kind       TEXT,          -- user | assistant | tool | compaction | switch-branch
  summary_json          TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);
CREATE INDEX idx_session_states_session_created
  ON session_states(session_id, created_at, id);

CREATE TABLE session_state_resources (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,       -- owner that captured the snapshot; no FK (forks share it)
  provider        TEXT NOT NULL,       -- built-in: directory-git; plugin key plugin:<pluginId>:<providerId>
  root_key        TEXT NOT NULL,       -- canonical identity of the managed directory
  commit_hash     TEXT NOT NULL,       -- snapshot commit in the host-owned git repo; '' for provider rows
  tree_hash       TEXT NOT NULL,       -- git tree object for the directory state; '' for provider rows
  created_at      INTEGER NOT NULL,
  snapshot_ref    TEXT NOT NULL DEFAULT '', -- opaque plugin snapshot reference (schema v27)
  status          TEXT NOT NULL DEFAULT 'complete', -- complete | unmanaged | incomplete (schema v27)
  summary_json    TEXT NOT NULL DEFAULT '{}'        -- bounded provider summary (schema v27)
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
  session_id   TEXT NOT NULL,       -- owning session (deleted with sessions)
  provider_key TEXT NOT NULL,       -- plugin:<pluginId>:<providerId>
  name         TEXT NOT NULL,       -- ^[A-Za-z_][A-Za-z0-9_]*$
  value        TEXT,                -- NULL explicitly removes the variable
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, provider_key, name)
);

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
- `ResourceSnapshot` (`provider = directory-git`): one immutable git tree (and
  its host snapshot commit) for one managed directory root. The root is the
  session workspace directory (project directory, isolated session worktree, or
  scratch directory for a temporary session) identified by `root_key`; one
  session state references one directory snapshot in this cycle. The SQLite row
  stores only hashes and metadata; file bytes live in git objects.
- Snapshot writes use temp file + fsync + atomic rename for context manifests;
  git object writes and commit/tree publication happen before the SQLite state
  row/head update. Startup cleans orphan temp files/objects and snapshot
  repositories and runs retention/GC: `list` returns at most the newest 1000
  states (`truncated` beyond that); startup GC removes context manifests and
  objects unreferenced by any state, resource rows unreferenced by any state or
  `session_state_provider_resources` link, snapshot repositories no longer
  needed by a live session or by a reachable resource row with a `commit_hash`,
  and snapshot refs/commits no longer referenced by a reachable state. Objects
  reachable from any state or the live head are never deleted.
  A forked session shares its source's context manifest and resource row and
  links the owner's snapshot repository through a relative git alternate, so
  deleting the source session removes only its own transcript and unreferenced
  data; shared manifests, resource rows, and repositories stay until the last
  referencing state is gone. Session deletion removes that session's own
  snapshot tree/repository once nothing references it.
- **Schema v27 provider rows**: `session_state_resources.snapshot_ref`,
  `status`, and `summary_json` hold plugin provider results on the same table
  (directory rows keep `provider = directory-git` with empty `snapshot_ref`,
  `status = complete`, and `{}` summary). `session_state_provider_resources`
  links each state to one provider resource row per `provider`; fork roots copy
  those links so shared provider rows survive source deletion and GC until the
  last state is gone. Directory repository retention only considers non-empty
  `commit_hash` rows referenced by `session_states.resource_snapshot_id`.
- **Schema v28 environment overlays**: `session_state_env_overlays` stores a
  provider's session environment overlay keyed by
  `(session_id, provider_key, name)`; `value = NULL` means explicitly remove
  that variable from Bash children. Writes validate at most 128 entries per
  `(session_id, provider_key)`, names matching `^[A-Za-z_][A-Za-z0-9_]*$`,
  values at most 8192 bytes, and reject forbidden keys with an error rather
  than dropping them: `PATH`, `PATHEXT`, `COMSPEC`, `SYSTEMROOT`, `WINDIR`,
  `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `TMPDIR`,
  `SHELL`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`,
  `DYLD_LIBRARY_PATH`, `NODE_OPTIONS`, `BASH_ENV`, `ENV`, `PS4`,
  `PROMPT_COMMAND`, `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`,
  `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_COUNT`, plus any
  `PI_` prefix (case-insensitive). Whole-provider replacement deletes old rows
  and inserts the new set in one SQLite transaction. Forked sessions copy the
  source session's overlay rows inside the fork creation transaction.
- **Plugin snapshot storage ownership**: host-core passes each provider callback
  a `storageDir` at
  `data_dir/state-snapshots/providers/<sanitizedPluginId>/<sanitizedProviderId>/`
  and creates the directory before invocation. The plugin owns snapshot files,
  validation, retention, and cleanup inside that directory; host-core owns only
  the opaque `snapshotRef`, bounded summary, SQLite rows, and links. Host GC
  never deletes plugin-owned files inside `storageDir`, so a plugin that
  unregisters or is uninstalled is responsible for reclaiming its own snapshot
  files.
- `directory-git` hardening: one state captures at most 10,000 managed files
  (crossing the cap marks the state `incomplete` and stops scanning without
  blocking the session); nested `.gitignore`, `.git/info/exclude`, and
  `core.excludesFile` are applied through git consistently (ignored files
  neither enter the snapshot nor are deleted by restore); symlinks are stored
  and restored as links without following directory links; submodule gitlinks
  and LFS pointers stay in `unmanaged` and restore never changes a submodule
  HEAD or its contents; Windows long paths are handled with git
  `core.longpaths` plus `\\?\`/UNC root-key normalization; missing, unavailable,
  or too-old git degrades to observable codes (`GIT_UNAVAILABLE`, `GIT_TIMEOUT`,
  `GIT_VERSION_UNSUPPORTED`) without panicking or corrupting the session.
- Sessions created before the state recorder are imported lazily on the first
  `session.states.list` or `session.states.switch`: a root state comes from the
  current transcript and managed directory, archived regenerate variants map
  to context-edge children when their prefix resolves, repeat calls are
  idempotent, and import failure leaves an incomplete root while the legacy
  session stays readable.

### 2.3 Directory snapshot and git restore

- **What is captured**: the managed directory's working-tree state as a git
  tree — tracked files, modified files, deleted files, and untracked
  non-ignored files. Uncommitted changes are included as-is; no commit is made
  to the user's branch, and the user's `HEAD`, branch, index, reflog, hooks, and
  remotes are not changed. Ignored files (for example build output or
  `node_modules`) and `.git` internals are outside the snapshot and are listed
  as `unmanaged` in the manifest/summary.
- **How to snapshot**: host-core uses the existing host-owned git runner
  conventions (hooks and fsmonitor disabled, bounded timeout) against a
  host-owned snapshot repository under `data_dir/state-snapshots/git/<sessionId>.git`.
  A temporary index scans the managed directory (`GIT_DIR` = snapshot repo,
  `GIT_WORK_TREE` = managed directory), honors the workspace ignore rules,
  writes a tree with `git write-tree`, and anchors it with a host snapshot
  commit (`git commit-tree`) stored in that host repo. The resulting
  `commit_hash` and `tree_hash` are recorded in `session_state_resources` /
  `session_states`. Shared unchanged blobs are deduplicated by git automatically.
  Symlinks are stored as git symlinks; submodule gitlinks/LFS pointers are
  recorded as unmanaged unless explicitly supported later.
- **What restore does**: host-core computes the difference between the current
  state's tree and the target state's tree inside the host snapshot repo, then
  applies only those path operations to the managed directory: write/replace
  files from target git blobs through temp file + rename, and remove paths that
  exist in the current state tree but not in the target tree. It never touches
  `.git`, ignored files, or paths outside the managed directory. A before-image
  journal and final tree-hash verification make the restore recoverable after
  a crash; target git objects are never mutated.
- **Uncommitted changes on switch**: uncommitted/untracked non-ignored changes
  that were captured as part of a state are restored exactly like committed
  content. Before switching, host-core captures the current directory's tree
  hash and compares it with the **current head state's** `resource_tree_hash`.
  If they differ (the user edited files, another session/process wrote them, or
  an ignored/out-of-scope change is relevant), this is workspace drift:
  return `STATE_CONFLICT` with changed paths and do not overwrite anything. An
  explicit user-confirmed overwrite must first preserve the drifted directory
  as a new backup state/snapshot, so no uncommitted work is silently lost.
- **How git metadata is treated**: the snapshot restores the managed directory
  files, not the user's git branch/HEAD/history. The source branch/HEAD/commit
  observed at capture may be recorded as informational summary metadata for
  display/debugging, but switching does not move branches or rewrite history.
  Directory states created inside an isolated session's own worktree work the
  same way; cross-worktree restore is out of scope for the initial provider.

### 2.4 Capture boundaries and classification

- Capture at durable agent boundaries, never during streaming tokens: root
  before the first prompt; after a committed user message; after an assistant
  message finalizes; after a compaction; after a tool result commits. Read-only
  steps may reuse the parent directory snapshot after a verified no-change
  check; any tool that can mutate the managed directory (`Write`, `Edit`,
  `Bash`, unknown or external tools) runs a directory snapshot/diff before the
  next step proceeds.
- Capture is performed by host-core after transcript persistence and tool
  completion, under a session transition lock. If capture fails, the state is
  recorded as incomplete with a reason; switching across an incomplete state is
  refused instead of silently losing state.
- `resourcesEqual(parent, child)` compares the git tree hashes (and verifies the
  snapshot commit/tree) of the managed directory and each managed complete
  plugin resource provider's `changed` result. Equal (directory tree equal and
  every managed provider unchanged) → `context` edge; otherwise → `resources`
  edge. A state with neither context nor any resource changes is not created.
- Expanded scope (Phase 6): one managed directory snapshot via `directory-git`
  plus declared plugin non-directory resource providers (§2.5). Resources
  without a declared provider (databases, APIs, MCP/browser servers, processes,
  network services, secrets) remain `unmanaged` in summaries and are not
  captured or restored.

### 2.5 Plugin extension point for non-directory resources (Phase 6, implemented)

- **Manifest declaration**: `contributes.stateResourceProviders` is an array of
  at most 8 entries per plugin, each `{ id, title, capabilities }`: `id` matches
  `[a-zA-Z][a-zA-Z0-9_-]{0,63}` and is unique within the plugin, `title` is a
  non-empty display string, and `capabilities` is a non-empty unique subset of
  `capture | diff | restore | classify`. Any non-empty declaration requires the
  high-risk `state.resourceProvider` permission, validated by both the SDK and
  host-core with existing `PLUGIN_INVALID` error style. Only enabled plugins'
  manifests are considered; the provider key is
  `plugin:<pluginId>:<providerId>`. Doc mirrors, devkit checks, and the plugin
  permissions matrix list the permission as high risk. Resource-provider
  plugins declare `requiresExtensions: ["sekaiju.stateResources/1"]`; a host
  that does not implement that extension refuses them with
  `EXTENSION_UNSUPPORTED` instead of loading them without the API
  ([17-sekaiju-plugin-extensions.md](../07-plugins/17-sekaiju-plugin-extensions.md)).
- **Runtime registration**: plugin main registers callbacks with
  `pi.stateResources.registerProvider({ id, capture?, diff?, restore?, classify? })`
  and can call `unregisterProvider(id)`. Callback keys registered must be a
  subset of the manifest's declared capabilities, and every declared
  `capture`/`diff`/`restore` capability requires its matching callback (a
  declared `classify` callback is accepted; `classify` itself is also a
  capability declaration because capture/diff results report classification via
  `changed` and bounded `delta`). Unload, disable, crash, and uninstall clear
  registered providers; Electron main pushes the live declaration/registration
  intersection to host-core over RPC (`stateResources.configure`), and
  host-core intersects it with currently enabled manifests.
- **Callback input** passed by host-core includes `operation`, `sessionId`,
  `pluginId`, `providerId`, `rootKey`, `workspacePath`, `storageDir`,
  `targetStateId` (for capture), `parentSnapshotRef` (nearest ancestor complete
  snapshot), `targetSnapshotRef` (diff/restore target),
  `currentSnapshotRef` when available, and `environment`: this provider's current
  session overlay entries as `Array<{ name, value: string | null }>` sorted by
  name (an empty array when none; `value: null` is an explicit removal entry).
  `capture` and `diff` always receive `environment`; `restore` receives the
  current overlay as well. The callback runs in the plugin host
  process and returns
  `{ managed, changed, snapshotRef?, delta?, unmanaged?, environment? }`:
  `managed` and `changed` are required booleans; `managed: true` requires a
  non-empty opaque `snapshotRef` (≤2048 characters, no NUL/CR/LF); `delta` has
  bounded `added`/`modified`/`deleted` path lists (64 entries per list, 512
  chars each, `truncated`); `unmanaged` has bounded `entries` (64, 512 chars
  each), `truncated`, and optional `note`. Serialized results are limited to
  1 MB. `environment` is optional; on `restore`, when present it replaces that
  provider's session overlay wholesale (delete old rows then insert the new
  entries in the same transaction; `[]` clears it, `value: null` removes the
  variable) and when omitted the overlay is unchanged. Returned environment
  entries pass the same name/value/forbidden-key validation; invalid entries
  fail the provider result instead of being written.
- **Capture**: after each durable context capture boundary, host-core calls
  `capture` on every declared provider using that provider's active runtime.
  Each result becomes a `StateResourceProviderSummary` under
  `summary.resource.providers` (omitted entirely when no providers are
  declared) and a `session_state_resources` row linked through
  `session_state_provider_resources`. A managed result with `changed: true`
  classifies the transition as a `resources` edge and increases
  `resourceDepth` even if the directory was unchanged; the root state forces
  `changed: false`. `managed: false` records an `unmanaged` summary. A provider
  that is missing, disabled, or has no active runtime (including a headless
  host-core with no desktop/plugin runtime) is recorded as `unmanaged` with a
  note and does not make the state incomplete; existing directory state-machine
  behavior is preserved. An active provider failure, timeout (10 s default bound
  per invocation), invalid result, or invalid shape marks that provider
  `incomplete` with `error`, appends `summary.captureError`, and marks the state
  `captureStatus: "incomplete"` without losing the state row or aborting the
  session. Snapshot files are owned by the plugin under `storageDir`; host-core
  owns rows, links, summaries, and GC reachability.
- **Session environment overlay and Bash injection**: a provider can manage its
  session environment overlay through `pi.stateResources.setEnvironment(providerId,
  entries)` (`entries: Array<{ name, value: string | null }>`; `[]` clears;
  only manifest-declared and currently registered providers, otherwise
  `PLUGIN_INVALID`; requires the active session context and the existing
  `state.resourceProvider` permission). Host-core exposes
  `stateResources.setEnvironment({ sessionId, pluginId, providerId, entries })`
  and read-only `stateResources.getEnvironment({ sessionId })`; stored entries
  are grouped by `providerKey` with `pluginId`, `providerId`, and sorted
  entries. Bash child environments are the inherited host env plus host
  injections (`PI_SCRATCH_DIR`, login PATH, worktree/delegation `extra_env`)
  plus every session provider's overlay applied last, in lexicographic
  `provider_key` order then variable-name order: a string value sets the
  variable, `null` removes it (including a host-injected `extra_env` variable);
  forbidden keys can never enter the overlay. With no overlay rows, Bash
  behavior is unchanged. The environment holds overlay values only, never a copy
  of the host process environment credentials.
- **Drift and conflict**: switch and fork call `diff` for each managed complete
  provider snapshot in the target state, passing the live workspace and
  `targetSnapshotRef`. A result reporting `changed: true` — or `managed: false`
  — counts as provider drift and returns the same `STATE_CONFLICT` shape as
  directory drift (`kind: "resource_drift"`, `paths`, `changedPaths`,
  `treeHash`, `expectedTreeHash`), with the provider key included in `paths`
  and its delta merged into `changedPaths`; directory and provider drift merge
  into one conflict. A provider whose declaration/runtime/diff capability is
  unavailable while its snapshot is required makes the switch/fork fail as
  incomplete rather than skipping it.
- **Confirmed restore**: `confirmResourceRestore: true` first captures a backup
  child state of the current head including current provider states (a backup
  capture failure aborts before any restore), then restores the directory first
  and calls `restore` with the target snapshot for each changed provider after
  it; a returned `environment` replaces that provider's session overlay in the
  same SQLite transaction. `restore` must report `managed: true`; an unmanaged result, callback
  error, timeout, invalid result, missing provider, missing restore capability,
  or unavailability fails the switch/fork with an incomplete error, never a
  silent success. The restore journal records `providerRestores`; startup
  recovery refuses to publish the target head when provider restoration was
  required but the `providers-restored` phase was never reached, retaining the
  journal for observable recovery instead of pretending success.
- **Fork and GC**: a fork root copies the target state's provider summaries
  (with `changed: false` and empty delta) and copies
  `session_state_provider_resources` links to the same shared resource rows,
  so immutable provider snapshot references and rows survive source deletion
  and startup GC until the last referencing state is gone. Plugin-owned files
  under `storageDir` are not deleted by host GC.
- A forked session also copies the source session's environment overlay rows in
  the same fork-creation transaction, so the new branch keeps the environment
  active after any confirmed provider restore.
- Three built-in resource plugins ship under
  `apps/desktop/resources/plugins` and declare
  `requiresExtensions: ["sekaiju.stateResources/1"]` (spec 17), passing the
  plugin devkit `check` command: `sekaiju.env-resource` snapshots the session
  environment overlay (capture/diff/restore, variable-name-only deltas,
  canonical `storageDir/<sha256>.json` snapshots, no `.env` file access) and
  also exposes the `session_env` agent tool (list/set/unset in the active
  session), clear/show commands, and a masked `env-panel` work-panel view
  backed by `stateResources.getEnvironment` / `setEnvironment`;
  `sekaiju.state-resource` is the notes-file provider; and
  `sekaiju.sqlite-resource` is a workspace-relative SQLite database resource
  provider using `VACUUM INTO` with a `file-copy` fallback. See each
  plugin's README.

### 2.6 Read model, RPC, and separate window

Keep existing `session.tree` unchanged for compatibility. Add a new additive
surface (names are provisional) implemented in host-core and exposed through
the existing IPC/preload allowlist:

- `session.states.list({sessionId})` →
  `{sessionId, currentStateId, states: [{id, parentId, edgeKind,
  resourceDepth, captureStatus, createdAt, summary}], truncated}`. Returns
  compact node/edge metadata for the window without file payloads.
- `session.states.preview({sessionId, stateId})` → bounded state summary:
  context delta (message count, last user/assistant text preview, model/mode),
  directory delta (`added/modified/deleted` paths with counts and bounded diff
  stats), any declared plugin provider summaries under `resource.providers`
  (`provider`, `pluginId`, `providerId`, `title`, `capabilities`, `status`,
  `managed`, `changed`, `snapshotRef?`, `delta`, `unmanaged`, `error?`), parent/
  edge/depth, and any `unmanaged`/unsupported-resource warnings. Hover preview
  calls this lazily and caches per state id.
- `session.states.switch({sessionId, stateId, expectedCurrentStateId, confirmResourceRestore?})` → validated switch/restore result; emits a host state-changed event so the main window and tree window refresh.
- `session.states.fork({sessionId, stateId, confirmResourceRestore?})` → `{sessionId, stateId, backupStateId?}`: create an independent new session rooted at the selected state without moving the source session's transcript or current head. The source must be local/idle and the target state complete; under the source migration lock the managed directory's current tree hash is compared with the **target state's** `resource_tree_hash` (unlike switch, which compares against the current head). Drift returns the same `STATE_CONFLICT` shape; with `confirmResourceRestore: true` the drift is first saved as a child backup state of the source's current head (`backupStateId`, without moving the source head), then the directory is restored to the target tree with the switch restore primitives. The new session copies the source project binding/workspace (`project_id`/cwd) and current `permission_mode`; its title rule is source title + `" (branch)"`; transcript and index are rewritten from the target context snapshot preserving immutable message ids (schema v26 scopes `messages.id` uniqueness per session); provider/model/thinking/mode come from the target state's captured context config. The root state is `edge_kind='root'`, `resource_depth=0`, `capture_status='complete'`, directly reusing the target state's `context_snapshot_id` / `resource_snapshot_id` / `resource_tree_hash` (no copied snapshot or commit), `transition_kind='fork'`, with `origin: { kind: "fork", sessionId, stateId }` (source session + source state) in its summary, and `session_state_heads` points to it. The source transcript and head never change; after a confirmed directory restore the source directory can differ from its head, which intentionally surfaces as drift on the source's next switch. Shared source context/resource data survives deletion of the source session until no remaining state references it; the fork repository links source snapshot objects through a relative git alternate. The new session row, index, root state, and head commit in one SQLite transaction, the transcript lands first and is cleaned up on failure, and a `kind: "fork"` journal under `state-snapshots/restore/` rolls an interrupted fork forward at startup. On success a `session.statesForked` host event is emitted; Electron main maps it to `sessionsChanged` (`reason: "session.states.fork"`, `selectSessionId` = new session), so the main window refreshes and selects the new session while the state-tree window stays on the source session.

The separate state-tree window is an Electron `BrowserWindow` created by the
thin main process (window URL/route `state-tree?sessionId=...`, isolated
preload; no SQLite/filesystem access in the renderer). It opens from the
topbar/menu as a dedicated window, keeps its own selected node, listens to
state events, and closes cleanly on session deletion or project switch. The
main renderer's composer remains the place where the user continues after a
switch.

### 2.7 Tree layout, hover, and double-click

- **Layout**: root at top. `y = resourceDepth` (directory-changing transitions
  move down one layer); nodes reached by `context` edges stay in the parent's
  layer and are arranged as parallel siblings/columns with parallel-edge
  styling. Multiple children of the same node cannot overlap; edges are drawn
  from parent to child with a distinct style for `context` (parallel) and
  `resources` (downward layer change).
- **Hover preview**: hovering or keyboard-focusing a node opens an anchored
  popover with the bounded state summary (lazy `preview` fetch, loading/error
  states) including a plugin resources section listing each provider's title,
  managed/unmanaged/incomplete badge, changed/unchanged state, bounded delta
  paths, unmanaged entries/note, and error when present; all labels are localized
  in the nine shipped locales. Clicking selects, and the popover is accessible
  (`aria-describedby` or an equivalent labeled region).
- **Double-click switch**: double-clicking a node invokes the guarded switch
  action; a keyboard equivalent (Enter / explicit Switch button) is required for
  accessibility. While a turn is running, or for remote/read-only sessions,
  switching is disabled with the existing warning/guard vocabulary. A switch
  that would overwrite drifted directory files returns a conflict summary and
  requires explicit confirmation; it never silently overwrites user work.
- After switching, the tree keeps the selected state as the live cursor, the
  main window transcript reflects the restored context, and normal prompting
  creates a new child state so the user can try another continuation.

### 2.8 Transactional switch and directory restore

1. Host validates idle session, local permission/capability, target state
   completeness, and `expectedCurrentStateId` (optimistic concurrency).
2. Host acquires the session transition/tool write lock, invalidates hashline
   caches, and verifies the current managed directory equals the current
   state's `resource_tree_hash`. Drift from the user/another process yields
   `STATE_CONFLICT` with paths; no partial write occurs.
3. Host restores the managed directory provider-by-provider: first the built-in
   `directory-git` provider (diff the current and target git trees,
   write/replace/delete only the changed paths through temp file + rename from
   git blobs, and keep a before-image restore journal for crash recovery), then
   each drifted plugin resource provider through its `restore` callback after
   directory restoration. Provider conflicts are included in `STATE_CONFLICT`
   and provider restore failures are reported as incomplete rather than success.
4. Host rewrites the live transcript/index to the target context snapshot
   using the same host-owned rewrite primitives, then updates
   `session_state_heads.current_state_id` in the same publication step.
   Provider restore results carrying `environment` replace the provider's
   session overlay atomically before the head publication; a failed replacement
   fails the switch/fork as incomplete.
5. Target state snapshots remain untouched; the previous state remains in the
   tree. A subsequent durable agent step creates a new child of the target
   state and classifies its edge again. Any failure reports the stage and
   leaves a recoverable, observable journal state.

### 2.9 Web access to the state tree (Stages 8a–8c)

- **Opt-in and binding**: settings `webAccess.enabled` defaults to `false`, so
  no listener or token is created until the user enables it. `webAccess.port`
  defaults to `8378`. `webAccess.lan` defaults to `false`; the server binds
  `127.0.0.1` only. Enabling `lan` binds `0.0.0.0` so devices on the same
  network can reach the page. If the port is occupied, Settings shows a
  readable startup error while the persisted `enabled` value remains intact.
  Disabling stops the listener immediately.
- **Token authentication**: on first start the server generates a random token
  of at least 32 bytes (base64url) and stores it in
  `<data_dir>/web-access.json` with owner-only permissions (`0600` where POSIX
  bits apply). The token is never written to logs. Rotating the token
  (Settings button) replaces the file and invalidates every old link, cookie,
  and bearer header. The tree page and every `/api/*` endpoint require the
  token: the page accepts `?t=` or the session cookie set after a valid `?t=`,
  while API requests accept `Authorization: Bearer` or `?t=` (the same-origin
  cookie is also honored). Invalid or missing credentials always produce a
  generic `401` with no detail, compared in constant time.
- **HTTP surface**: `GET /` serves the static state-tree client;
  `GET /api/sessions` lists `{id, title, projectPath}` from `session.list`;
  `GET /api/states?sessionId=` proxies `session.states.list`;
  `GET /api/states/preview?sessionId=&stateId=` proxies
  `session.states.preview`; `POST /api/states/switch {sessionId, stateId,
  confirm?}` fills `expectedCurrentStateId` from the current list (or accepts
  it explicitly) and calls `session.states.switch`; `POST /api/states/fork
  {sessionId, stateId, title?, confirm?}` calls `session.states.fork` and
  applies an optional `title` through `session.rename`. Existing host-core RPC
  contracts are unchanged. Error bodies are `{error, code}` and preserve host
  codes (`STATE_CONFLICT` returns the conflict object unchanged so the client
  can confirm a retry, `AGENT_BUSY`, `STATE_INCOMPLETE`, `PERMISSION_DENIED`,
  `NOT_FOUND`, and so on). JSON bodies must use `Content-Type:
  application/json` and are limited to 64 KiB; every response carries
  `Cache-Control: no-store`.
- **Browser client**: static vanilla JS/CSS assets ship in
  `resources/web-access/` with no build step or external dependencies. A top
  session selector supports `?session=` direct links; the tree reproduces the
  state-tree layout rules (`y = resourceDepth`, root at the top, layer
  columns); hover/focus previews show the bounded summary, changed paths, and
  plugin provider summaries; double-click or Enter switches with the same
  guard and conflict-confirm-then-retry flow; a Fork button creates an
  independent session from the selected state. The page uses Chinese when the
  browser language starts with `zh` and English otherwise, and adapts to narrow
  screens. Styling follows the dark rounded cards and `prefers-color-scheme`
  of the desktop state tree.
- **Security boundary**: loopback-only is the default because the endpoint can
  switch states and fork sessions with the local user's authority. LAN mode
  serves plain HTTP with no TLS, so enable it only on a trusted LAN or behind a
  tunnel, keep the token secret, and protect the data directory. The settings
  UI exposes enable, port, and LAN controls, live status and errors, copy-link,
  and regenerate-token actions.
- **Transport fallback (Stages 8b–8c)**: the web client uses one transport
  interface, `request(method, path, body)` plus `subscribe(status)`, and falls
  back in the order LAN direct → P2P WebRTC → Cloudflare Worker relay. The top
  connection badge shows the current kind: `direct` (直连), `p2p` (P2P), or
  `relay` (中继). Direct mode keeps same-origin fetch and is selected when the
  page is served by the desktop listener rather than the relay Worker. When a
  paired browser has saved relay credentials, relay mode first attempts a
  direct WebRTC DataChannel for up to 6 seconds, then automatically uses relay
  data frames if P2P times out, is rejected, or has no WebRTC support. A P2P
  channel that drops after opening also falls back to relay; requests already
  in flight over the closed channel fail with `P2P_DISCONNECTED` rather than
  being replayed. The page never uses `sessionStorage`.
- **Signaling through the relay**: WebRTC SDP offers/answers and ICE
  candidates travel as `{v: 1, id, type: "signal", signal, clientId?}` frames
  over the existing relay WebSocket. The room core only forwards a signal
  between the host and an actively paired client: client→host frames receive
  the authenticated `clientId`, host→client frames must name an active
  `clientId`, and frames from or to a revoked/unknown client are dropped.
  Signals are capped at 16 KiB per frame (a client over the limit is
  disconnected with 1009), count toward the existing per-client frame rate
  limit, and are never logged. Pairing codes, TTL, revocation, and the normal
  request/response frame behavior are unchanged.
- **P2P transport and ICE policy**: Electron main owns one `werift`
  `RTCPeerConnection` per paired client (at most 8 concurrent connections,
  replaced on a new offer from the same client and closed on client
  revocation or relay-tunnel disconnect). The browser uses native
  `RTCPeerConnection` and creates the `pi-web-access-p2p` DataChannel; the host
  answers and both sides trickle local candidates. The host reports
  `relay.p2p = { connecting, connected }` in the existing web-access status
  for the Settings status row. `webAccess.stunUrls` configures STUN servers,
  defaulting to `stun:stun.cloudflare.com:3478` and
  `stun:stun.l.google.com:19302`; an empty array uses host candidates only.
  TURN is not supported, so symmetric NAT or restrictive firewall paths fall
  back to relay. WebRTC data channels are DTLS-encrypted end to end; the
  Worker sees only signaling metadata, never page data.
- **P2P execution stays on the host**: request/response frames received on the
  DataChannel are handled by the same `WebAccessRequestHandler` as LAN and
  relay traffic (same bearer token from the post-pair grant, 64 KiB JSON body
  limit, content-type checks, RPC mapping, and conflict payloads). The relay
  tunnel remains open for signaling and fallback while P2P is connected. P2P
  is unavailable on non-Windows hosts.
- **Cross-network relay (Stage 8b)**: direct mode keeps same-origin fetch;
  relay mode uses versioned WSS frames
  `{v: 1, id, type: "req" | "res" | "err" | "event" | "signal", ...}` with
  auto-increment request ids and the same `{error, code}` errors (including
  `STATE_CONFLICT`). The new setting `webAccess.relayUrl` is optional and
  defaults to empty (off); remote relays require `https://` or `wss://`, with
  plain `http://`/`ws://` allowed only for loopback development. When enabled
  with a relay URL, Electron main opens an outbound
  `wss://<relay>/ws?role=host&room=<roomId>&token=<deviceToken>` connection.
  `roomId` and `deviceToken` are generated persistently in
  `<data_dir>/web-access-relay.json` with owner-only permissions, separate from
  the LAN access token, and neither is ever logged.
- **Pairing and relay rooms**: the host generates an 8-character Crockford
  Base32 pairing code (40 random bits, excluding I/L/O/U) with a 10-minute TTL.
  Settings displays the relay address and code; `POST /pair {code}` on the
  Worker exchanges it once for a `clientToken` (stored in browser
  `localStorage`), which the browser uses on `/ws?role=client&room=…`. The
  Worker keeps one host and at most 8 clients per room, enforces a 256 KiB
  frame limit and 50 frames/second per client, rate-limits failed pairing
  attempts, and disconnects clients with a `host_disconnected` event when the
  host drops. The host can regenerate the pairing code without disturbing
  clients, kick one client, or revoke all clients (a fresh code is issued and
  existing client sockets are closed and tokens rejected). The Worker does not
  log frame contents, URLs, pairing codes, or tokens; Durable Object storage
  holds only the room binding and token state needed for relay routing.
- **Relay execution stays on the host**: relayed `req` frames carry the
  request headers, including the host bearer token granted to a paired client
  after it joins, and are passed to the exact same
  `WebAccessRequestHandler` as LAN HTTP. Token authentication, the 64 KiB JSON
  body limit, content-type checks, RPC mapping, and conflict payloads therefore
  cannot diverge between LAN and relay paths. The LAN listener remains
  available while the relay tunnel is connected, reconnects with exponential
  backoff capped at 30 seconds, and stops when disabled or when the app exits.
  The Worker deployment, static-asset sync, and tests live in
  `workers/web-access-relay/`.

## 3. Phased implementation plan

### Phase 0 — Design capture (this round)

- Add this spec and the Chinese mirror; sync navigation/spec cross-references.
- No implementation code, no runtime/RPC changes, no Electron tests, no E2E.
- Exit criterion: the original requirement, gap analysis, and narrowed
  directory+git scope are reviewable in the repository.

### Phase 1 — State recorder, immutable store, and read RPC

- Add the `directory-git` snapshot repo under `data_dir/state-snapshots/git/`,
  context snapshot store, schema migration, state capture at durable
  boundaries, directory tree comparison/classification, current-state head,
  retention/orphan cleanup, and `session.states.list` / `preview`.
- Keep all existing session, regenerate, review, and worktree behavior
  unchanged; state capture is additive. Other resource providers are not
  implemented; their absence is reported as `unmanaged`.
- Tests: host-core unit/integration tests for deterministic hashing, context
  manifest sharing, dirty/untracked/ignored/deleted/binary/symlink directory
  capture, no mutation of user branch/HEAD/index/refs, `Bash`/Write/Edit/unknown
  tool change detection, equal-tree classification, incomplete capture failure,
  snapshot repo cleanup/orphan recovery, and RPC contract tests. This phase
  needs no E2E.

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

### Phase 3 — Double-click switch, directory restore, and branching

- Add `session.states.switch` with validation, optimistic concurrency,
  transactional context/index restore, `directory-git` restore, conflict
  reporting, recovery journal, and host event refresh.
- Wire double-click + keyboard equivalent, guards for running/remote/read-only
  sessions, confirmation for drifted resources, and branch creation from the
  restored node. Verify target state immutability after switching.
- Tests: host-core integration against temporary directories and real git
  repositories (restore exact files/renames/deletions, uncommitted captured
  states, drift conflict, ignored/out-of-scope paths untouched, crash recovery,
  switch then continue produces a child with correct edge/depth); renderer
  interaction tests for double-click, focus, guards, and state refresh.
- E2E/UI walkthrough is deferred; run only when the user confirms at least 10
  minutes with no desktop operations, per the current environment constraint.

### Phase 4 — Directory/git provider hardening, legacy import, and performance

- Harden `directory-git` edge cases (large repositories, symlinks, submodules
  as unmanaged, missing/unavailable git, path length/Windows behavior, nested
  ignore rules) while keeping non-directory resources out of scope.
- Import existing sessions lazily (current transcript + current directory as
  root state; optionally map legacy regenerate variants into context-edge
  branches) without rewriting old data destructively.
- Add retention caps/GC verification, large-session performance benchmarks,
  migration/upgrade tests, and full regression coverage. The plugin provider
  interface stays a documented extension point, not an implementation in this
  cycle. E2E only under the same 10-minute idle constraint.

### Phase 5 — Derive a forked session from a state

- Add `session.states.fork`: validate the local/idle source and complete target, detect drift against the target tree with explicit backup/restore confirmation, and create a new session with the same project binding, target context config, and current permission policy; the root state directly references the target context/resource snapshots and records `origin`, while the source transcript and head stay unchanged.
- Wire the state-tree window's "fork to new session" action and shared conflict confirmation with the running/remote/read-only guards; on success a host event makes the main window refresh and select the new session while the state-tree window stays on the source. Schema v26 scopes message-id uniqueness per session to support shared immutable snapshots.
- Verify: host-core covers fork normal path, incomplete/running/remote rejection, drift confirmation backup/restore, failure atomicity, crash-recovery journal, edge/depth of child states captured after fork, and shared snapshot retention across source deletion and startup GC; desktop JS covers action visibility/guards, conflict confirmation, fork payload, and main-window notification; migration and full regression remain green.

### Phase 6 — Plugin non-directory resource providers

- Manifest/SDK: add `contributes.stateResourceProviders` (`id`, `title`,
  capability subset `capture/diff/restore/classify`, at most 8 per plugin) and
  the high-risk `state.resourceProvider` permission; validate in SDK and
  host-core; expose `pi.stateResources.registerProvider` / `unregisterProvider`
  in the plugin host process with callbacks bounded to declared capabilities.
- Host-core/runtime bridge: schema v27 adds provider columns and
  `session_state_provider_resources`; host-core pushes live providers through
  `stateResources.configure`, invokes callbacks via `stateResources.invoke`
  with `stateResources.resolve` answers, and treats a headless host without the
  plugin runtime as unavailable/unmanaged without changing existing state
  behavior.
- State machine: capture provider summaries into `summary.resource.providers`
  and linked rows; provider changes create `resources` edges/depth; active
  callback failure, timeout, or invalid result marks the provider and state
  incomplete while still persisting the state; diff drift merges into
  `STATE_CONFLICT` with provider keys in `paths`; confirmed restore saves a
  provider-aware backup, restores directory first then providers, and fails
  incomplete on any restore error; fork roots share provider rows/links and GC
  preserves reachable shared rows.
- UI/docs/example: preview popover renders provider summaries in all nine
  locales; synchronized spec 23, RPC protocol, manifest/API/IPC/permission docs
  and component spec in English and Chinese; add
  the built-in `apps/desktop/resources/plugins/sekaiju.state-resource` passing
  `pi-plugin check`.
- Verify: host-core provider capture/unmanaged/failure/timeout/limit, switch
  and fork drift/backup/restore/failure/unavailability, shared row GC, schema
  v26→v27 migration and RPC dispatch; desktop bridge registration/invoke/unload
  and host notification resolution; state-tree preview fixture; i18n catalog and
  docs checks. Electron/E2E walkthrough remains manual per environment rules.

### Phase 7 — Session environment overlay resource provider

- Storage: schema v27→v28 adds `session_state_env_overlays` with per-provider
  entry bounds, name/value/forbidden-key validation, whole-replacement
  transaction semantics, and fork copying.
- Provider contract: `PluginStateResourceInput.environment` carries the current
  provider overlay to capture/diff (empty array when none); optional
  `PluginStateResourceResult.environment` makes restore replace the provider's
  overlay atomically. Host-core applies all provider overlays last when
  spawning Bash children in provider-key order, supports `null` removal, and
  preserves existing behavior without overlays.
- Plugin API: `pi.stateResources.setEnvironment(providerId, entries)` with
  `PLUGIN_INVALID` errors for undeclared/unregistered providers, plus host-core
  RPC `stateResources.setEnvironment` / `stateResources.getEnvironment`.
  The built-in `apps/desktop/resources/plugins/sekaiju.env-resource` snapshots
  the overlay instead of reading a workspace `.env` file; the temporary
  dotenv loader is removed.
- Verify: v27→v28 migration idempotence; overlay write/replace/bounds/name/
  forbidden-key tests; provider capture/diff environment input and restore
  overlay replacement; Bash set/remove/order tests across shell dialects;
  plugin JS `setEnvironment` forwarding; existing state-tree and plugin tests
  remain green.

## 4. Open decisions for review

1. Directory snapshot scope details: exact workspace-ignore semantics, whether
   `.gitignore`-ignored files must ever be included explicitly, and how
   submodules/LFS are reported as unmanaged.
2. Capture granularity budget: every committed message/tool step is the
   faithful model; decide the latency/size budget and whether huge directories
   need incremental capture or a turn-level fallback marked as such.
3. Retention policy for old immutable states and snapshot repo GC, including
   whether switching across an incomplete capture is always blocked or can be
   explicitly confirmed.
4. Whether switching a remote session is ever supported (current remote safety
   requires local-only mutation) or remains read-only.
5. Whether the product name 归元千树 also becomes the visible UI label in the
   initial implementation or stays an internal design name at first.
