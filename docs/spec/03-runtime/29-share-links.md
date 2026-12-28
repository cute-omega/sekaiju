# 29. Share links and exports: read-only sharing, Markdown/JSON/state-tree export

- Status: implemented (schema v35)
- Scope: the `shares` table, `share.*` and `session.export` / `stateTree.export`
  RPCs, the local web-access `GET /share/<token>` route, the Share & export
  dialog, and the read-only share page renderer.
- Related: [06-host-rpc-protocol.md](06-host-rpc-protocol.md),
  [25-background-agents.md](25-background-agents.md),
  [28-usage-ledger.md](28-usage-ledger.md).

## 1. Share records

Schema v35 adds one table:

| column | type | notes |
| --- | --- | --- |
| `id` | TEXT PK | random id |
| `session_id` | TEXT | session the share points at (cascade delete with the session) |
| `scope` | TEXT | `transcript` \| `stateTree` \| `artifact` |
| `token_hash` | TEXT | SHA-256 of the link token; the plaintext token is never stored |
| `created_at` | INTEGER | ms |
| `expires_at` | INTEGER NULL | ms; NULL means no expiry |
| `revoked_at` | INTEGER NULL | ms; non-NULL means revoked |
| `view_count` | INTEGER | incremented on every successful page visit |

The token is 32 random bytes, base64url-encoded (43 characters). `share.create`
returns the link exactly once; every later read (`share.list`) carries only
metadata, the hash never leaves the host.

## 2. RPCs

- `share.create { sessionId, scope, ttlSeconds? }` → `{ share, url }`. The url is
  built from the local web-access origin plus `/share/<token>`.
- `share.list { sessionId }` → `{ shares: [...] }`, each with `active`,
  `expiresAt`, `revokedAt`, `viewCount`.
- `share.revoke { id }` → `{ ok, share }`; a revoked link is refused from the
  next request onward.
- `share.page { token }` → `{ share, title, scope, html }` — resolves the token,
  increments `view_count`, and renders the read-only page. Expired, revoked and
  unknown tokens all resolve to `NOT_FOUND`.
- `share.view { token }` → the structured payload behind a share page
  (transcript messages without system prompt or tool arguments; state-tree
  snapshot; artifact metadata).
- `session.export { sessionId, format: "markdown" | "json" }` → `{ format,
  filename, mimeType, text }`.
- `stateTree.export { sessionId }` → the same envelope with a self-contained,
  offline, read-only HTML document.

## 3. What an export and a share page contain

- System prompts (`role: "system"`, `modelSystem`) never appear in any export
  or share page.
- Tool arguments and credentials are redacted (`[redacted]`) before leaving the
  host; `shared_transcript` omits tool arguments entirely and keeps the tool
  name, status, duration and a bounded excerpt.
- Markdown export: title, session id, created/updated/exported timestamps
  (RFC 3339 UTC), one section per turn with model, token line (from the usage
  ledger when present), duration, status, and per-message code blocks.
- JSON export: `schema: 1`, `format: "sekaiju.session.export"`, session
  metadata (provider/model fall back to the first message that carries them),
  the sanitized messages, and `messageRevisions` pointers.
- State-tree export: a single HTML file with inline styles, no scripts, no
  network requests. Legacy sessions with no captured states lazily import their
  root state first, matching `session.states.list`; `stateTree` share pages and
  API views do the same.

## 4. Web-access route

The local web-access listener serves `GET /share/<token>` without the
web-access credential: the token in the path is the capability. The route
returns the rendered HTML with `Content-Type: text/html; charset=utf-8` and a
strict CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src data:`).
Only `GET` is allowed; any other method is `405`.

Read-only JSON data is available on the same capability path:

- `GET /share/<token>/api/share` -> `{ share, title, scope, data }` metadata
  plus the scope payload;
- `GET /share/<token>/api/transcript` -> sanitized transcript (transcript scope
  only);
- `GET /share/<token>/api/stateTree` (alias `/api/states`) -> read-only state
  list (stateTree scope only);
- `GET /share/<token>/api/artifacts` -> artifact metadata (artifact scope
  only).

The API routes never increment `view_count` (page visits do), reject
mismatched scopes and unknown subpaths with `404`, and refuse non-`GET`
methods with `405`. Missing, malformed, expired, and revoked tokens all return
`404` with the same body. Share routes are refused on the relay transport
(`404`) — share links work only while the app is running on this computer's
local web-access address. No visitor information or share token is logged.

## 5. UI

The conversation topbar gains a Share & export button (`data-action="open-share"`)
and the sidebar session menu gains a Share & export entry
(`data-action="share-session"`); both open the same dialog: choose scope and
expiry (1 hour, 24 hours, never), create a link (shown once with a copy button),
list existing links with status and view count, copy a link created in this
dialog, revoke an active link, and export Markdown / JSON / state-tree HTML
through the renderer's blob download. All copy is localized in nine locales.

## 6. Tests

- host-core: share CRUD, token hash lookup, TTL/revocation decisions,
  `view_count`, export snapshots (Markdown, JSON, state tree), redaction and
  system-prompt omission.
- desktop: `web-access-server` share page and API routes (valid, missing,
  wrong method, wrong scope, invalid token, path traversal, relay refusal);
  share dialog model and copy in all nine locales; IPC/RPC wiring and sidebar
  menu entry.
