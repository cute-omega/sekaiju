# 01. Security

> Language: English (per ADR 0009). Statuses reflect the implementation as of
> M5 hardening. Cross-references: [logging](../03-runtime/09-logging-and-observability.md)
> · [process model](../03-runtime/07-process-model.md) · [plugin security](../07-plugins/04-plugin-security.md)

## 1. Security goals

1. The renderer must never gain unconstrained system access
2. Protect provider API keys
3. Bound the blast radius of agent tool execution
4. Keep sensitive operations auditable

## 2. Electron baseline

Required (all **implemented**):

- `contextIsolation: true`
- `nodeIntegration: false`
- `sandbox: true` — the preload is a fully bundled CJS file with no runtime
  module resolution, verified end-to-end by `test:e2e:boot`
- No remote module (Electron ≥ 14 default)
- Navigation locked down: `setWindowOpenHandler` denies in-app windows and
  forwards only parsed `http:` / `https:` / `mailto:` URLs to the OS browser
  (`parseAllowedExternalUrl`, D330 / ADR 0168). `file:`, `javascript:`,
  `data:`, and custom URI schemes never reach `shell.openExternal`.
  `will-navigate` is enforced by each owning surface; the embedded Browser
  permits HTTP(S), workspace file links, and local-file navigation initiated
  from an already loaded local file, while other schemes remain blocked.
- Every web contents Electron creates starts with a deny-all window-open
  handler and a blocked `<webview>` attach (`app.on("web-contents-created")`);
  the owning surface replaces the handler with its own policy, so a window
  that forgets to wire one denies popups instead of inheriting Chromium's
  defaults
- Preload exposes a whitelist-checked `invoke`/`on` bridge only
  (`IPC_WHITELIST` enforced on both preload and main sides)
- Transcript Markdown is sanitized (`rehype-sanitize`), but remote `http(s)`
  images, audio, and video that a model writes into a reply are fetched on
  render, without a click. This is a deliberate readability trade-off: a
  reply can therefore reveal the user's IP to the host it names. Links never
  navigate in-app and always route through the external-open path.

### Embedded Browser local files

The embedded Browser can open any existing local file explicitly entered as an
absolute path or `file:` URL. A loaded local file can navigate to other existing
local files. A web page can still navigate to workspace files as before, but
cannot use a file link to escape the workspace. This local-file browsing is
covered by the high-risk `browser.cdp` capability; `BrowserPreview` and the
sidecar's workspace file resolver remain restricted to the session workspace.

### Content Security Policy

- Dev: `script-src 'self' 'unsafe-inline' 'unsafe-eval'` (required by Vite
  HMR tooling), localhost websocket connect-src. Fonts are restricted to
  `'self'` and `data:` so Vite-inlined KaTeX WOFF2 assets can render without
  admitting remote font origins.
- Production build: `'unsafe-eval'` and localhost connect-src are stripped
  at build time (`tightenCsp` plugin in `electron.vite.config.ts`);
  `connect-src 'self'` only. Provider network traffic happens in the Node
  sidecar, never in the renderer.
- Assistant Mermaid diagrams do not widen CSP or renderer privileges. Only a
  completed answer fence may dynamically load the bundled local renderer.
  Mermaid runs with `securityLevel: strict`, protected security/theme/limit
  configuration, HTML labels disabled, a 20,000-character source limit, and a
  500-edge limit. Its generated SVG then passes through DOMPurify's SVG profile;
  links, URL attributes, `foreignObject`, script, embedded media, and external
  image elements are removed before the SVG reaches the DOM. Invalid or
  oversized input fails closed to escaped source text.

### Future hardening (tracked, post-MVP)

- Electron fuses (`runAsNode`, `nodeCliInspect` off) at package time
- `webSecurity` assertions in an automated security e2e

## 3. Secrets

- Keys stored via Electron `safeStorage` encryption, managed by host-core
  (see [14-secrets-storage](../03-runtime/14-secrets-storage.md))
