# Session Environment Overlay

This bundled plugin provides a non-directory state-tree resource provider built
on the **session environment overlay** contract. The host stores a per-session
overlay owned by the `env` provider (`plugin:sekaiju.env-resource:env`)
and applies it to Bash child processes after inherited host variables and host
injections. This plugin never reads or writes a workspace `.env` file and never
copies the host process environment.

The manifest declares the provider and the `state.resourceProvider` permission:

```json
{
  "permissions": ["state.resourceProvider"],
  "contributes": {
    "stateResourceProviders": [
      {
        "id": "env",
        "title": "Session environment",
        "capabilities": ["capture", "diff", "restore"]
      }
    ]
  }
}
```

`main.js` registers callbacks with `pi.stateResources.registerProvider(...)`:

- `capture` reads `input.environment` (the provider's current overlay entries,
  each `{ name, value }` where `value: null` means remove the variable),
  serializes the entries as canonical JSON sorted by variable name, stores it
  content-addressed at `storageDir/<sha256>.json`, and returns
  `snapshotRef: "sha256:<hash>"`. It compares with `parentSnapshotRef` to
  compute `changed` and a bounded `delta` (`added` / `modified` / `deleted`
  variable names only — values never appear in deltas).
- `diff` compares `input.environment` with `targetSnapshotRef`'s snapshot and
  reports drift with the same variable-name-only delta.
- `restore` reads `targetSnapshotRef` and returns
  `{ managed: true, changed: false, snapshotRef, environment }`; host-core
  replaces this provider's overlay for the session with those entries in one
  transaction.

The host validates overlay keys on every write: names must match
`[A-Za-z_][A-Za-z0-9_]*`, values are at most 8 KiB, each provider holds at
most 128 entries, and interpreter/shell/security-sensitive keys (for example
`PATH`, `HOME`, `NODE_OPTIONS`, `GIT_CONFIG_COUNT`, and any `PI_*` key) are
rejected with an error instead of being silently dropped. `value: null` is an
explicit removal marker, so restoring an older state can both set a variable
and unset one that did not exist then.

Plugins that need to update their overlay outside restore can call
`pi.stateResources.setEnvironment(providerId, entries)` while a session context
(provider callback or plugin tool invocation) is active. `pi.stateResources.getEnvironment(providerId?)`
reads the active session's overlay entries sorted by providerId then name;
without `providerId` it returns all providers' entries for that session, and
with `providerId` it requires a manifest-declared, registered provider of this
plugin and filters to it. Host-core exposes the stored entries through
`stateResources.getEnvironment({ sessionId })`.

## Tool, commands, and view

- Agent tool `session_env` (risk `medium`, `planSafeActions: ["list"]`):
  - `action: "list"` returns only variable names with `set`/`unset` status —
    never values.
  - `action: "set"` with `name` and string `value` merges the entry and writes
    the whole overlay back, returning the sorted name list.
  - `action: "unset"` writes `value: null` for `name` (even if it was not
    previously present), returning the sorted name list.
  - The tool requires `ctx.sessionId` and returns a clear error when no session
    context is available.
- Commands `env.clear` and `env.show` clear the plugin's overlay with a
  confirmation toast and toast the current overlay variable names (never
  values).
- Work-panel view `env-panel` (`views/env-panel.html`) lists this plugin's
  overlay entries with `name`, masked `value`, `providerId`, and `set`/`unset`
  badge. Each row has a local-only Show/Hide toggle and Delete button; the
  header has Clear and Refresh. Delete and Clear call `setEnvironment` through
  the panel bridge (`stateResources.getEnvironment` / `setEnvironment`), and
  values stay masked unless revealed locally; nothing is logged.

The plugin owns its snapshot files under `storageDir` and is responsible for
their retention. Host-core stores only the opaque `snapshotRef`, bounded
summary, SQLite rows/links, and overlay rows, and preserves overlay rows for
forked sessions.

Validate the package with the workspace devkit:

```bash
pnpm pi-plugin check apps/desktop/resources/plugins/sekaiju.env-resource
```
