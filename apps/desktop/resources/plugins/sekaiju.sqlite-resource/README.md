# SQLite Resource

This bundled plugin provides a non-directory state-tree resource provider for a
workspace-relative SQLite database. It declares the `sqlite` provider
(`plugin:sekaiju.sqlite-resource:sqlite`, title `SQLite database`) with
`capture / diff / restore` under the `state.resourceProvider` permission.

## Configuration

The `databasePath` contribution setting selects the database file relative to
the session workspace; its default is `app.sqlite`. Absolute paths, drive
paths, UNC paths, and `..` segments are rejected, and the resolved target must
remain inside the workspace.

## Snapshots

- `capture` records a content-addressed snapshot under the host-supplied
  `storageDir`:
  - `storageDir/<sha256>.sqlite` contains the raw database bytes.
  - `storageDir/<sha256>.json` contains
    `{ exists, sha256, bytes, method }` where `method` is `vacuum`,
    `file-copy`, or `missing`.
  - When `node:sqlite` is available, `VACUUM INTO` produces a consistent
    single-file snapshot (method `vacuum`).
  - If `node:sqlite` is unavailable or `VACUUM INTO` fails, capture falls back
    to copying the database plus same-name `-wal`/`-shm` companions (stored as
    `<sha256>.sqlite-wal` / `<sha256>.sqlite-shm`, method `file-copy`). The
    fallback is only a byte-copy: it cannot merge a live WAL into the main file,
    and a concurrent writer can make the copied trio inconsistent. Prefer the
    default `vacuum` path on Electron builds with `node:sqlite`.
  - A missing database stores only metadata with `exists: false`,
    `method: "missing"`, `bytes: 0`, and a deterministic hash.
- `diff` compares the live database snapshot with `targetSnapshotRef` without
  writing a new snapshot file.
- `restore` deletes the old `-wal`/`-shm` files before replacing the database
  bytes, then restores captured companions if the snapshot used `file-copy`.
  Restoring a `missing` snapshot removes the database and its `-wal`/`-shm`.
- `delta` reports the configured relative database path as `added`, `deleted`,
  or `modified`; unchanged content reports `changed: false` and an empty delta.

The plugin owns its snapshot files under `storageDir`; host-core owns the
opaque `snapshotRef`, bounded summary, rows, links, and GC reachability.

Validate the package with the workspace devkit:

```bash
pnpm pi-plugin check apps/desktop/resources/plugins/sekaiju.sqlite-resource
```