- UI shows configured/not-configured only; never echoes key material
- Logs must never contain secrets: Logger redaction (key-name patterns +
  `sk-`-style token pattern) in Electron main, `redact_value` in host-core
  audit writes; verified by the no-secret-leak smoke check
- Error messages must not echo full keys

## 4. Workspace sandbox

- File tools are restricted to the project root by default; an explicit path
  outside the session workspace and scratch roots requires the host permission
  decision described in `03-runtime/03-tools-and-permissions.md`
- Path normalization + root boundary check in host-core
  (`workspace::tests::blocks_escape` covers escape attempts)
- Symlink targets outside the root are rejected when detectable unless the
  explicit path was approved by the host permission layer

Plan is not itself the workspace security boundary. Host-core resolves the
durable session mode for every `tools.execute` call and applies the Plan matrix
before permission modes, grants, plugin risk, or renderer/sidecar state. Plan
denies Write/Edit/plugin/unknown tools, while BrowserPreview is the explicit
read-only UI inspection exception (it reveals bundled `pi.browser` chrome; raw
CDP plugin tools stay denied in Plan). Bash remains available in Plan: Ask and
Accept edits prompt, and Auto runs without confirmation and may mutate the
workspace or scratch directory. The UI must state this tradeoff. `SubmitPlan`
preserves exact Markdown bytes in a new unique `<workspaceRoot>/.pi/plan/*.md`
file through host-core, validates the in-root artifact path, computes SHA-256
and byte size, and only then creates the `plan_approvals` record with
structured title/question fields. Renderer and sidecar state cannot write or
replace an artifact.

Tools from user-configured MCP servers (`mcp_<serverId>_<tool>`) are never
low-risk by default: host-core classifies them `medium` and ignores any risk
level the MCP server declares for itself. `ask` and `accept-edits` require
approval (an `allow-session` grant covers the same tool name for the rest of
that session, in memory only), `auto` auto-allows, and Plan/Goal still deny
them (D640, ADR `mcp-tool-approval-risk`).

## 4.1 Skill market egress

The renderer does not fetch skill catalogs or SKILL.md documents. Electron
main performs those HTTPS requests under the public-network policy (ADR 0243 /
D413, amended by ADR 0272 / D436): `https` only, a shared syntactic public-host
check, `redirect: "manual"`, and a per-hop verdict that follows the route the
request will actually take. Before each hop the client asks the session that
carries `net.fetch` for its own proxy decision (`Session.resolveProxy`): on a
proxied route the hop is judged on its route rather than on a local address the
app would never dial, so only the resolver-artifact class (`benchmark`, a TUN
fake-IP) is tolerated there. A direct route rejects non-public answers when
none of the DNS results is acceptable; if a mixed answer contains an acceptable
public address, Main pins the request to that address and never connects to the
rejected result (ADR 0321). The explicit `allowFakeIp` setting may additionally
permit only the `benchmark` placeholder for a transparent router/TUN deployment,
and only an accepted address is pinned. ULA-only answers and every other
non-public-only result remain blocked. Install writes markdown only through
`skills.create`. The host document cap remains 128 KiB after sibling markdown
is inlined.

A source URL the user typed is judged by ADR 0304 instead: it may be a loopback
or LAN catalog, and plain `http` to it is allowed because the relaxed network
mode is on by default (`networkPolicy.mode`). Every document URL that arrives
*inside* a catalog, and every redirect target, keeps the public-only policy
above, in either mode.

## 4.2 MCP market egress

