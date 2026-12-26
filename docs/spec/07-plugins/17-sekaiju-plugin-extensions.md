# 17. Sekaiju Plugin Extensions v1

> Directory: `docs/spec/07-plugins`

## 1. Standard and relationship to upstream

Sekaiju keeps the upstream PI-Desktop `schemaVersion: 1` manifest contract as
the base contract. It is not forked, renamed, or replaced, so existing plugins
continue to install and load unchanged.

**Sekaiju Plugin Extensions v1** is the additive standard built on that base:

```text
Sekaiju Plugin Extensions v1 = upstream schemaVersion: 1 manifest
                               + optional extension fields
                               + host APIs guarded by explicit negotiation
```

Two rules define the boundary:

1. Additions are opt-in and additive. A plugin that does not use an extension
   is an ordinary upstream manifest and must keep working exactly as before.
2. A plugin that depends on an extension declares it explicitly in
   `manifest.requiresExtensions`. A host that does not implement that extension
   refuses the plugin at install or enable time instead of loading a plugin
   that silently lacks the API it needs.

`engines.piDesktop` alone cannot express this requirement: upstream PI-Desktop
and Sekaiju both report version `0.20.1`, so no semver range can make a manifest
distinguish a host with the extension from one without it. The explicit
`requiresExtensions` handshake closes that gap.

## 2. `requiresExtensions` and capability negotiation

`manifest.requiresExtensions` is an optional array of unique extension
identifiers. Each identifier has the shape
`<namespace>.<name>/<positive integer version>`, for example
`sekaiju.stateResources/1`; the SDK validates it with
`^[a-z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+\/[1-9][0-9]*$`.

Extensions implemented by this host:

| Extension | Status | What it adds |
|---|---|---|
| `sekaiju.stateResources/1` | supported | `contributes.stateResourceProviders`, the `pi.stateResources` API, and session environment overlays |

### 2.1 Validation and host behavior

- **SDK** — `validateManifest` checks that `requiresExtensions` is an array of
  well-formed unique identifiers. It does not reject an unknown identifier,
  because the host owns the negotiation error code.
- **Devkit** — `pi-plugin check` compares every entry with the known extension
  whitelist. An unknown entry is an error with code `extension.unsupported` and
  `location: "manifest.requiresExtensions[<index>]"`; the CLI prints the
  location.
- **Host-core** — `read_manifest` rejects a manifest whose `requiresExtensions`
  names an unknown extension with `EXTENSION_UNSUPPORTED` (JSON-RPC code 1025).
  This covers local path/package installation, development plugin loading,
  re-enabling an existing plugin, and bundled plugin scanning; a malformed
  bundled plugin is skipped rather than stopping host startup.
- **Desktop plugin runtime** — `PluginRuntime.loadFromPath` checks
  `requiresExtensions` before spawning the plugin process and throws an error
  with code `EXTENSION_UNSUPPORTED`. Enabling or loading the plugin therefore
  fails clearly and leaves it unloaded.
- **Capability query** — every plugin process can call
  `pi.plugin.getCapabilities(): Promise<{ extensions: string[] }>`. It requires
  no additional permission and returns the extension identifiers this host
  implements (today `["sekaiju.stateResources/1"]`).

### 2.2 Failure contract

An unsupported extension is never treated as a no-op. The host must not load
the plugin, ignore its contributions, or report success while the plugin's
required API is missing. A plugin may feature-detect optional behavior through
`pi.plugin.getCapabilities()`, but any API it cannot run without must be listed
in `requiresExtensions`.

## 3. Extension `sekaiju.stateResources/1`

This extension adds non-directory resources to the session state tree and
session-scoped environment overlays.

### 3.1 Permission and manifest contribution

`contributes.stateResourceProviders` requires the high-risk
`state.resourceProvider` permission and is validated by both the SDK and
host-core. A provider contribution has this shape:

```json
{
  "id": "notes",
  "title": "Notes JSON file",
  "capabilities": ["capture", "diff", "restore", "classify"]
}
```

Rules:

- At most 8 providers per plugin.
- `id` matches `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$` and is unique within the plugin.
- `title` is a non-empty display string.
- `capabilities` is a non-empty unique subset of
  `capture | diff | restore | classify`.
- The provider key is `plugin:<plugin_id>:<provider_id>`.
- An empty `contributes.stateResourceProviders` needs no permission; any
  non-empty declaration requires `state.resourceProvider`.

### 3.2 Plugin runtime API

The plugin registers callbacks through `pi.stateResources`; the callbacks stay
inside the plugin host process and are invoked by Electron main on request from
host-core:

- `registerProvider({ id, capture?, diff?, restore?, classify? })`: callback
  keys must be declared capabilities, and every declared
  `capture`/`diff`/`restore` needs its callback. `classify` may be declared
  without a separate callback because capture/diff results report
  classification through `changed` and a bounded `delta`.
- `unregisterProvider(id)` withdraws a provider.
- `setEnvironment(providerId, entries)` replaces this provider's session
  environment overlay for the active session context (`[]` clears it;
  `value: null` removes the variable). The provider must be manifest-declared
  and currently registered, and the plugin must hold
  `state.resourceProvider`; otherwise the call rejects with `PLUGIN_INVALID`.
- `getEnvironment(providerId?)` reads the active session's overlay entries
  sorted by `providerId` then `name`. With no argument it returns all providers'
  entries for that session; with an argument it must name a manifest-declared,
  currently registered provider of this plugin and filters to it.

