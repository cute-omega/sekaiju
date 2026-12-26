# PI-Desktop Web Access Relay

Optional Cloudflare Worker relay for accessing a PI-Desktop session state tree
from another network when direct LAN access or P2P is unavailable.

The Worker serves the same static page as `apps/desktop/resources/web-access`
and forwards framed requests to a host tunnel that PI-Desktop opens outbound.
Relayed requests run on the host through the same authenticated state-tree
handler as LAN HTTP, so the LAN access token is still required.

## Routes and limits

- `GET /health` returns `{ ok: true, service: "web-access-relay", version: 1 }`.
- `GET /`, `/index.html`, `/app.js`, `/app.css` serve the shared static client.
- `POST /pair` with `{ "code": "ABCD-2345" }` exchanges a one-time pairing code
  for `{ clientToken, room }`.
- `WS /ws?role=host&room=<room>&token=<deviceToken>` is opened by PI-Desktop.
- `WS /ws?role=client&room=<room>&token=<clientToken>` is opened by a paired
  browser. A `Authorization: Bearer` header with the same token is also
  accepted.

One room allows one host and at most 8 clients. Frames are capped at 256 KiB
and 50 frames per second per client; an offending peer is disconnected. Room
pairing codes are 8-character Crockford Base32 (40 random bits), single-use,
valid for 10 minutes, and failed pairing attempts are rate-limited (5 failures
per minute per client address, then `429`). Host disconnect closes all clients
with a `host_disconnected` event and invalidates issued client tokens. The host
can regenerate a pairing code or revoke clients (which disconnects them and
issues a fresh code).

The Worker keeps only room binding, pairing-code, and issued-token state in
Durable Object storage. It does not log frame contents, request URLs, pairing
codes, or tokens.

## Files

- `src/core.ts`: pure `RelayHub` room state machine shared with Node tests.
- `src/index.js`: Worker fetch entry and the `RelayDurableObject` class; only
  routes requests, upgrades WebSockets, and delegates to `RelayHub`.
- `src/generated/static.js`: generated copy of the shared web client.
- `scripts/sync-static.mjs`: regenerates/checks the static bundle.
- `wrangler.toml`: Worker entry, Durable Object binding, and migration.

## Sync the shared web client

The Worker serves the exact same HTML/JS/CSS as the Electron web access
listener. After changing files in `apps/desktop/resources/web-access`, run:

```sh
cd workers/web-access-relay
node scripts/sync-static.mjs
node scripts/sync-static.mjs --check
```

`--check` fails if `src/generated/static.js` is stale. The desktop test suite
also compares the generated copy against the source files.

## Local development

No Cloudflare account is needed for local testing. `wrangler dev` runs the
Worker and Durable Object locally:

```sh
cd workers/web-access-relay
npx wrangler dev
```

Set the PI-Desktop setting **Web access → Relay URL** to
`http://127.0.0.1:8787` (plain `http`/`ws` relay URLs are only accepted for
loopback development). Enable web access, then open the pairing code shown in
Settings and enter it on `http://127.0.0.1:8787/` in another browser.

Node tests do not require Wrangler or Cloudflare:

```sh
# from the repository root
node --test \
  apps/desktop/test/web-access-relay.test.mjs \
  apps/desktop/test/web-access-tunnel.test.mjs \
  apps/desktop/test/web-access-worker.test.mjs \
  apps/desktop/test/web-access-client-transport.test.mjs

# or run all web access tests (including Stage 8a) from apps/desktop
cd apps/desktop
node --test test/web-access*.test.mjs
```

The Node relay helper in `apps/desktop/test/helpers/web-access-relay-node.mjs`
drives the same `RelayHub` module over `ws` and `node:http`.

## Deploy to your own Cloudflare account

The repository contains no account id, API token, or other deployment secret.
Use your own account:

```sh
cd workers/web-access-relay
npx wrangler login
npx wrangler deploy
```

Or provide `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` in your shell.
`wrangler deploy` creates the Durable Object namespace from `wrangler.toml`
(`RELAY` binding, `RelayDurableObject`, migration tag `v1` with
`new_sqlite_classes`). Note the deployed `https://<name>.<subdomain>.workers.dev`
URL (or attach your own custom domain).

Then in PI-Desktop **Settings → General → Web access**:

1. Enable web access.
2. Fill **Relay URL** with the deployed `https://…` address and save.
3. Wait for **Relay status** to show connected.
4. On a phone or another network, open the relay URL, enter the 8-character
   pairing code shown in Settings, and pair.
5. Use **Regenerate code** or **Revoke all clients** from Settings whenever a
   device should lose access. Disabling web access closes the LAN listener, the
   outbound relay tunnel, and its room.

Remote relay URLs must use `https://` or `wss://`. Relay WebSockets put tokens
in the documented query parameters; keep the Worker URL and pairing code
private, and rotate/re-pair if a link leaks.

## Frame protocol

All frames are JSON with `v: 1`:

```json
{ "v": 1, "id": 1, "type": "req", "method": "GET", "path": "/api/sessions", "headers": { "Authorization": "Bearer …" } }
{ "v": 1, "id": 1, "type": "res", "status": 200, "body": { "sessions": [] } }
{ "v": 1, "id": 1, "type": "err", "status": 409, "error": "…", "code": "STATE_CONFLICT", "conflict": { } }
{ "v": 1, "id": 0, "type": "event", "event": "pairing_code", "code": "ABCD2345", "expiresAt": 0 }
```

Event names: `pairing_code` and `revoke_client`/`revoke_clients` (host to
relay), `client_joined` and `client_left` (relay to host), `grant` (host to a
joined client carrying the LAN access token and configured STUN list),
`host_disconnected` and `revoked` (relay to clients). Browser request/response
ids auto-increment; the relay adds an internal `clientId` while forwarding to
the host and strips it on responses. Host-to-client `live.frame` and
`live.annotate` events must name an active paired `clientId`; the room core
forwards them only to that client and strips the id. Live frames are sensitive
screen content, so they are delivered only to the connection that subscribed
on the host side.

### P2P signaling (Stage 8c)

The same relay room also carries opaque WebRTC signaling frames:

```json
{ "v": 1, "id": 0, "type": "signal", "signal": { "kind": "offer", "description": { "type": "offer", "sdp": "v=0…" } } }
{ "v": 1, "id": 0, "type": "signal", "clientId": "…", "signal": { "kind": "answer", "description": { "type": "answer", "sdp": "v=0…" } } }
```

- Only the host and an actively paired client can exchange `signal` frames.
  Client→host frames get the authenticated `clientId` attached by the room
  core; host→client frames must name an active paired `clientId` or are
  dropped.
- Each signal frame is limited to 16 KiB (a client over the limit is
  disconnected with `1009`), counts toward the existing per-client frame rate
  limit, and is never logged.
- After a client is revoked or disconnects, its signals are rejected (and its
  relay token can no longer open a socket).
- Signals are only for negotiating the direct WebRTC DataChannel. Once open,
  request/response frames travel directly between browser and Electron main
  over the DTLS-encrypted channel using the same `{v: 1, id, type: "req" |
  "res" | "err"}` shapes and the same host bearer token; the relay stays open
  for signaling and as the fallback data path when P2P fails or drops.
- The host allows at most 8 concurrent P2P connections and one per paired
  client id. `stunUrls` is configurable (empty means host candidates only);
  there is no TURN, so symmetric NAT paths degrade to relay.