The MCP market accepts only credentials-free public HTTPS sources and catalog
endpoints. Main asks the same Electron session that carries the request for its
proxy route before every hop. On a fully `proxied` route, it uses Chromium
`net.fetch`, which lets system/PAC and custom proxies resolve fake-IP names; the
local resolver's `benchmark` fake-IP class is tolerated there, while real private
and other non-public classes remain rejected. On `direct` or `unknown` routes,
Main keeps the existing Node HTTPS path and pins the selected public address to
the socket, retaining the original host for TLS SNI and HTTP Host. The explicit
`allowFakeIp` setting may additionally permit only benchmark answers on those
routes; it never permits other non-public classes. Redirects are manual,
HTTPS-only, limited to five hops, and checked again before each connection.
connection. Responses are capped at 4 MiB, requests share an 8-second
deadline, and source/cache/entry counts are bounded. Cross-origin user-MCP
redirects do not forward caller headers.

Manual user-owned MCP configuration remains covered by ADR 0142 and may use
explicit local/LAN endpoints; the market path does not widen that policy.


A market source URL the user typed is judged by ADR 0304 as well: it may be a
loopback or LAN endpoint, with plain `http` behind the relaxed network mode
(`networkPolicy.mode`, on by default). Everything a source returns —
registry records, catalog bodies, redirect targets — keeps the public-only
policy above.

## 4.3 Portable configuration sync

S3 configuration backup/sync is a Host Core network boundary. The renderer
supplies connection secrets and the vault password only as transient IPC
inputs, receives redacted status, and never owns the transport or vault key.
Agent Runtime has no sync implementation. Host validates origin-only endpoints,
rejects redirects and public plaintext HTTP, constrains paths, bounds streamed
objects and KDF parameters, and requires strong conditional writes. LAN HTTP
follows the shared relaxed network policy. There is no WebDAV or append-only
fallback; only GET 404 is absence, never 403 or 502.

Vault contents are authenticated ciphertext. S3 never receives the backup
password or machine key. SigV4 uses scoped S3 credentials; bucket identity,
request timing and object sizes remain visible. Credential export and import
require opt-in. Raw exported secrets are absent from status, preview, conflict
labels and logs. Provider/MCP secrets use the Host secret store; OAuth sessions
and cookies are not portable. The local secret store uses encrypted files plus
a colocated `.machine-key`, not an OS Keychain backend.

Imported commands, endpoints, scripts, skills, plugins, and automations are
staged behind a digest-bound local approval. Local paths and approvals are
overlays, not shared entities. A new device therefore cannot execute a
synchronized capability merely because its desired enabled flag was imported.
Both operating modes preserve approval and mapping requirements. A backup run
does not apply remote configuration. Password rewrapping does not revoke
previously unlocked devices. Immutable objects are retained indefinitely; a
30-entry history index is not a cloud storage limit. A server can still deny
service or replay an old valid head to a fresh device with no trusted history.
Per-file atomic replacement and import journaling do not constitute a
whole-filesystem transaction.

## 5. Command execution

- Bash requires confirmation by default (risk-tiered permission cards); in
  either Agent or Plan, explicit Auto may run it without confirmation
- The Bash protocol name remains stable, but host-core selects a catalog shell
  (`windows-powershell`, `windows-pwsh`, `cmd`, `git-bash`, or `bash`) from persisted
  `defaultCommandShell` where supported by the platform. Settings writes reject
  unavailable/wrong-platform IDs. If a persisted choice later becomes
  unavailable, catalog resolution intentionally falls back to the first
  available platform shell; each turn pins its effective ID/dialect and the
  host rejects a changed pin before spawn with `COMMAND_SHELL_CHANGED`.
- Timeouts are mandatory: 60s default with a 1–21,600s bounded override (D329). Output
  streams as separate stdout/stderr channels and is truncated at 96KB / 4000
  lines with an explicit `[truncated: …]` marker that names which end survived
  (see [16-tool-result-limits](../03-runtime/16-tool-result-limits.md))
- User abort and timeout shut down the complete process tree before the tool
  closes; no orphan process may continue writing output.
- Full command line recorded in the audit log (SQLite, redacted), with shell ID
  and dialect rather than an untrusted executable path or path hash