A provider callback receives `operation`, `sessionId`, `pluginId`, `providerId`,
`rootKey`, `workspacePath`, `storageDir`, optional `targetStateId`,
`parentSnapshotRef`, `targetSnapshotRef`, `currentSnapshotRef`, and the current
`environment` entries. It returns `{ managed, changed, snapshotRef?, delta?,
unmanaged?, environment? }`. `managed: true` requires a non-empty opaque
`snapshotRef`; on `restore`, a returned `environment` replaces that provider's
overlay atomically, while an omitted field leaves it unchanged.

**Execution boundary.** Provider callbacks run in the plugin Node runtime, not
in a capability sandbox. A plugin main process has user-level privileges and raw
Node built-ins, so `state.resourceProvider` is a high-risk permission and must
be granted deliberately. The host owns validation, bounds, audit entries, and
state persistence; the plugin owns its snapshot files under `storageDir`.

Host bounds:

| Bound | Value |
|---|---|
| Per-callback timeout | 10 seconds |
| `delta` entries per list | 64 |
| `unmanaged` entries | 64 |
| Serialized result | 1 MB |
| `snapshotRef` | 2048 characters |
| Environment overlay entries per (session, provider) | 128 |
| Environment overlay value | 8192 bytes |

An active provider failure, timeout, invalid result, or shape error marks that
provider `incomplete` (or `unmanaged` when unavailable) and is never reported as
success. A failed restore fails the state switch or fork as incomplete. Overlay
names match `^[A-Za-z_][A-Za-z0-9_]*$`; shell/interpreter/git configuration keys
and any `PI_*` key are rejected, and values are never written to logs.

### 3.3 Built-in resource plugins

Three bundled plugins exercise this extension and ship with the application:

| Plugin id | Provider id | Capabilities | Role |
|---|---|---|---|
| `sekaiju.env-resource` | `env` | capture, diff, restore | Session environment overlay, `session_env` tool, commands, and masked `env-panel` view |
| `sekaiju.state-resource` | `notes` | capture, diff, restore, classify | Workspace `notes.json` snapshot resource |
| `sekaiju.sqlite-resource` | `sqlite` | capture, diff, restore | Workspace-relative SQLite database resource (configured by `databasePath`) |

They live under `apps/desktop/resources/plugins/<plugin-id>`, ship their
READMEs and `package.json` (`"type": "commonjs"`), declare `engines.piDesktop:
">=0.20.0"`, `requiresExtensions: ["sekaiju.stateResources/1"]`,
`categories: ["resources", "official"]`, non-empty `safetyNotes` and
`changelog`, and localized `en` / `zh-CN` `name`, `description`, and
`safetyNotes`. They receive no extra permissions beyond their manifest.

Bundled plugins are enabled by default, cannot be uninstalled, may be updated,
and are reconciled from the shipped directory on every launch while preserving
the user's enabled/scope state and any newer user-installed update (ADR 0241).

## 4. Namespace rules

| Namespace | Owner | Rule |
|---|---|---|
| `sekaiju.` | Sekaiju built-ins | Reserved for plugins shipped in this repository under `apps/desktop/resources/plugins`; never issued to third parties |
| `pi.` | Upstream / first-party | Not issued to third parties |
| `demo.` | Development fixtures | Not issued to third parties |
| Third-party namespace | Plugin author | Use an owned namespace such as `io.github.<user>.<name>` |

The manifest `id` remains a lowercase dotted id matching the base schema. A
third-party plugin must not use `sekaiju.`, `pi.`, or `demo.`.

## 5. Delivery and distribution

Extension plugins are delivered as local plugin packages:

1. Validate with `pnpm pi-plugin check` (unknown extensions fail with
   `extension.unsupported` and the manifest location).
2. Build the package with `pnpm pi-plugin pack`; it writes
   `dist/<id>-<version>.piplug` with uncompressed entries.
3. In the app choose **Install plugin package** and select the `.piplug` file.

There is currently no third-party submission channel for Sekaiju extension
plugins. `plugins.aiuo.net` is the upstream PI-Desktop marketplace and does not
accept plugins that depend on Sekaiju extensions. Do not claim or advertise that
an extension plugin is listed there.

## 6. Compatibility and versioning

- Extension identifiers are versioned as `<namespace>.<name>/<n>`. Breaking
  changes to an extension bump `n`; a host may implement more than one version.
  A breaking change never silently redefines `/1`.
- Changes that stay within `sekaiju.stateResources/1` are additive: new
  optional fields and capabilities must not break existing manifests or
  callbacks.
- The base `schemaVersion: 1` contract stays authoritative for all upstream
  fields. A plugin relying on extensions is only guaranteed to work on a host
  that reports the extension through `pi.plugin.getCapabilities()`; installers
  and READMEs must state the required extensions and must not claim upstream
  marketplace compatibility.
- `EXTENSION_UNSUPPORTED` is registered in `ErrorCodes` and documented in
  [08-error-codes.md](../03-runtime/08-error-codes.md).

## 7. Acceptance

1. Existing plugins without `requiresExtensions` load unchanged.
2. A manifest requiring `sekaiju.stateResources/1` installs and loads; a host
   refusing an unknown extension fails with `EXTENSION_UNSUPPORTED` at install
   or load and leaves the plugin unloaded.
3. `pi-plugin check` reports unknown extensions with `extension.unsupported`
   and a `manifest.requiresExtensions[i]` location.
4. `sekaiju.env-resource`, `sekaiju.state-resource`, and
   `sekaiju.sqlite-resource` appear as bundled, cannot be uninstalled, can be
   updated, and reconcile from the shipped directory.
5. Provider callbacks, result limits, environment overlays, and failure states
   match section 3.
6. Namespace reservation and the local-only delivery policy match sections 4
   and 5.
