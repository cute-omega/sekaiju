# State Resource Provider demo

This plugin demonstrates a non-directory state-tree resource provider. It
captures the session workspace's `notes.json` into an immutable, content-hashed
snapshot under the host-supplied `storageDir`, compares live content with a
target snapshot for drift detection, and restores that file when a confirmed
state switch or fork asks for it.

The manifest declares the provider and the `state.resourceProvider` permission:

```json
{
  "permissions": ["state.resourceProvider"],
  "contributes": {
    "stateResourceProviders": [
      {
        "id": "notes",
        "title": "Notes JSON file",
        "capabilities": ["capture", "diff", "restore", "classify"]
      }
    ]
  }
}
```

`main.js` registers callbacks with `pi.stateResources.registerProvider(...)`:

- `capture` receives `sessionId`, `rootKey`, `workspacePath`, `storageDir`,
  `targetStateId`, and an optional `parentSnapshotRef`, then returns
  `{ managed, changed, snapshotRef, delta, unmanaged }`.
- `diff` compares the live file with `targetSnapshotRef` without mutating it.
- `restore` restores `targetSnapshotRef`; a missing file snapshot removes
  `notes.json`.
- `classify` is declared as a capability indicating the capture/diff results
  provide classification (`changed` + bounded delta keys); this demo relies on
  the host using those returned fields rather than a separate callback.

The plugin owns its snapshot files under `storageDir` and is responsible for
their retention. Host-core stores only the opaque `snapshotRef` and bounded
summary in SQLite.

Try it with a local development plugin folder and state-tree switching:

1. Create a session in a project and add a `notes.json` file.
2. Load this folder through **Extensions → Load development plugin**, grant
   `state.resourceProvider`, and send a message so the root and next states are
   captured.
3. Edit `notes.json`, send another message, then hover/focus the state nodes.
   The preview shows the **Plugin resources** section with the notes status.
4. Double-click an older state and confirm the resource drift prompt to see
   the notes file restored with the state.

Validate the package with the workspace devkit:

```bash
pnpm pi-plugin check examples/plugins/state-resource-provider
```