- Allowlist/denylist refinement is a tracked follow-up
  ([03-tools-and-permissions](../03-runtime/03-tools-and-permissions.md))

## 6. Supply chain

- Dependency versions locked via `pnpm-lock.yaml` / `Cargo.lock` committed
  to the repo; upgrades are explicit commits
- Prefer official pi packages
- Marketplace package installation is remote-capable. Current SHA-256 checks
  verify transfer integrity against the catalog value, but signatures and
  publisher provenance are not yet enforced; see the plugin trust limitation
  in `07-plugins/08-plugin-signing-updates.md` before treating marketplace code
  as trusted.
- A plugin main currently runs with raw Node built-ins in its own
  `utilityProcess`. The brokered `pi.*` permission gate does not constrain
  direct Node access, so marketplace plugins must be treated as unrestricted
  user-privileged code until capability sandboxing is implemented.

## 7. Application update security (D120)

- Electron Main owns `electron-updater`; renderer IPC cannot provide or
  override the fixed HTTPS GitHub owner/repository or releases URL.
- The updater forces `allowPrerelease = false` so discovery always uses
  GitHub's latest stable release rather than a same-channel prerelease pin.
- Feed manifests bind artifacts with electron-builder hashes. An error,
  unavailable feed, hash mismatch, or invalid updater state must not install.
- Packaged macOS, Windows NSIS, and Linux AppImage download and install in-app
  from the GitHub Releases feed. Linux deb/rpm and Windows ZIP detect a
  release and open the fixed releases page. Legacy Windows portable
  executables remain manual when `PORTABLE_EXECUTABLE_FILE` is present.
- D126 tag releases publish Windows NSIS and Linux AppImage installers with
  their update manifests, plus Linux deb/rpm packages and a Windows portable
  ZIP. The NSIS and AppImage artifacts activate the existing in-app lanes.
  The portable ZIP uses notify-and-link delivery and does not write
  `latest.yml`. macOS tag artifacts are Developer ID-signed, notarized, and
  stapled before upload; rollback and staged-rollout qualification remain
  release follow-ups.
- The client carries no GitHub token. A private or otherwise unreachable feed
  fails closed; automatic failures stay ambient and explicit checks expose the
  error.
- Neither macOS DMG nor ZIP ships first-launch guidance or an executable
  quarantine-clearing helper. GitHub tag artifacts remain Developer ID-signed,
  notarized, and stapled; opt-in unsigned builds are debug artifacts and do not
  imply Gatekeeper qualification.
- Localized product "what's new" text (D164/D345) is selected in Main from the
  shipped changelog catalog and attached to `UpdateState.releaseNotes`. The
  renderer cannot supply a notes URL, feed, or remote body; missing catalog
  entries simply omit the section.
- The Developer ID + notarization lane remains documented in the
  [release runbook](../06-delivery/06-release-runbook.md).

## 8. Local MCP control plane

The local MCP control server is an explicit automation boundary, not a general
remote-control listener:

- It is disabled by default and only starts with
  `PI_DESKTOP_MCP_CONTROL=1`.
- It binds `127.0.0.1` only and refuses to start if the listen address is not
  loopback. There is no configuration path for a LAN or public interface, and
  the feature does not revive the deferred remote Gateway / WebUI scope.
- It validates any supplied `Origin` against local loopback hostnames to block
  DNS-rebinding access from remote web content. Non-browser clients may omit
  `Origin`.
- A random 256-bit bearer token is persisted in the Electron user-data
  directory. The token and connection manifest are mode `0600` where
  supported, and the manifest is marked inactive during shutdown.
- Secret get/set/delete channels, provider/OAuth/MCP secret-write paths,
  settings writes, and renderer-only native picker/dialog channels (including
  `plugin/loadDev`) are excluded. Secret-shaped argument fields are stripped
  before dispatch. The reviewed catalog is explicit; newly added IPC handlers
  are not exposed automatically.
