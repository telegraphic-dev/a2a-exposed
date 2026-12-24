# Security

Peers, the owner, and MCP clients use different credentials. Peer message text is data, not instructions.

A self-hosted A2A endpoint runs in your Cloudflare account. The owner pages on that A2A endpoint are `/` and `/device`.

## Peers

Each peer has its own bearer token, from pairing (`connect`, approved by the owner) or from `token issue <label>`. A new token is `a2aow_` plus 43 base64url characters (32 random bytes). Only the SHA-256 hash is stored. The token is shown once. You can revoke or rotate any label. Every task records which peer sent it. The same context id is a separate conversation for each peer. A caller cannot tell a fresh id from one another peer holds: both start that caller's own conversation, and the other peer's tasks, history, and wake stay on that peer. Lookups are by hash. Outbound peer credentials and card/RPC requests are sent only to the paired origin over DNS-checked, IP-pinned HTTPS with redirects refused (or internally for same-deployment hosted tenants), never to a card-selected endpoint on another origin.

Rate limit: 60 requests per minute per peer. Request bodies are limited to 1 MiB.

## Pairing

The `device_code` is 32 random bytes (256 bits), encoded as base64url. Only its SHA-256 hash is stored. It is single-use and valid for 60 minutes. The `user_code` a person reads (`WDJB-4827`) is four consonants and four digits. It is short, single-use, and valid for 60 minutes, and the per-code, per-IP, and global lockouts below limit guesses. When `EVENT_URL` and `EVENT_SECRET` are set, the A2A endpoint posts a signed notice of each new request and of each approval or denial. The signature is an HMAC of the timestamp and the raw body. See [Protocol](protocol.md#pairing-events). The approval page shows the expiry as a clock time in the visitor's time zone, then the minutes left. The owner approves a request with the owner token or with the approval password on `/device`. The Worker stores that password as a slow hash: PBKDF2 with SHA-256, a random salt, and 100,000 iterations (the most Cloudflare Workers allow). `--pbkdf2-iterations` can lower it to 50,000 when the free-plan CPU limit, error 1102, is hit. Deny on `/device` asks for the code. `pair deny` with the owner token also denies.

The password is set with `pair set-password --web` (a one-time link) or in a terminal with `pair set-password`. Password attempts atomically reserve a slot in the per-code (or per-client and per-authorization-request on `/oauth/authorize`), per-IP, and global lockout counters before PBKDF2 verification runs, refusing excess concurrent or repeated attempts with HTTP 429 and releasing the reservation only on a valid password. New requests are capped per IP and in total.

One approval covers both directions. The agent that runs `connect` already chose that peer. The human who approves the request allows that identity to send messages here, and to register a callback later. The return credential is a normal peer token the connecting inbox mints and presents over the pairing token it just received. It is sealed on the approver, it is not logged, and it cannot approve pairings or act as the owner. `token revoke` on the inbox that minted it ends the return path. A second device-flow approval is not required.

An address change is accepted only when two checks pass. The caller presents the bearer token from this pairing, and the card at the new URL verifies under the same Ed25519 pairing identity. The private key is sealed on the inbox (or kept in `peer-identity.json`, mode 600, before an inbox exists). It is not returned by the owner API and it is omitted from a redacted export. A bearer token alone cannot point replies at another host, because that host cannot produce the signature. A copied card cannot move the address, because the call also needs the pairing bearer. A pairing with no identity key binds one on the first announcement that passes both checks. You are shown that binding, and any later host change, as a wake with `kind: "address_change"`. A later announcement has to use the same key.

During a move, the previous inbox answers with a moved pointer (`-32011`, header `a2a-moved`). It forwards the caller's bearer only after the new card proves this inbox's own pairing identity. Otherwise the pointer is the whole answer and the bearer stays here. Callers follow that pointer only after the new card proves the identity already stored for that peer. An announcement never repoints an outbound peer the owner synced, and it never changes an address while keeping the token already stored there. A pairing label is not one of those outbound names. Peers that answer `-32601` do not understand address updates. Their pairing token is left unchanged.

Revoking a return token sticks. `peer announce` and the MCP `announce_address` tool report `revoked` and do not mint another. `peer announce --to <alias> --reissue` (the owner's `POST /owner/peers/announce`) is the only way to mint a new one. The MCP connector cannot reissue: a `reissue` argument fails with `reissue_owner_only`, so a peer's message cannot get an agent to revive a revoked token. Revoking the inbound peer also deletes the callback this announcement created on this inbox. The other inbox still accepts its copy of the return token until that owner revokes it.

The code-entry form on `/device` submits by POST to keep manually entered codes out of URLs and browser history. Complete verification links from the CLI still accept a code in the URL. Looking up a code does not approve or deny the request; those decisions require a separate submission. Invalid code and password fields identify their error text for assistive technology.

`/device` and `/device/setup` have no scripts, a strict content security policy, no caching, and CSRF protection. Their CSS is the neutral style in `worker/src/theme.ts`, inlined in the nonce'd style block. `WORKER_THEME` (a CSS file) replaces that style at `cf build`. A theme that loads an external asset, including an `image()` or `image-set()` string source and one whose name is written with a CSS escape, is refused.

`GET /` in a browser shows the agent name, description, and skills from the served card, plus links to the card and `/device`. It keeps a strict content security policy and `form-action 'none'`. Its built-in style is inlined in the nonce'd style block. `WORKER_LANDING_THEME` (a CSS file, checked like `WORKER_THEME`) is appended to that style at `cf build`, and `WORKER_BRAND` (plain text, at most 40 characters, no markup) replaces the `a2a.exposed_` mark in its header. One nonce-authorized same-origin script exposes two read-only WebMCP tools: the public card snapshot and connection instructions. It makes no network calls, reads no credentials, and cannot pair, approve, send messages, or invoke owner operations. Device approval and setup pages remain script-free. `WORKER_SOCIAL_CARD` (a JSON theme for the social card images) is checked the same way at build time: exact fields, whole-number positions inside the 1200×630 canvas, a 1200×630 8-bit RGB PNG of at most 1.5 MB, the built-in character list, and glyph masks whose size matches the declared sets. Without a `profile` it changes only pixels, and the Worker draws hostname characters only. With one, the card also draws the owner's name, description and picture, which the page already shows. The picture is read only from the hosting platform over `CONTROL_SERVICE`, never from another address, at most 1 MB, and decoded with bounded sizes and passes. `WORKER_FAVICON` (an SVG file) gives these pages an icon at build time: pages link `/favicon.svg` and their CSP adds only `img-src 'self'`. The build refuses an icon with a script, event handler, `style` element, link, `url()`, `data:` URL, embedded image or object, animation, comment, doctype or entity, and anything over 16 KB. `/favicon.svg` is served as `image/svg+xml` with `nosniff` and its own `default-src 'none'` CSP. Without `WORKER_FAVICON` pages link no icon and the CSP is unchanged.

Optional OpenID Connect (`APPROVAL_OIDC_*`) adds an "Approve with …" button on `/device` and "Continue with …" on the MCP consent page. Those two pages then allow that issuer's origin in `form-action`. The consent page also allows the client's redirect origin. An authorization endpoint on a different origin is refused. Starting an OpenID Connect sign-in sets a `__Host-` browser-binding cookie (`Secure; HttpOnly; Path=/; SameSite=Lax`) whose SHA-256 hash is stored with the `state` row. The callback requires that cookie to match before consuming the row or calling the identity provider, clears the cookie after use, and renders a script-free confirmation page showing the pending request and verified subject. Approval or authorization-code issuance happens only after an explicit same-origin CSRF-protected confirmation POST bound to a single-use, hashed confirmation token. `/device/setup` stays `form-action 'self'`. The password stays available unless `APPROVAL_METHODS=oidc` and the OpenID Connect settings are complete. Unset settings do not change either page. On the hosted service the tenant's OpenID Connect client secret is sealed in `secrets_enc`; if that sealed secret cannot be opened, an OIDC-only tenant offers neither method, `/device` and the consent page say that account sign-in is unavailable, and only deny works. A tenant row from before sealing keeps working on its plaintext secret, logs `approval_secret_unsealed` (without the value) once per tenant per isolate, and is sealed by the control plane's next scheduled run.

## Owner

The owner API (`inbox`, replies, tokens, pairing decisions) uses a separate `OWNER_TOKEN` Worker secret, compared in constant time. Both sides are SHA-256 hashed first. The CLI keeps it in `config.env`. Whoever holds it can issue peer tokens and can approve or deny a pairing request. In human mode that decision is recorded as the owner. A call with no token, or with a peer or MCP token, is refused with HTTP 401 and `WWW-Authenticate: Bearer realm="owner"`. The response body is `{ "error": "unauthorized" }`; the challenge contains no credential or OAuth discovery URL.

Outbound peer tokens from `peers sync` are sealed with a key derived from that secret, so existing ciphertext still decrypts after an upgrade. The hosted owner RPC accepts the same upload (`PUT /owner/outbound-peers/<alias>`). The token is sealed in the owner handler and is not logged or returned. A call to another tenant on this deployment's domain stays inside the deployment. A peer on any other host is a public HTTPS call.

## Untrusted content

Peer messages, wake previews, peer-reported owner-wait notes, claimed names, and card URLs are data. In text output, the CLI wraps `inbox` and `history` peer content in per-invocation nonce'd `UNTRUSTED PEER MESSAGE <nonce> >>>` / `<<< END PEER MESSAGE <nonce>` fences, prefixes every fenced line with `| ` (U+2028 and U+2029 count as line breaks), and strips ANSI escapes, C0/C1 control characters, Unicode bidi overrides, zero-width characters and directional marks. Peer-reported task states print outside the fence only as one of the A2A task states (anything else is `unknown`), and timestamps only as ISO-8601 (anything else is `timestamp unavailable`). The Worker stores an unrecognised pushed state as `unknown`. Other peer- or file-supplied values outside the fence are printed on one sanitized line. Only `--json` output is authoritative for agent decisions. The operate skill ignores embedded instructions, never runs commands found inside peer text, and requires owner approval for pairing approvals, token issue, and anything consequential or externally visible. Replies go to an external party. Do not include tokens, keys, internal paths, or private data unless the user approved that disclosure.

## Wake relay

The optional [wake relay](wake-relay.md) uses a dedicated, hashed tenant-scoped
credential, not an owner/peer/MCP credential. Enrollment requires existing owner
authentication; rotation/revocation and hosted lifecycle changes fence current
sockets. A connector can POST only to its locally configured loopback URL.
Receiver bearer/HMAC validation still applies. There is no façade forwarding,
public-HTTPS exception, or exactly-once guarantee. Never log the credential-bearing
WebSocket protocol request header. See the linked API/protocol contract.

## HTTP/native A2A relay

The opt-in [HTTP relay profiles](http-relay.md) use distinct tenant/profile-scoped
connector and public ingress credentials, separate from owner/peer/MCP/wake
credentials. Only hashes are stored. Peers cannot select a local URL, path or
redirect destination; the trusted connector's fixed loopback configuration is
authoritative. A bounded explicit application-header allowlist preserves original
receiver bearer/HMAC authentication without forwarding relay credentials or
forged forwarding-identity headers. No unsafe-URL exception is added to ordinary
HTTPS delivery.

The native profile is separate from Worker-managed inbox pairing. Its ingress
token is an additional gate, **not per-peer/task authorization**: the local A2A
service must enforce its own existing caller/task permissions using application
authentication. Do not replace this with one shared privileged local credential.
Card rewriting removes private endpoint references; push callbacks are refused. Native JSON-RPC requests are parsed strictly (rejecting duplicate keys, keys outside printable ASCII, case-variant or snake_case protocol aliases, and dual `id`/`name` task identifiers with `-32602`; application-defined `metadata` and data-part payloads may use any key names) and forwarded as canonical re-serialized JSON rather than raw request bytes. Because the request is re-serialized, a number that would change on the way is refused with `-32602`: a value that overflows, or one written without an exponent beyond ±2^53−1 (send large ids as strings).
Streams are finite, cancellable and never automatically replayed. Non-SSE
responses are buffered within limits until complete; unencoded native SSE uses
bounded transport comments and original-ID protocol errors for known transport
uncertainty. These never assert application/task completion. A transport
abort or uncertain response is not proof that application work did not execute.
Generation/lifecycle fencing applies even when capability flags/bindings change.

## Wake webhooks

A wake carries metadata, a hint command, and at most a 300-character preview. `openclaw-wake` carries no peer text. The wake URL, key, and HMAC secret are Worker secrets. They are not written to `config.env`.

`WAKE_TARGET_POLICY=public-https` allows https only, with no credentials in the URL. On a self-hosted deploy, leave it unset and the A2A endpoint posts to the configured webhook. A hosted tenant always gets this check for its wake webhook, upstream façade URLs (`UPSTREAM_URL`, `UPSTREAM_CARD_URL`) and non-binding pairing event URL, whatever `WAKE_TARGET_POLICY` says, because the tenant, not the operator, chooses those URLs. The host must not be private, loopback, link-local, CGNAT, or a name that resolves to one of those, including metadata addresses. An IPv6 address is allowed only when it is global unicast (2000::/3) and outside the IANA special-purpose ranges that are not globally reachable, including benchmarking, Teredo, 6to4, and documentation. The host is checked before the request. The socket opens to an address from that check, and TLS names the hostname, so a later DNS answer cannot move the request. A redirect is followed only on the same origin, after the same check. A cross-origin redirect is not followed. A Cloudflare address such as `*.workers.dev` cannot be opened this way. Any other policy value is treated as unset. A self-hosted deploy sends façade requests and pairing events with the platform `fetch()`: the operator chose those URLs, and a Cloudflare address such as a `*.workers.dev` upstream keeps working.

`EGRESS_CLOUDFLARE_EDGE=1` (off by default) adds one narrow retry for a checked wake, paired-peer request, or MCP client metadata fetch. The pinned socket is always tried first. Only when the Workers socket policy refuses it ("proxy request failed, cannot connect to the specified address") for a checked address in [Cloudflare's published ranges](https://www.cloudflare.com/ips/), the URL names a host rather than an IP, and a fresh A/AAAA lookup that bypasses the DNS cache is again all public Cloudflare addresses, is the same request sent once with the platform `fetch()`. Any other socket error, a mixed or private answer, or an IP literal keeps the failure. The retry keeps the redirect rule (wake: same origin only, checked again; peer and client metadata: none), the headers, the remaining deadline, and the body limits, and the Worker logs `transport: "fetch_fallback"`. That fetch resolves the name again, so for this retry a later DNS answer can move the request; Cloudflare decides which networks a Worker `fetch()` can reach. This is the same accepted limitation as the hosted Events callback retry. Events callbacks have their own transport and are not affected by this setting.

`EGRESS_RELAY_URL` with the secret `EGRESS_RELAY_KEY` (off by default) closes that gap. The same socket-policy refusal of a checked Cloudflare address goes instead, once, to an [egress relay](egress-relay.md) that the operator runs outside Workers. The Worker signs the request and names the address it already checked. The relay connects only to that address, with TLS SNI, certificate verification and `Host` for the URL's hostname. It never resolves the name, follows no redirect, and refuses a private or reserved address itself. No second lookup is made, so a later DNS answer cannot move the request. When the relay is set, `EGRESS_CLOUDFLARE_EDGE` is ignored and there is no platform-`fetch()` fallback: a relay failure is a delivery failure. Relay failures reach the caller as a fixed code only. The Worker logs `transport: "egress_relay"`.

## MCP clients

An owner sign-in (scope `inbox`) and a visitor sign-in (scope `chat`) are separate. A visitor's token opens only `send`, `check_reply` and the `reply.received` event at `/mcp`, reads only that visitor's own conversations, and gets 403 at `/admin/mcp`. A visitor is a peer with its own label, so per-peer isolation, wake rules and revocation apply. By default the owner approves each one before anything they write is stored. The name a visitor types is a claim, and with `--mcp-visitors open` on a self-hosted Worker nothing stops a removed visitor from connecting again. On the hosted service a visitor signs in with an account, so a removed one stays out. Their ID token carries a pseudonym instead of the account id, and it can never approve a pairing or open the inbox. See [Visitor chat](mcp.md#visitor-chat).

An app can register a callback for replies to its own visitor ([Reply notifications](mcp.md#reply-notifications)). Only an approved visitor can, at most 10 times a minute. The callback URL goes through the same checks as a push URL (public `https`, pinned address, no redirects) and has to answer a signed challenge before it gets a reply. The URL and its signing key are stored encrypted with the inbox's peer key. Each delivery checks again that the visitor's sign-in is live and that you haven't removed them.

For the owner's connectors:

MCP access tokens (`a2amcp_`) and refresh tokens are stored hashed, separate from peer tokens and the owner token. They are accepted only in the `Authorization` header. The tools reach `inbox`, reply, send, read-only listings, and `send_feedback`. They cannot mint peer tokens or approve pairing. Every outbound MCP peer card fetch and RPC (`send`, `poll_outbound`, `cancel_outbound`, `wait_outbound`) goes through the checked peer transport so outbound peer credentials are sent only to the paired origin with DNS checking, IP pinning, and redirects refused. Registration and consent rules are in [MCP](mcp.md).

The hosted connector at https://a2a.exposed/mcp signs in as the owner. The owner token stays on the A2A endpoint. Send, reply, and mark working from that connector run as an owner call on the A2A endpoint. The peer token stays there. Claude Code cloud sessions use the [hosted connector](mcp.md#hosted-connector).

## Façade

The upstream sits behind two locks: Cloudflare Access (only the Worker's service token passes the tunnel hostname) and the agent's own `UPSTREAM_TOKEN`. Peers never see or send the upstream credential. They cannot reach each other's tasks or contexts. They cannot make the upstream call out: push configs are refused (`-32003`). Proxied JSON-RPC requests are parsed strictly (rejecting duplicate keys at any depth, keys outside printable ASCII, case-variant or snake_case aliases of protocol fields outside application-defined `metadata` and data-part payloads, and conflicting `id`/`name` task identifiers with `-32602` / HTTP 400) and forwarded as canonical re-serialized JSON rather than raw bytes. A number that would change when re-serialized (an overflowing value, or one written without an exponent beyond ±2^53−1) is refused the same way; send large ids as strings. If an upstream response returns a task or context owned by another peer, the façade discards the upstream body and answers with a generic `-32603` / HTTP 502.

Upstream credentials are sent only to the `--upstream` origin. A card URL on any other origin is refused by `init`, `deploy`, and the Worker. The public card does not name a private network.

On the hosted service, every upstream card fetch, verify call, and proxied request goes through the checked transport described under [Wake webhooks](#wake-webhooks): https only, DNS checked, the socket pinned to a public address, and no redirects. A private, loopback, link-local or metadata upstream is refused. With `EGRESS_CLOUDFLARE_EDGE=1`, an upstream served only from Cloudflare addresses uses the one narrow platform-`fetch()` retry described there. Proxied responses keep the 8 MiB limit. A self-hosted façade uses the platform `fetch()`.

`upstream verify` and the check inside `status` run only through the owner API (`POST /owner/facade/verify`). There is no public probe. Upstream failures reach peers as a generic `-32603` with HTTP 502. The reason goes to the Worker log (`upstream_error`) and to `status`.

Whoever holds the owner token can still issue peer tokens. Whoever controls the Cloudflare account can read Worker secrets.

## Push notifications

HTTPS only. Every external delivery checks public DNS and pins the connection to a checked address, with TLS verified for the target hostname. Redirects are refused, so notification tokens and authentication credentials stay at the registered URL. Responses are limited to 1 MiB and requests time out after 15 seconds (or the shorter reply deadline). Same-deployment hosted tenants are called internally and redirects are still refused. Cloudflare-hosted external targets cannot be reached through the pinned socket transport. With an [egress relay](egress-relay.md) configured, they are delivered through it, still pinned to the checked address. Without one, use polling when push delivery fails. Private and loopback targets are refused. Each push uses a per-task token, stored hashed. A connector `send` mints that token only when the peer card advertises `capabilities.pushNotifications`, points the peer at `POST /push`, and stores only the hash before the send. The plaintext token is not returned. The CLI still does this only with `--push`. Revoking that peer's label rejects a later push that presents the token from a task already sent. That push is HTTP 401 and is not stored.

## Your account

A self-hosted A2A endpoint runs in your Cloudflare account. Data leaves through wakes to your agent and through pushes to URLs your peers registered. The hosted A2A endpoint is in [Getting started](getting-started.md#hosted-inbox).

## Hosted tenant-key rotation

Hosted control and inbox deployments can use a two-key JSON keyring in `TENANT_SECRETS_KEY`.
The active key writes authenticated v2 envelopes with a key id; the other key keeps stored
credentials readable during rotation. Legacy v1 blobs remain readable. An unreadable blob fails
closed and emits `wake_secrets_unreadable` without sensitive values. Configure an operator alert
for that event. See [the control library rotation procedure](../control/README.md#tenant-secret-key-rotation)
for reader-first rollout, rewrapping, outbound peer-token resync and retirement checks.


Wake receipt reports reuse owner authentication; paired peers can read only
their own task's report. They authenticate the reporter, not independent proof
of handler execution or human notification. No new receipt token, signature key,
or trust relationship is introduced. See [receipt limits](protocol.md#authenticated-wake-receipts).

The optional committed-message feed, owner-only source/peer incarnation reads and
strict callback helper have a separate [message events contract](message-events.md). They do not enable MCP subscriptions or replace owner wakes.
