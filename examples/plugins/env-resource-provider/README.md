# Env Vars State Resource demo

This plugin demonstrates a second non-directory state-tree resource provider:
the workspace `.env` file. It captures the file into an immutable,
content-hashed snapshot under the host-supplied `storageDir`, compares live
variables with a target snapshot for drift detection, and restores the file
when a confirmed state switch or fork asks for it.

Deltas report **variable names only** — `added` / `modified` / `deleted` keys,
capped at 200 per list with `truncated: true` — and never a value, so previews
and conflict prompts are safe to show on screen or in a screenshot.

The manifest declares the provider and the `state.resourceProvider` permission:

```json
{
  "permissions": ["state.resourceProvider"],
  "contributes": {
    "stateResourceProviders": [
      {
        "id": "env",
        "title": ".env variables",
        "capabilities": ["capture", "diff", "restore"]
      }
    ]
  }
}
```

`main.js` registers callbacks with `pi.stateResources.registerProvider(...)`:

- `capture` receives `sessionId`, `rootKey`, `workspacePath`, `storageDir`,
  `targetStateId`, and an optional `parentSnapshotRef`, then returns
  `{ managed, changed, snapshotRef, delta, unmanaged }`.
- `diff` compares the live `.env` with `targetSnapshotRef` without mutating it.
- `restore` writes the `targetSnapshotRef` snapshot back to `.env`; a snapshot
  of a missing file removes `.env`.

Parsing notes: blank lines and `#` comments are skipped, an `export ` prefix is
accepted, keys must match `[A-Za-z_][A-Za-z0-9_]*`, and values wrapped in
matching single or double quotes are unquoted. Multi-line values and variable
expansion are out of scope for this demo; the raw file bytes are what gets
snapshotted and restored.

Host note: the `Bash` tool itself merges `<workspace>/.env` into each child
process environment (see `docs/spec/03-runtime/03-tools-and-permissions.md`),
so restoring `.env` from a state actually changes what the next command sees.

The plugin owns its snapshot files under `storageDir` and is responsible for
their retention. Host-core stores only the opaque `snapshotRef` and bounded
summary in SQLite.

Try it with a local development plugin folder and state-tree switching:

1. Create a session in a project and add a `.env` file.
2. Load this folder through **Extensions → Load development plugin**, grant
   `state.resourceProvider`, and send a message so the root and next states are
   captured.
3. Change a variable, add a new one and delete an old one, send another
   message, then hover/focus the state nodes. The preview shows the **Plugin
   resources** section with the added/modified/deleted key names.
4. Double-click an older state and confirm the resource drift prompt to see
   `.env` restored with the state.

Validate the package with the workspace devkit:

```bash
pnpm pi-plugin check examples/plugins/env-resource-provider
```