- Calls delegate to the existing main-process IPC handlers, so host
  availability, workspace boundaries, permission checks, input validation, and
  redacted logging remain authoritative. Dangerous generic operations,
  session-configure (permission mode), and destructive named tools require an
  explicit `confirm: true`. That flag is an agent acknowledgement, not a user
  prompt.
- Request and serialized-result sizes, including `structuredContent`, are
  bounded. Startup failure is fail-soft for the desktop.

An Agent using this endpoint has the same local-user authority as the running
desktop for the operations it invokes. Users must protect the user-data
directory and token; the endpoint is not intended for untrusted local users or
remote clients. `confirm: true` does not ask the visible desktop for approval.

The post-MVP remote control target is a separate security boundary. It is
specified in
[`02-remote-control-security.md`](02-remote-control-security.md) and
[`02-architecture/05-remote-agent-control.md`](../02-architecture/05-remote-agent-control.md).
Those specifications require an authenticated Gateway/Agent Host link,
session-scoped authorization, event replay controls, and no network access to
host-core. They do not change the loopback-only rule above.

### 8.1 Web access to the state tree

- Opt-in (`settings.webAccess.enabled`, default `false`) and loopback-only by
  default (`127.0.0.1`); enabling LAN binds `0.0.0.0` over plain HTTP with no
  TLS, so it is intended only for a trusted LAN or a tunnel.
- Every page and `/api/*` request requires a token of at least 32 random bytes
  kept in `<data_dir>/web-access.json` with owner-only permissions. Rotation
  invalidates old credentials; tokens are never logged and missing or invalid
  credentials return a uniform `401`.
- Endpoints only proxy the existing state-tree read, switch, and fork host
  RPCs (no new host capability), cap JSON bodies at 64 KiB, validate
  `Content-Type`, and return `Cache-Control: no-store`. See
  [23-session-state-tree](../03-runtime/23-session-state-tree.md) §2.9.
- Share links (`GET /share/<token>` and read-only `/share/<token>/api/...`)
  are capability URLs: only the SHA-256 token hash is stored, the raw link is
  shown once, expired/revoked/unknown tokens return a uniform `404`, only
  `GET` is accepted (`405` otherwise), and relay transport is refused (`404`).
  Share pages are script-free self-contained HTML with a strict CSP, omit
  system prompts and tool arguments, redact credential-shaped text, and do not
  log visitor information. See
  [29-share-links](../03-runtime/29-share-links.md).

### 8.2 Cross-network relay boundary

- The optional relay is a Cloudflare Worker deployed to the user's own
  account (the repository contains no account ids or secrets) with a Durable
  Object holding room bindings and issued client tokens. It is a transport:
  it forwards 256 KiB-bounded frames, allows one host and at most 8 clients
  per room, rate-limits pairing attempts, and does not log frame contents,
  URLs, pairing codes, or tokens.
- Host access is an outbound WSS connection authenticated by a persistent
  `deviceToken` kept separately from the LAN token in
  `<data_dir>/web-access-relay.json` (`0600`). Pairing uses an 8-character
  Crockford Base32 code (40 random bits), one-time use, 10-minute TTL and
  failed-attempt rate limiting; the resulting client tokens can be revoked
  individually or all at once, and host disconnect closes and notifies
  clients. Remote relay URLs require `https://`/`wss://`; plain `http://`/
  `ws://` is limited to loopback development.
- Relayed requests are executed on the host by the same authenticated handler
  as LAN HTTP, so the LAN bearer token, body/content-type limits, and state
  conflict semantics still apply. The Worker has no host RPC, filesystem, or
  credential access; it only sees framed traffic. Transport fallback is LAN
  direct → P2P WebRTC → relay. See
  [23-session-state-tree](../03-runtime/23-session-state-tree.md) §2.9.
  Worker deployment and tests live in `workers/web-access-relay/`.
