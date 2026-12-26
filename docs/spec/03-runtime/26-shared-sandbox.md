# 26. Shared sandbox workspace and shared browser

- Status: implemented (schema v32)
- Scope: host-owned shared sandbox workspaces, session workspace binding,
  directory-snapshot reset, the shared sandbox browser window, the `Browser`
  tool, Electron IPC, and the sandbox destination page.
- Related: [03-tools-and-permissions.md](03-tools-and-permissions.md),
  [04-data-storage.md](04-data-storage.md),
  [06-host-rpc-protocol.md](06-host-rpc-protocol.md),
  [16-tool-result-limits.md](16-tool-result-limits.md).

## 1. Semantics and isolation boundary

A sandbox is a shared workspace the user and the agent both use. Its isolation
scope is two surfaces only: a host-owned filesystem root and a dedicated
persistent browser profile. It is **not** a virtual machine, not a container,
and not an operating-system process jail. Bash and other tools still run as the
user's process; external paths keep the existing permission flow; the sandbox
does not stop network requests, subprocesses, or access explicitly approved
outside its root.

Each sandbox owns the fixed root `<data_dir>/sandboxes/<id>/`. A session bound
to the sandbox uses that root as its workspace root for Read, Glob, Grep,
Write, Edit, and Bash. Relative paths therefore resolve inside the sandbox;
paths outside the sandbox and session scratch follow the existing external-path
permission rules. Ordinary project sessions and temporary sessions are
unchanged.

Reset returns the sandbox root to its initial empty snapshot. It discards every
file, directory, and ignored/untracked artifact created in the root since
creation and removes `.git` metadata created inside the root. It does not
delete sessions pointing at the sandbox, does not sign out the shared browser
or clear its cookies in `persist:sandbox-browser`, and cannot undo external
network effects or files created outside the root through explicitly approved
paths.

Archive marks the sandbox unavailable for opening new sessions or browser
actions. The row and its files remain on disk; existing sessions keep their
binding and file root.

## 2. Storage and host RPC (schema v31 → v32)

Schema v32 adds `sandboxes` with columns `id`, `name`, `root_path`,
`created_at`, `updated_at`, and nullable `archived_at`, and adds nullable
`sessions.sandbox_id` with `ON DELETE SET NULL` plus an index on bound
sessions. The migration backs up the v31 database, creates the table and
column idempotently, and stamps `user_version = 32` in one transaction.

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | UUID; also the directory name under `<data_dir>/sandboxes/` |
| `name` | TEXT | 1..80 trimmed characters, no NUL or line break |
| `root_path` | TEXT UNIQUE | canonical `<data_dir>/sandboxes/<id>` path |
| `created_at` | INTEGER | creation time (ms) |
| `updated_at` | INTEGER | last rename, reset, or archive time (ms) |
| `archived_at` | INTEGER | NULL while active; archive timestamp once archived |

Creation makes the root directory and records an empty initial snapshot with
the existing `session_states` directory-git snapshot machinery (no second
snapshot system). Snapshot repository identity is `sandbox-<id>`; the initial
commit and tree are stored in the `kv` namespace `sandbox` under
`initial:<id>`.

Host RPC methods:

| Method | Input | Result |
|---|---|---|
| `sandbox.create` | optional `name` | `{ sandbox }` after creating root and initial snapshot |
| `sandbox.list` | none | `{ sandboxes }`, active first then archived, newest update first |
| `sandbox.rename` | `sandboxId`, `name` | `{ sandbox }`; archived sandboxes reject rename |
| `sandbox.reset` | `sandboxId`, `confirmed: true` | `{ sandbox, delta }`; missing confirmation is `SANDBOX_CONFIRMATION_REQUIRED` |
| `sandbox.archive` | `sandboxId` | `{ sandbox }`; idempotent while already archived |
| `sandbox.openSession` | `sandboxId`, optional title/model/mode options | `{ session }` bound to the sandbox; archived rejects `SANDBOX_ARCHIVED` |
| `sandbox.location` | `sessionId` or `sandboxId` | `{ path }` for Electron launch wiring; never exposed as a renderer control inside the sandbox root |

Reset runs only when no session bound to the sandbox has a running turn
(`SANDBOX_BUSY` otherwise). It captures the current snapshot tree, restores
the initial tree through the existing directory snapshot restore path, sweeps
remaining ignored or untracked entries, and verifies the resulting tree hash.

## 3. Shared browser window

Electron main owns at most one `BrowserWindow` plus page `WebContentsView` per
sandbox, keyed by sandbox id. The page uses the persistent, non-incognito
partition `persist:sandbox-browser`; login cookies and session storage persist
across restarts and are shared by sandbox browser windows. The user's address
bar and the agent's `Browser` tool operate the same page `WebContents`, so a
tool navigation updates the address bar through page events and a user
navigation is visible to the next tool call. The address bar accepts only
http(s) URLs; file, data, and javascript URLs are rejected.

The host renders a narrow toolbar above the page using
`SANDBOX_BROWSER_TOOLBAR_HEIGHT` from shared contracts. The same `BrowserCdp`
allowlist used by the bundled browser plugin handles CDP calls; cookie,
storage, target, and fetch interception methods remain unavailable. New
windows are denied and http(s) popups navigate the same shared page.

## 4. Browser tool contract

`Browser` is a medium-risk built-in tool registered in the agent runtime only
when the session is bound to an active sandbox. A session without a sandbox
does not receive the tool; a direct call returns `CAPABILITY_UNAVAILABLE`.
The host validates every call before permission evaluation and sends the
normalized request to Electron over the host notification bridge.

| Action | Arguments | Permission |
|---|---|---|
| `navigate` | `url` (http/https) | auto-allow |
| `back` / `forward` / `reload` | none | auto-allow |
| `screenshot` | none | auto-allow; returns a top-level `images` block |
| `read_page` | `format`: `text`, `links`, or `dom` | auto-allow; content is truncated to 20KB |
| `click` | exactly one of `selector` or `text` | approval required |
| `type` | `selector`, `text` (non-empty, at most 10000 chars) | approval required; transcript and audit keep only length and 3+3 mask |
| `key` | `combo` such as `ctrl+a`, `shift+tab`, `Enter`, `F5` | approval required |

`screenshot` returns an inline image block following the existing Read image
convention; page text and base64 payloads never enter logs or audit records.
`read_page` bounds UTF-8 text to 20KB in both Electron and host-core and sets
`truncated: true` with a marker when cut. Audit records (`tool_execute`,
`tool_denied`, `tool_aborted`) carry a `browser` summary with action, sanitized
target details, typed-text mask, outcome, error code, and duration. Typed text
is also sanitized out of transcript tool arguments, mirroring the Computer
tool.

In Plan and Goal modes only the auto-allow actions are admitted; click, type,
and key are denied before any approval prompt. `permissions.evaluate` uses the
same action classification. Abort/timeout returns `TOOL_ABORTED` or
`TOOL_TIMEOUT` and sends `browser.abort` to Electron.

## 5. Desktop UI and IPC

Electron IPC exposes `sandboxList`, `sandboxCreate`, `sandboxRename`,
`sandboxReset`, `sandboxArchive`, `sandboxOpenSession`, `sandboxBrowserOpen`,
`sandboxBrowserClose`, `sandboxBrowserGetState`, `sandboxBrowserNavigate`, and
`sandboxBrowserAction`, plus the `sandboxBrowserState` event for the browser
shell window.

The sidebar footer adds a Sandboxes entry opening the Sandboxes page. The page
shows name and creation time for each sandbox, with Open session, Shared
browser, Rename, Reset, and Archive actions, plus a create form. Reset requires
two steps: the row button opens a confirmation dialog and only its explicit
confirm action calls `sandbox.reset` with `confirmed: true`. Archived rows are
listed separately with actions disabled. Opening a session creates a
sandbox-bound session and switches to the chat; while that session is active,
the conversation topbar shows an In sandbox badge. All new copy is present in
all nine shipped locales.