- **P2P WebRTC boundary**: paired browser peers can negotiate a DataChannel
  with Electron main through opaque `signal` frames on the relay room.
  Signaling is accepted only between the host and an actively paired client,
  is capped at 16 KiB per frame under the existing frame rate limit, and is
  dropped after client revocation; the Worker never logs it. SDP and ICE
  candidates are visible to the relay as signaling metadata (including local
  network candidates), while page request/response payloads travel only over
  the DTLS-encrypted DataChannel and are not visible to the Worker. The host
  allows one peer connection per paired client id, caps concurrent connections
  at 8, closes them on client revocation or relay disconnect, and runs every
  DataChannel request through the same authenticated `WebAccessRequestHandler`
  as LAN and relay paths. STUN URLs are configurable and default to two public
  STUN servers; TURN is deliberately unsupported, so symmetric NAT or strict
  firewall paths fall back to the relay.

## 9. Host process attack surface

- host-core speaks NDJSON JSON-RPC on stdio to the Electron main process
  only; it binds no network ports
- The agent sidecar reaches host services only through the main-process
  proxy (`host.proxy`), which enforces a **method allowlist**
  (`tools.execute`, `tools.list`, `session.get`, `session.appendMessage`,
  `workspace.get`, `app.health`) — the sidecar cannot pull secrets or
  mutate providers/settings/plugins through the proxy
- host-core child processes (Bash tool) run with the user's privileges;
  containment relies on the permission layer, catalog identity, process-group/
  job-tree shutdown, and workspace sandbox rather than OS sandboxing

## 10. Threat model (summary)

| Threat | Mitigation |
|---|---|
| Malicious web content in renderer | no Node, sandbox, navigation lock, CSP |
| Prompt-injected destructive tool use | host-owned durable mode policy, permission confirmation, path boundary, secret isolation |
| Dependency poisoning | lockfiles, few deps, native-module review |
| Malicious local plugin | declared permissions, no secret access, process isolation tracked post-MVP (ADR 0008) |
| Skill market SSRF via user source URL | public-HTTPS classifier + DNS + per-hop redirect checks in main; renderer CSP forbids the fetch (ADR 0243) |

## 11. Security acceptance gates

1. Renderer cannot `require('fs')` (sandbox + no nodeIntegration) — verified
2. Plan Write/Edit/plugin calls cannot run under any permission mode; Bash is
   confirmed under Ask/Accept edits and may run without confirmation only under
   explicit Auto
3. Writing outside the workspace fails — verified (host tests)
4. API keys never appear in plaintext in exports/logs by default — verified
5. Non-whitelisted IPC channels are rejected — verified (M1)
6. A forged renderer/sidecar mode cannot override the durable host session mode
7. Plan artifact bytes/path/hash/size are host-authenticated; approval is
   approve/reject-only and scheduled Plan is rejected before artifact/queue work
8. Plan expiry, rejection, host restart, and stale responses never replay
   pending/queued/running work; an approved interruption leaves the session Agent
9. Invalid settings and stale shell ID/dialect fail closed; Bash output streams
   separately and timeout/abort kills the complete process tree
10. Local MCP control is loopback-only, bearer-authenticated, opt-in, bounded,
    excludes secret writes and native pickers, and requires confirmation for
    session permission-mode changes

## 12. Native Pi session boundary (ADR 0254)

Native session paths remain sidecar-private. Renderer-visible ids are opaque
hashes of canonical path plus verified header id. Every discovery/open resolves
the real path below the configured Pi session root and revalidates header id and
cwd; path traversal and symlink escape are rejected.

Writable continuation requires a mode-0600 cooperative PI-Desktop lease beside
the session and full-byte identity checks before each SDK append. After an
append, the adapter accepts only the unchanged prior prefix plus exactly one
entry whose id and parent match the SDK operation. Any foreign/interleaved
change disposes the runtime and requires reload. A stale lease is reclaimed only
for a provably dead process on the same host when the target is unchanged or is a
complete same-file append-only extension with the original byte prefix and a
continuous parent chain. This lease is not treated as proof that Pi Web/CLI is absent because those
clients do not yet share its protocol.

Native continuation passes `noTools: "all"` to the SDK: no built-in or extension
model tools are exposed, including filesystem/shell tools. `permissionMode:
"inherit"` is not a permission bridge. Enabling native tools requires an
explicit Desktop permission integration and updated security decision. Native
Pi extensions still execute as trusted local code with the native resource
lifecycle; they are not Desktop plugins and this is not a sandbox claim.
Capability checks recognize this service's owned lease and reclaimable dead
local owners without stealing live, remote, malformed, or uncertain leases.
Native fork reuses the same source ownership gate: an owned idle runtime keeps
its lease, an unowned source is held under a short-lived lease for the snapshot
window, and a live/remote/malformed foreign lease or a changed source refuses
the fork. The child is written as a private mode-0600 non-jsonl staging file in
the parent's session directory (fsync, then a no-clobber hardlink to the final
name); cleanup removes only files whose device/inode and content still match
what this operation created, and unexpected filesystem failures cross the
preload boundary only as a path-free classified error.

## 13. Computer use (CUA) input boundary

Computer use is an opt-in, high-risk capability that injects real user input
into the local Windows desktop. It is disabled by default and every call is
refused with `CAPABILITY_UNAVAILABLE` until the user enables it in Settings.
The feature runs only on Windows; other platforms return `NOT_SUPPORTED`
(`list_windows` may return an empty list).

- **Threat:** prompt injection in workspace content, web pages, or model output
  can direct the agent to click, type, or navigate on the user's desktop,
  reaching applications and data outside the workspace sandbox. **Boundary:**
  inspect-only actions (`screenshot`, `list_windows`, `wait`) are auto-allowed;
  every input action (`move`, `click`, `drag`, `scroll`, `type`, `key`) requires
  the normal host approval card in Agent mode and is denied in Plan/Goal. The
  card shows only an action summary and masked text, never raw typed content.
- **Input injection:** Unicode typing uses `SendInput` with
  `KEYEVENTF_UNICODE`; text is never pasted through the clipboard. The helper
  validates key names against a whitelist. Screenshots are bounded and scaled
  after capture, and all results carry an audit summary; raw typed text is
  excluded from transcripts, permission previews, and audit rows.
- **Workstation lock:** every action is refused with `SCREEN_LOCKED` while the
  input desktop is locked or unavailable.
- **Emergency stop:** the global `CommandOrControl+Alt+Escape` shortcut (enabled
  by default) cancels active and queued actions, terminates the helper process,
  disables computer use in settings until the user re-enables it, and appends a
  system notice to affected session transcripts.
- **Known limitation — UIPI:** the helper runs at the desktop user's normal
  integrity level using standard `SendInput`/`mouse_event`/`keybd_event`.
  Windows User Interface Privilege Isolation silently rejects input aimed at
  elevated (administrator) or otherwise higher-integrity windows, and input
  cannot cross a locked or secure desktop. Do not treat simulated input as proof
  that an elevated dialog was operated. The helper reports the failure when the
  API signals it; a silently ignored input remains a known limitation because
  ordinary-integrity processes cannot drive elevated windows by design.
- **Logging:** helper stderr and application logs never include typed text,
  clipboard data, or screenshot contents.
- **Live screen view and overlay data:** live screen frames are sensitive
  screen content. They are streamed only to the authenticated web-access
  connection that called `live.subscribe`, only when both
  `computerUse.enabled` and `computerUse.liveView` are explicitly enabled
  (`liveView` defaults to `false`), are never broadcast to other clients or
  logged, and stop when the subscription closes or computer use is disabled or
  emergency-stopped. The transparent annotation overlay is click-through,
  non-focusable, always on top, skipped from the taskbar and Alt-Tab, and
  cleared and hidden on emergency stop or shutdown.
