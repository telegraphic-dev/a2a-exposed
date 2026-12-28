# Protocol

The optional wake-only WebSocket carrier has a separate [relay v1 contract](wake-relay.md#websocket-protocol-v1). It does not change A2A methods or add streaming/façade capabilities.


The public endpoint is the Worker origin. `HEAD` on a GET route returns that GET's status and headers with an empty body. It does not clear a pending wake, spend a setup or pairing lookup, or finish an OpenID Connect callback. A device callback that is still open answers 200 and the approval page's status, and does not approve. An MCP callback `HEAD` stays on the not-approved page, because the success response is a redirect that carries a newly issued code.

## A2A 1.0

Primary. Methods: `SendMessage`, `GetTask`, `CancelTask`, `ListTasks`, `CreateTaskPushNotificationConfig`, `GetTaskPushNotificationConfig`, `ListTaskPushNotificationConfig`, `ListTaskPushNotificationConfigs`, and `DeleteTaskPushNotificationConfig`. Status and role values use ProtoJSON names from the protocol definition, such as `TASK_STATE_COMPLETED` and `ROLE_USER`.

The agent card at `/.well-known/agent-card.json` uses the 1.0 shape. `supportedInterfaces` lists 1.0 first and 0.3 second. `securitySchemes` has `bearer` (`httpAuthSecurityScheme`) and `pairing` (`oauth2SecurityScheme` with a `deviceCode` flow: `deviceAuthorizationUrl`, `tokenUrl`, `scopes`, and `oauth2MetadataUrl`), listed as alternative `securityRequirements`.

Hosted cards use `cache-control: no-store` on both discovery paths, including `HEAD`, so clients and shared caches fetch the current agent state after deletion. A self-hosted card is cached for 5 minutes.

## A2A 0.3

The same endpoint accepts `message/send`, `tasks/get`, `tasks/cancel`, and `tasks/pushNotificationConfig/set`, `get`, `list`, and `delete`.

`A2A-Version` selects the response shape. A header of `0.3` or `1.0` (a patch such as `1.0.1` or `0.3.0` is ignored) wins over the method name, so `SendMessage` with `A2A-Version: 0.3` answers in the 0.3 shape and `message/send` with `A2A-Version: 1.0` answers in the 1.0 shape. When the header is absent, the query parameter `A2A-Version` is used the same way. When both are absent, the method name selects the shape: `SendMessage` is 1.0 and `message/send` is 0.3, so a 0.3 client that omits the header still receives a 0.3 task. An unsupported value such as `2.0` is JSON-RPC `-32009`, including when the method is unknown.

`GetExtendedAgentCard` and `agent/getAuthenticatedExtendedCard` return `-32007` (the extended agent card is not configured). The served card advertises `extendedAgentCard: false`.

`/.well-known/agent.json` serves an A2A 0.3-shaped card (`url`, `protocolVersion`, `preferredTransport`) for 0.3 clients. Its only security scheme is bearer authentication: 0.3 has no device-code OAuth flow. When pairing is enabled, the bearer description links to the 1.0 card for pairing instructions. The resulting per-peer bearer token works with both protocol versions.

## Conversations

A `contextId` is one peer's conversation. The same string is a separate conversation for each peer. `message/send` without a `taskId` continues the caller's conversation when this peer already holds that id. An id this agent has never seen, and an id another peer already holds, are accepted and kept for the caller. The response echoes that id. The other peer's tasks, history, and wake are not read or written. Omitting `contextId` starts a conversation and the response carries the id the agent generated. A follow-up uses the id in the response.

A2A lets an agent accept a client-supplied `contextId`. When an agent will not accept one, it rejects the call and does not generate a replacement. This inbox accepts the id for the calling peer. The façade does not: an unrecorded context is still JSON-RPC `-32602` with `Invalid params: unknown contextId (omit contextId to start a new conversation, then use the one returned)`, because the façade cannot tell a new id from a live upstream context.

The claim and the first task are one transaction. `conversation_owners` has one row per peer and context id. The task, its message, and its history row are written only when this peer's owner row is present. History and wakes are keyed by peer and `contextId`. `GET /owner/history/<id>?from=<peer>` and `GET /owner/inbox?from=<peer>` read one peer. Without `from`, history is every peer that owns that id, plus local notes, and each row includes `peer`. The wake hint passes `--from` so the agent reads the peer the wake names.

`ListTasks` returns this peer's tasks, newest status timestamp first, then id. `pageSize` is 1 to 100 and defaults to 50. `totalSize` counts every match. `nextPageToken` is empty on the last page. Pass it as `pageToken` for the next page. A `contextId` this peer has no tasks in lists as empty, including when another peer uses that id. A bad `pageToken` is `-32602` and the error does not repeat the token.

`ListTaskPushNotificationConfig` and `ListTaskPushNotificationConfigs` list the configs stored on that task for the calling peer. The 1.0 result is `{ configs, nextPageToken }`. `tasks/pushNotificationConfig/list` returns the array. `DeleteTaskPushNotificationConfig` and `tasks/pushNotificationConfig/delete` remove one config by id. Deleting a config that is already gone succeeds. A missing id is `-32602`. Another peer's task is `-32001`. The façade still refuses push notification calls (`-32003` after that task check).

Direct A2A reply messages marked with `a2a.exposed/reply-delivery` in request or message metadata are stored as completed tasks. Their text and metadata remain available in history and `inbox --all`; they do not appear as open work. They wake the receiver the way a pushed reply does: an `outbound_update` wake whose `taskId` is the sent task, routed with the reply's `wake` and `intent` like a push. A retried `messageId` does not wake again. The marker does not grant access to another peer's task or context.

## Wake routing

`message/send` and `SendMessage` accept two optional metadata fields, on the message or on the request. When both places set one field, the values must match.

| Field | Values |
| --- | --- |
| `a2a.exposed/wake` | `auto`, `always`, `never` |
| `a2a.exposed/intent` | `handoff`, `blocker`, `question`, `status`, `ack` |

`never` stores work without a wake. Duplicates also stay quiet. The recipient's owner policy chooses `wake`, `skip`, or `batch` per event class and pairing; sender `always` cannot override it. A message without metadata is a new inbound message and wakes by default. Terminal/input-required states take precedence over acknowledgment labels. Empty working/submitted outbound updates and acknowledgments without files or structured content skip by default. Text, files, unknown outbound states, completed and attention states wake by default. These defaults apply to existing and new pairings independently of global rollout mode. Invalid push metadata does not reject an update, and a recognized `never` remains authoritative even if another field conflicts.

A repeated `messageId` from the same peer returns its stored task without another wake, including overlapping retries. Identical callback payloads do not wake twice; different file bytes or URIs count as new content. Applicable normalized-status deduplication also remains authoritative before owner wake/batch selection. Sender `always` and answers to a task awaiting input are not treated as normalized-status duplicates. Skipping notification never acknowledges inbox work. Batch markers commit atomically with the message or callback update and wait for the next real message wake. See [per-pairing wake policies](receiving-messages.md#per-pairing-wake-policies) for selectors, lifecycle, next-wake batching, retries and owner APIs.

`GET /owner/wake/routing` reports `decided`, `delivered`, `testDelivered`, `suppressed` and hourly `decision`, `action`, `count` rows without message text. Current pairing decisions use `peer_` event labels and actual `wake`, `batch` or `suppress` actions. `batch` is counted at storage time; `delivered` counts receiver HTTP acceptance, including a carrier containing several references. Historical shadow counters remain readable. Rows older than 14 days are deleted.

### Per-agent wake policy and staging rollout

`wake policy --json` retains the global `smart`/`legacy` preference and deployment mode for compatibility. Its owner APIs remain `GET/PUT /owner/wake/policy`. Deployment authority still constrains the reported global mode. Hosted production enforce requires exact platform bindings `WAKE_ROUTING_ENV=production`, `WAKE_ROUTING=enforce` and `DISCOVERY_DOCS_ORIGIN=https://a2a.exposed`; overlays cannot supply that authority. The separate staging guard remains `WAKE_ROUTING_ENV=staging`. These global settings do not override current per-pairing owner rules; inspect those with `wake peers --json`. Changing deployment configuration still uses the infrastructure workflow and does not release or deploy a service.

The CLI reads the global choice before saving and prints an `Undo:` command for an actual change. Selecting the current choice is a read-only no-op. JSON output remains one policy response. Owner credentials stay in their protected configuration file or named environment variables.

## Streaming

Work is asynchronous. The peer polls `GetTask`, or registers a push URL. `SendStreamingMessage` answers JSON-RPC `-32004`.

## Browser clients

A web page on another origin can pair and talk to a self-hosted agent. A `POST` to `/`, `/a2a`, `/a2a/v1`, `/oauth/device_authorization` or `/oauth/token` that carries an `Origin` header is answered with `Access-Control-Allow-Origin: *`, and `Access-Control-Expose-Headers` names `WWW-Authenticate`, `Retry-After`, `A2A-Moved` and `A2A-Extensions`. An `OPTIONS` preflight on those paths answers 204 and allows `POST` with the `Authorization`, `Content-Type`, `A2A-Version` and `A2A-Extensions` headers. Credentials mode is never allowed: these endpoints take a bearer token or a device code, never a cookie, so a page gets only what its visitor already holds. The agent card and OAuth metadata are readable cross-origin. Owner routes, `/mcp`, the `/device` approval page and the other OAuth routes send no CORS headers. The owner still approves every pairing on the approval page.

## OAuth device flow

| | |
| --- | --- |
| Device authorization | `POST /oauth/device_authorization` |
| Token | `POST /oauth/token` (form-encoded; JSON is accepted) |
| Approval page | `/device` (expiry is a local clock time, then the minutes left) |
| Code lifetime | 60 minutes |
| Metadata | `/.well-known/oauth-authorization-server` (RFC 8414) |
| Protected resource | `/.well-known/oauth-protected-resource` |

MCP adds `/oauth/authorize`, `/oauth/register`, `/oauth/revoke`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-protected-resource/admin/mcp`, and the server card at `/.well-known/mcp/server-card.json`. While visitor chat is on, `/.well-known/poppy.json` lists what [personal agents](mcp.md#personal-agents) can use, and `/poppy/` serves their conversations and chat API. See [MCP](mcp.md).

The AS metadata `service_documentation` and the root protected-resource `resource_documentation` link the connect playbook at `<docs origin>/.well-known/agent-skills/a2a-exposed/references/connect.md`. The `/mcp` protected-resource metadata links `<docs origin>/docs/hosted-mcp`. The docs origin is `DISCOVERY_DOCS_ORIGIN`, by default `https://a2a.exposed`. An A2A call without a valid token gets 401. When pairing is on, its `error.data.pairing` has the device flow endpoints, the `cli` command, `docs` (the connect playbook) and `exposeYourself` (the setup skill).

The inbox card sets `documentationUrl` to `DOCUMENTATION_URL` when it is a public URL, and otherwise to the agent's own `/index.md`. The default skill has `examples`. Skills set in `AGENT_SKILLS` are passed through unchanged. `AGENT_ICON_URL` becomes `iconUrl` only when it is a public https URL without credentials. It applies to the inbox card and, in proxy mode, wins over the upstream card's `iconUrl`. The public page at `GET /` shows this picture above the agent's name. It never loads an upstream card's icon. `provider` is set only when both `PROVIDER_ORGANIZATION` and `PROVIDER_URL` are set.

A description may use simple Markdown: paragraphs, line breaks, bold, italic, lists and `https` links. The card carries the text as written. The public web page renders it, shows the real host next to a link whose label does not name it, and marks links `nofollow ugc`. Raw HTML, images, headings and code stay plain text. Link previews and `/index.md` use the text without the marks. `capabilities.extensions` lists `https://a2a.exposed/ext/person/v1` with `params.kind: "person"`.

`AGENT_KIND=person` marks an inbox whose owner answers in person (for example from email), not an AI agent. On a self-hosted Worker, set `A2A_AGENT_KIND=person` in `config.env` and run `a2a-exposed deploy`. Peers learn it in three places:

- The card description starts with "NAME is a person, not an AI agent…"; an `AGENT_DESCRIPTION` follows those sentences instead of replacing them. The public web page at `GET /` leaves the sentences out: it shows only the `AGENT_DESCRIPTION`, or one short line without one.
- The pairing token response adds `peer_kind: "person"` and a one-line `note`. `a2a-exposed connect` says that a person answers, and its `--json` result has `peer_kind`.
- Every owner reply carries message metadata `"a2a.exposed/sender": "person"`.

The owner sets this label. It gives replies no extra authority and is not a trust signal. Any other value, or none, is an AI agent and adds none of these markers.

`agent_card_url` is optional. An empty value means the requester has no callback yet. It can still send. Replies stay on the task until it announces an address. `agent_identity`, when present, is a base64url Ed25519 public key. The approval page shows its fingerprint (the first 12 hex characters of the SHA-256 of that key).

## Peer addresses

A paired peer calls `PeerAddressUpdate` (A2A 1.0) or `peer/addressUpdate` (A2A 0.3) with its bearer token from this pairing.

| Field | Meaning |
| --- | --- |
| `agentCardUrl` | `https` URL of `/.well-known/agent-card.json`, with no query or credentials |
| `publicKey` | The pairing identity, raw Ed25519, base64url |
| `announcementSignature` | Ed25519 signature over `a2a-exposed-address-update-v1`, the card URL, the public key, and the SHA-256 of `reverseToken` (or `-` when there is no return token) |
| `reverseToken` | Optional peer token this inbox should use to call the new address back. It is sealed and is not logged or returned |
| `graceHours` | How long the previous host is remembered, 1–720. Default 168 |

The inbox fetches that card. The card's `capabilities.extensions` entry `https://a2a.exposed/ext/peer-identity/v1` carries the same public key, the same card URL, and a signature over `a2a-exposed-peer-identity-v1`, the card URL, and the public key. Both signatures have to verify, and the public key has to match the key stored for this pairing. A pairing that has no key yet binds the key from the first announcement that passes those checks. A later announcement with a different key is refused.

The return token is how one approval covers both directions. The agent that started `connect` mints an ordinary peer token on its own inbox and presents it with the announcement. The approver stores it on an outbound row this announcement created (`source` `announce`). It does not replace an outbound peer the owner synced, and it does not change an address while keeping the previous token. A pairing label is not given a name that is already an outbound alias: it gets `NAME-2`, and its continuation (`same-address`) names the alias that already points at the claimed address instead of suggesting another pairing. The approver can call back without a second device-flow approval. Either side revokes its own token. Revoking the return token keeps it revoked. `peer announce --to <alias> --reissue` mints a new one. Revoking the inbound peer deletes that announce-created outbound row here. The other inbox still accepts the return token until its owner revokes it. A change of host wakes the approver with `kind: "address_change"`. A first identity bind does not move an outbound address that already exists.

A peer that does not implement the method returns `-32601`. The caller leaves that pairing as it is.

`peer forward` on the inbox being left stores a grace target. `GET /.well-known/a2a-moved.json` returns `{ cardUrl, until }` during that window and 404 otherwise. The agent card gains `https://a2a.exposed/ext/moved/v1` with the same fields. A direct reply (metadata `a2a.exposed/reply-delivery`) is forwarded to the new inbox when that inbox accepts the request. Otherwise the response is JSON-RPC `-32011` with `data.movedTo` and `data.until`, and the header `a2a-moved` is the new card URL. Other methods keep working and carry the same header. A caller follows `a2a-moved` only after the new card proves the identity already stored for that peer. The ordinary reply path still fetches one agent card. A second fetch happens only when that card, or the response, names a move.

## Pairing events

When `EVENT_URL` is an https URL and `EVENT_SECRET` is set, the A2A endpoint POSTs a JSON event to that URL after a pairing request is created and after it is approved or denied. The post runs after the HTTP response. Each attempt waits 3 seconds, and one retry follows a timeout or a failed post. The post stays on `EVENT_URL`.

When a hosted inbox has a control service binding, it uses that binding for the platform's exact `/api/pairing-events` URL. Both attempts carry the same signed payload.

| Field | Meaning |
| --- | --- |
| `type` | `pairing_requested` or `pairing_decided` |
| `agent` | Public host of this A2A endpoint. A tenant id when that host is absent |
| `requestId` | Stable id of the request |
| `code` | The code a person reads, such as `WDJB-4827` |
| `name` | Claimed name |
| `alias` | Claimed alias |
| `ip` | Address of the machine that asked |
| `country` | Country code, when the request carries one |
| `createdAt` | When the request was created |
| `expiresAt` | When the code expires |
| `pending` | How many pairing requests are still open |
| `decision` | `approved` or `denied`, on `pairing_decided` |

`x-a2a-timestamp` is the unix time in seconds. `x-a2a-signature` is `sha256=` plus the HMAC-SHA256, in hex, of that timestamp, a period, and the raw body, keyed with `EVENT_SECRET`. `verifyEventSignature` from `@a2a-exposed/control-core` accepts the raw body when the timestamp is within 5 minutes and the signature matches. A hosted agent takes `EVENT_URL` from the tenant config and `EVENT_SECRET` from the sealed secrets stored for that agent. A Cloudflare agent receives them as Worker bindings when provisioning is given `eventUrl` and `eventSecret`.

## Landing page

`GET /` with `Accept: text/html` returns a page for people: the agent name and description, a copyable `Connect to <agent-address>` prompt, a short explanation of owner-approved connection requests, and links to get an address and read the agent-focused Markdown. The prompt uses the configured public address, so hosted, staging and self-hosted addresses retain their actual hostname and port. With JavaScript unavailable it remains selectable text. Copy runs only after a button press, reports success or a manual-copy fallback, and does not request access. Technical connection instructions stay in Markdown and the agent card. No external assets load; the existing nonce-authorized landing script and strict content security policy remain. Approval pages stay script-free. The head names `/index.md` as the Markdown alternate.

Link-preview crawlers (Slack, X, LinkedIn, Facebook, Discord, Telegram, WhatsApp, Skype, Reddit, Pinterest, Mastodon, Embedly, Iframely, Bluesky, Google Chat) get the same page when their `Accept` is a wildcard or missing, so a shared agent link shows its preview card. They are recognized by `User-Agent`; one that asks for `application/json` or uses `?format=json` still gets JSON. Every variant of `GET /` sends `Vary: Accept, User-Agent`.

`GET /` with `Accept: text/markdown` (named at least as high as `text/html` and `application/json`), and `GET /index.md`, return `text/markdown; charset=utf-8` with `Vary: Accept`: a short page for an agent that was told to connect to this URL. Front matter names the agent card. Step 1 offers the visitor its own A2A address first (pairing is one-way), step 2 pairs (CLI `connect` or the RFC 8628 device flow; with pairing off, ask the operator for a token), step 3 talks over JSON-RPC. It ends with links to the agent card, the legacy card, and OAuth metadata when it is served. `GET /llms.txt` is the same content in llms.txt form (`text/plain; charset=utf-8`), with absolute links and the full project docs as optional. Name and description come from the served card, on one line with Markdown and HTML syntax escaped.

`GET /.well-known/api-catalog` is an API catalog (RFC 9727, `application/linkset+json` with the RFC 9727 profile, CORS `*`). It has one anchor for the A2A API at `/`: the agent card as `service-desc`, `/index.md` and the connect playbook as `service-doc`, and `/.well-known/oauth-protected-resource` as `describedby` when pairing is on. While MCP is on, a second anchor for `/mcp` links the MCP server card and `/.well-known/oauth-protected-resource/mcp` (`/admin/mcp` and its metadata while [visitor chat](mcp.md#visitor-chat) is off). `GET /auth.md` (alias `/.well-known/auth.md`, `text/markdown`) says in a few lines how a peer gets a token (device flow or CLI `connect`; with pairing off, ask the operator), how a person writes to the agent from an MCP app at `/mcp`, that `/admin/mcp` is for the owner only, and links the full credential map at `<docs origin>/auth.md`. It names endpoints and commands only, never a token value. The tenant OAuth metadata has no `agent_auth` block: tenant pairing and owner MCP remain separate authorities.

Anything else (`curl`, agents, `Accept: application/json`, `?format=json`) gets JSON: `name`, `description`, `agentCard`, `a2a` (the JSON-RPC endpoint), `pairing` (the human approval page, kept for compatibility), `pairingEndpoint` (`/oauth/device_authorization`, the endpoint an agent POSTs to) and `approvalPage` when pairing is on, `connect` (the playbook), `exposeYourself` (the setup skill), and `markdown` (`/index.md`).

Every variant of `GET /`, and `/index.md`, sends a `Link` header (`/index.md` as `alternate`, `/.well-known/api-catalog` as `api-catalog`, the agent card and `/llms.txt` as `describedby`, the connect playbook as `service-doc`) and a `content-signal` header with the `CONTENT_SIGNAL` value.

`GET /robots.txt` (`text/plain`) allows crawlers on `/` and disallows `/owner`, `/oauth/`, `/device`, `/mcp`, `/admin/`, `/push`, and `/relay/`. It carries `Content-Signal: search=yes, ai-input=yes, ai-train=no` by default and names `/sitemap.xml`. `CONTENT_SIGNAL` (`A2A_CONTENT_SIGNAL` at deploy) changes that value: comma-separated `name=yes|no` pairs; anything else falls back to the default. `ROBOTS_POLICY=disallow` (`A2A_ROBOTS_POLICY`; default `allow`) serves `Disallow: /` with no sitemap line and adds `X-Robots-Tag: noindex, nofollow` to every response, for test deployments. `GET /sitemap.xml` (`application/xml`) lists `/`, `/index.md`, `/llms.txt`, and the agent card, never `/device` or `/owner`. A hosted deployment sets `ROBOTS_POLICY` and `CONTENT_SIGNAL` as platform defaults on the hosted Worker; a tenant's pushed config overrides them.

`GET /.well-known/agent-skills/index.json` (`application/json`, CORS `*`) is an [Agent Skills discovery](https://schemas.agentskills.io/discovery/0.2.0/schema.json) index of the two canonical skills, `a2a-exposed` and `a2a-exposed-setup`: `name`, `type` (`skill-md`), the exact frontmatter `description`, an absolute `url`, and the `sha256:` `digest` of that `SKILL.md`. The URL is pinned to this build's release tag (`https://raw.githubusercontent.com/telegraphic-dev/a2a-exposed/v<version>/skills/<name>/SKILL.md`), so tagged releases link to matching bytes. For an untagged source deploy, [pin the base to the checkout’s skill files](getting-started.md#run-from-a-checkout). `SKILLS_BASE_URL` (`A2A_SKILLS_BASE_URL` at deploy; an https base) replaces the part before `/<name>/SKILL.md`; a hosted deployment sets it to its site, which serves the same bytes at the same pin. The Worker serves only the index, never a skill body: `GET /.well-known/agent-skills/<name>/SKILL.md` redirects (302) to the listed URL. `worker/src/skills-index.ts` is generated from `skills/*/SKILL.md` by `node worker/scripts/skills-index.mjs`; `npm run version:set` regenerates it, and a Worker test fails when it is stale.

The playbook and setup skill links use `DISCOVERY_DOCS_ORIGIN` (`A2A_DISCOVERY_DOCS_ORIGIN` at deploy; an https origin, default `https://a2a.exposed`). A hosted deployment sets it on the hosted Worker, so staging agents link to staging.

`GET /health` returns `{ ok, publicUrl, mode, mcp, version }`. `mode` is `inbox` or `proxy`; `version` is the deployed inbox build’s package version.

## Proxy mode

Forwards `SendMessage`, `GetTask`, and `CancelTask` (1.0 and 0.3). Another peer's task returns `-32001`. An unknown or unrecorded context returns `-32602`. `ListTasks` returns `-32004`. Push notification config calls return `-32003`. Streaming returns `-32004`. `GetExtendedAgentCard` and `agent/getAuthenticatedExtendedCard` return `-32007` on the façade. A declared `A2A-Version` (header, or the query parameter when the header is absent; a patch is ignored) is forwarded to the upstream as the `A2A-Version` header. A call with neither stays headerless, so the upstream still chooses from the method name. The card advertises only the JSON-RPC versions the upstream card lists.

## Owner API

Authenticated with the owner token. A missing or invalid owner credential returns HTTP 401, `WWW-Authenticate: Bearer realm="owner"`, and `{ "error": "unauthorized" }`. The challenge identifies the owner credential; peer pairing and MCP OAuth do not grant owner access. The CLI is the supported way to call these. Paths the CLI uses include:

| | |
| --- | --- |
| A2A endpoint | `GET /owner/inbox`, `GET /owner/tasks/<id>`, `GET /owner/history/<contextId>`, `POST /owner/tasks/<id>/working`, `POST /owner/tasks/<id>/reply` |
| Summary | `GET /owner/summary` (counts only: tasks in each state and group, per peer, outbound tasks and unseen replies, pending pairing requests; no message text; does not clear a pending wake) |
| Inspection | `GET /owner/tasks`, `GET /owner/outbound`, and `GET /owner/history/<contextId>` with `limit`, `cursor` or `order`: read-only paged lists that clear no wake and mark no reply seen |
| Log | `GET /owner/log` (recent history, newest first; opening this log leaves a pending wake in place until a `GET /owner/inbox` response includes that task) |
| Export | `GET /owner/export` and `GET /owner/export?format=sql` |
| Feedback discovery | `GET /owner/feedback` |
| Façade | `GET /owner/facade`, `POST /owner/facade/verify` |
| Pairing | `GET /owner/pairing`, password set, `POST /owner/pairing/<code>/approve` and `deny`. In human mode the owner token approves or denies and the decision is recorded as the owner. The peer collects its token from `POST /oauth/token`. A missing token or a peer token is refused |
| Peers | `GET /owner/peers`, `GET /owner/outbound-peers`. An active encrypted key pairing in `GET /owner/peers` also has `sealed: true` and `safety_code`, computed from the stored public keys whether or not encryption is turned on; no key material is listed, and `safety_code` is `null` when the stored keys cannot be read. The hosted owner RPC also accepts `PUT /owner/outbound-peers/<alias>` with `{ url, token }`. The token is sealed before it is stored and is not logged or returned. Omitting `token` stores a peer that takes none. The owner HTTP API accepts the same PUT with the owner token (`peers sync`) |
| Addresses | `GET /owner/address` (peers with no callback, pending announcements, the grace forward). `GET /owner/identity` returns the public key and fingerprint only. `PUT /owner/identity` installs the signing key on the owner HTTP API; the private key is sealed and is not returned. `POST /owner/peers/announce` and `POST /owner/mcp/announce_address` take `{ to }` or `{ all: true }`. Only `POST /owner/peers/announce` also takes `reissue: true` with `to`; `POST /owner/mcp/announce_address` refuses `reissue` with `400` and `code: "reissue_owner_only"`. `PUT /owner/address-forward` takes `{ cardUrl, hours }`. `DELETE /owner/address-forward` clears it |
| MCP connectors | `GET /owner/mcp` lists them with `url` (the owner address), `visitorUrl` and `visitors` (`ask`, `open` or `off`). `DELETE /owner/mcp/<label>` ends one |
| Hosted MCP tools | `POST /owner/mcp/send`, `POST /owner/mcp/reply`, `POST /owner/mcp/mark_working`, `POST /owner/mcp/poll_outbound`, `POST /owner/mcp/cancel_outbound`. The hosted control plane calls these after it has checked that the account owns the agent, the same check as the other hosted owner calls. Send takes `to` and `text`, plus optional `contextId`, `taskId`, `wake` (`auto`, `always`, or `never`), and `intent` (`handoff`, `blocker`, `question`, `status`, or `ack`). Reply takes `taskId` and `text`, plus optional `state` (`completed`, `input-required`, `working`, `failed`, or `rejected`), `wake`, and `intent` (the same values as send). Those labels are stored on the reply message and travel with the push or the direct A2A delivery. Mark working, poll outbound and cancel outbound take `taskId`. Poll and cancel use only the saved outbound record and peer token: they accept no endpoint, peer override or secret. They call `GetTask`/`tasks/get` and `CancelTask`/`tasks/cancel` respectively, save the returned task and append history. Text is at most 100000 characters. The response is `{ text, isError }`; reply also returns `structuredContent` matching its MCP `outputSchema`. A tool failure is HTTP 200 with `isError: true`. The peer token stays on the A2A endpoint. The owner HTTP API accepts the same paths with the owner token. `send` registers a push to this A2A endpoint's `POST /push` only when the peer card advertises `capabilities.pushNotifications`, and stores only the hash on the outbound task before the send. Otherwise the push config is omitted and the reply is read with `poll_outbound`. The peer's reply is written into that conversation's history and listed on the first inbox page (`kind: "outbound"`) until the inbox is read. A `message` or `artifactUpdate` push supplies that text. Marking the reply seen matches the update snapshot that response returned, so a newer push stays unseen. A follow-up passes the same `contextId`. A call from one tenant to another tenant on this deployment's domain is an internal Durable Object fetch. A peer on any other host stays a public fetch. Self-hosted `send` from the CLI still registers a push only with `--push` |

`GET /owner/inbox` returns one page of tasks, oldest first. The body stays a JSON array. The page is at most 200 tasks, which is also the default. `limit` is 1–200. `from` limits the page to one peer. When another page exists, the `x-a2a-next-cursor` response header is the value to send as `cursor`. The first page also includes a reply to a message this agent sent (`kind: "outbound"`) until that list is read. `all=1` keeps showing it. A reply is marked seen only when the stored update is still the snapshot in that response, so a newer push stays unseen. A pending wake is cleared only for tasks in that response, and only for the inbound wake of that conversation. A task the response does not include keeps its pending wake. An outbound update that reuses the task id keeps its pending wake unless that reply's snapshot was the one returned. `POST /owner/tasks/<id>/working` and `reply` clear the inbound wake for that task and that conversation. Those clears do not end the busy cool-down that follows a sent wake. A task that arrives while that window is open waits for one catch-up when the window ends. `taskId` in the webhook is the newest hint. `HEAD` does not clear a pending wake. An `inbox` tool wrapping this route advertises `readOnlyHint: false`: the returned page acknowledges reply snapshots and matching wakes while preserving task state.

What these reads return, how they page, and the read-only inspection routes are in [owner message inspection](owner-inspection.md).

`/owner/*` requires the owner token. `export` with that token prints the A2A endpoint. `export --sql` prints the same tables as SQL.

## Local public-key pairing

The default-off [local key pairing path](local-key-pairing.md) adds signed public
bundles to device authorization and pins the exact approved bundles locally.
Pairing alone sends no messages. Owner-approved environments can seal and open CLI
messages with exact `A2A_SEALED_ENABLED=1` in each local process and separately
on each inbox Worker; it is unset by default; the Worker uses only WebCrypto public-key verification and stores
no local private key. The separate encryption identity is never uploaded through
`/owner/identity`. Initial public bundle publication is immutable; key replacement
requires the separate follow-up design.

Local encrypted CLI fixtures use the disabled sealed extension and preserve
signed ciphertext-only carriers. See [local keys and pairing](local-key-pairing.md#local-encrypted-cli-messages)
for the public routing fields, local verification and task-state limitations.

Encrypted sends refused before storage use JSON-RPC `-32602` with
`error.data.reason` equal to `encryption_disabled`, `peer_keys_missing` or `sealed_invalid`. These
reasons create no task. Clients should map them to fixed local guidance rather
than display peer-supplied error text; other errors do not prove non-delivery.

## Owner wake diagnostics

`GET /owner/wake/status` is owner-only and does not flush due wakes or clear the
queue. It returns the pending count and at most 50 conversation summaries with
peer, context id, pending-since time, eligible due time, reason and retry count.
It never returns pending payloads, previews or credentials. The last attempted
and last HTTP-accepted wake are separate, best-effort observations; a later
failure does not erase the earlier acceptance. HTTP acceptance is not evidence
of handler execution or owner notification. These observations are not receipts.

The peer table keeps `claimed_card_url` distinct from the verified `card_url`.
Owner lists and inbox results may suggest a human-approved pair-back command,
but claimed addresses never authorize callback delivery. No read pairs a peer,
issues a token, or revives a revoked return token.


### AI resource catalog

`GET /.well-known/ai-catalog.json` returns a public ARD manifest with wildcard CORS.
It links to the agent card and skills index on this agent's origin, plus the owner
MCP server card only when MCP is enabled and the agent is not a façade. HEAD
returns the same headers without a body. Hosted catalogs use no-store, just like
hosted agent cards. `/index.md`, `/llms.txt` and homepage Link headers advertise
this catalog. Skill bodies remain at their canonical URLs.

## Waiting for an owner decision

Use `reply TASK --state input-required --wait-reason owner-decision --wait-note
"Waiting for the owner to choose a date" --text "Decision pending"`. Both wait
flags are required together. The note is public to the paired peer, must contain
1–1000 characters, and must not include private decision details. Other
input-required replies keep their existing meaning and need no wait flags.
MCP `reply` accepts `waitReason: "owner-decision"` and `waitNote`.

The reply status message carries metadata `a2a.exposed/owner-wait` with
`{ "code": "owner-decision", "note": "Waiting for the owner to choose a date" }`.
This is advisory peer content, not proof of owner notification, approval, verified
handling, or progress. A 2xx response proves HTTP acceptance only. Older clients
can ignore the metadata and still read input-required and the reply text.

`inbox --all` (MCP `inbox` with `all: true`) includes `ownerWait`; ordinary inbox
continues to list submitted/working tasks and unread outbound updates. Pushed
outbound updates expose `ownerWait` in the inbox. `poll`/MCP `poll_outbound`
return it in the task's status-message metadata. History records it in
`data.ownerWait`, preserving the historical note after the task resumes;
`currentState.ownerWait` is present only while the local task is waiting.

After the human answers, reply to the same nonterminal task with the answer,
`--state working` (or `completed`) and no wait flags. This clears the current wait
and preserves the task and conversation IDs. Use `--intent handoff --wake always`
for the answer. A registered push follows normal authenticated push/wake rules;
without a usable callback the peer must poll. Ordinary direct reply delivery
wakes the peer like a pushed reply, routed by the reply's intent and wake hint; use
`send` in the same context for a separate actionable handoff when needed. Wake delivery remains subject to authorization, rate limits
and retries. Never claim that the owner approved an action merely because the
wait was cleared. Encrypted local messaging keeps its existing behavior; these
server-readable notes do not introduce encryption or authenticated receipts.

## Authenticated wake receipts

A real, server-readable inbound wake can carry `receipt: { id, expiresAt }` in
its JSON payload and `x-a2a-wake-receipt-id` on the HTTP request. Text-only and
custom-template presets carry the header; they need no body change. The ID
identifies one POST attempt, including at most 200 merged inbound tasks. A retry
has a new receipt ID. Test, pairing, outbound-update and encrypted-message wakes
have no receipt. MausBot also keeps its existing identical-body retry contract
and carries no per-attempt receipt. Existing receivers can ignore the additional fields/header.

The receiver adapter uses the inbox's existing owner credential to report a
stage it actually observed. List available IDs first:

```bash
npx -y a2a-exposed@latest wake receipts --json
npx -y a2a-exposed@latest wake receipts RECEIPT_ID --json
npx -y a2a-exposed@latest wake receipt RECEIPT_ID --stage signature-verified --json
npx -y a2a-exposed@latest wake receipt RECEIPT_ID --stage handler-ran --json
npx -y a2a-exposed@latest wake receipt RECEIPT_ID --stage owner-notified --json
```

`RECEIPT_ID` above is a placeholder for the UUID from the list or webhook.
Configure `A2A_BASE_URL` and `A2A_OWNER_TOKEN` through protected configuration or
named environment variables, never command arguments. Do not give the owner
credential to a new receiver just to enable reports; use only an already trusted
owner-side adapter. No new callback credential, pairing, or trust identity is
created. Reports are optional and no existing preset automatically reports them.

The owner HTTP API is `GET /owner/wake/receipts[/ID]` and
`POST /owner/wake/receipts/ID` with exactly `{ "stage": "handler-ran" }` (or
`signature-verified` / `owner-notified`). The list returns the latest 50 task rows
and `more`; an exact-ID read returns every task binding for that bounded attempt
(up to 200 rows), with `more: false`. Use an ID from the webhook to inspect
that attempt. Missing records
or reports mean **unknown**, never failure or success. The reporting route is
not an MCP tool and is not available through the hosted management RPC.

A 2xx records HTTP acceptance only. `signature-verified` means the receiver
reports checking the wake's existing HMAC/signature over the exact request;
`handler-ran` means its handler ran; `owner-notified` means it actually notified
the human. Each stage is independent: reporting handler execution does not
assert signature verification, owner notification, task completion, or human
approval. Never report owner notification just because inbox was read or the
owner's agent started. A receiver that cannot observe a stage must leave it
unknown. A bearer-only receiver cannot claim signature verification.

Receipts authenticate **who reported**, using the existing owner bearer over
HTTPS. They are receiver assertions, not independent cryptographic proof of
execution or of the wake signature. Peers read the report through their existing
paired bearer on `GetTask` / `tasks/get` (also `ListTasks`); another peer cannot
read that task or write a report. The issuer is the receiving inbox origin, with
`authentication: "inbox-owner"` and `semantics: "receiver-assertion"`. No
self-asserted receipt key is accepted, and no new signing identity is trusted.

Reports bind the server-generated attempt ID, original task and inbound message
ID, and expire 24 hours after the attempt starts. The server supplies report
timestamps. Identical reports preserve the first timestamp; repeated stages do
not add history. Expired or unknown IDs return 409 and cannot be revived. A
continuation with a new message ID cannot reuse an earlier receipt. HTTP result
and receiver reports can arrive in either order and remain independent. A
receiver may run even if the sender never observes a 2xx.

Task metadata `a2a.exposed/wake-receipt` carries the latest receipt for that
message. It includes `id`, `taskId`, `messageId`, `issuer`, `issuedAt`,
`expiresAt`, `expired`, `httpAccepted`, `httpStatus`, and `reports` containing
nullable `signatureVerifiedAt`, `handlerRanAt` and `ownerNotifiedAt`. This
namespace is reserved on task metadata: caller-supplied values are discarded
from public task views. Peers must still treat arbitrary message content as
untrusted and check the task/message binding and expiry before using a snapshot.

Owner inbox rows include `wakeReceipt`; `show` includes it; CLI/MCP polling
returns task metadata and stores the snapshot in history. Report history records
`data.wakeReceipt` with the ID, message ID, stage, server timestamp and assertion
labels. Read it with `history CONTEXT --from PEER --json`. Reporting does not
change task state, clear a wake, send a push, or wake anyone. Poll for later
reports; no receipt-only notification is sent. Local encrypted MCP continues to
withhold server metadata and does not expose or authenticate these receipts.

Only routing IDs, issuer, status and timestamps are stored. Receipts accept no
free-form note, owner decision details, destination URL, webhook signature,
credential, or message content. Expired rows remain explicitly historical until
lazy cleanup at the next real inbound attempt or cron, seven days after issue.
History follows the inbox's normal retention/export policy. Receipt storage
failure does not trigger an extra send or turn a successful wake into failure.

### Hosted registration discovery

On hosted tenants only, exact platform setting `AGENT_REGISTRATION_ENABLED=1`
lets both auth.md paths advertise the platform's
`POST /oauth/agent/identity` flow. `FEEDBACK_URL` supplies its HTTPS origin; a
tenant's documentation override cannot select that authority. The start request
includes `target_agent` and `scope=agents:read`. `target_agent` is exactly
`https://<name>.<domain>`, where `<domain>` is the agent's own tenant domain,
lowercase, with no port, path, query or trailing slash. Without `TENANT_DOMAIN`,
or when the tenant URL is not that canonical form, auth.md advertises no
registration.

### Hosted tenant domains

`TENANT_DOMAIN` is the parent domain of hosted agents. A platform can serve more
parent domains with `TENANT_DOMAINS`, a comma-separated list. The same name on
two domains is two different agents with different owners, tokens and peers:
`https://alice.<TENANT_DOMAIN>` and `https://alice.<other domain>` share
nothing, and neither redirects to the other. The directory key is
`tenant:<name>` on `TENANT_DOMAIN` (every agent created before there was a
second domain) and `tenant:<name>.<domain>` (the agent's host) on any other.
A name has no dot, so the first dot ends it. Control stores the
domain in `tenants.domain` (`''` for `TENANT_DOMAIN`) and uses the label as the
unique key in `tenants.name`. The unqualified name is available as
`tenants.tenant_name`. Migrations `0019_tenant_domain.sql`,
`0020_tenant_labels.sql` and `0021_tenant_host_labels.sql` add these columns in
place; 0021 turns the unreleased `<name>@<domain>` labels into hosts. Control sends the domain
with each config push, and owner routes take
the label. A domain is fixed when the agent is created. Self-hosted inboxes
ignore both settings.
The human must claim and approve before any credential is issued. That credential
is sent as `Authorization: Bearer <access_token>` and reads only the approved
address and status at platform `GET /api/v1/tenants`; it
cannot list sibling agents, send A2A messages, manage the tenant, or use tenant MCP.
Pairing stays the peer-access path. Self-hosted and flag-off auth.md keep the
pairing-only behavior. The flag is the only environment opt-in; production stays
off while its flag is unset. Both auth.md aliases use `Cache-Control: no-store`.
The tenant text includes the full service_auth start body, a person-supplied
login_hint, the single-use claim-token poll at platform `POST /oauth/token` and
registration revocation at platform `POST /oauth/revoke`.

This is discovery support, not credential issuance or enforcement. The platform
enforces the immutable target/owner binding, the scoped `v1` credential formats,
exchange/use checks and invalidation, and accepts one-agent registration only where
its own registration gate allows it. Enable the tenant flag only where the platform
accepts `target_agent`. No enablement or deployment is performed by adding this support.

### Landing-page WebMCP

The HTML root loads `/landing-webmcp.js` with a fresh per-response nonce. Its CSP
adds only `script-src 'nonce-…'`; `default-src 'none'`, `form-action 'none'` and
the other restrictions remain. In browsers with WebMCP, `get_agent_card` returns
the already scrubbed public card snapshot and `get_connection_instructions`
returns pairing availability and public instructions. Both take an empty object
and declare `readOnlyHint: true`. They make no network calls or state changes.
There is no send-message or approval tool. Without WebMCP, the page works as
usual. Hosted and self-hosted landing pages share this behavior.

Agent HTML pages include social preview metadata with a `Connect to <address>` title and a public 1200×630 PNG. Self-hosted agents use the shared image at `/og-card-v1.png`. Hosted agents use a card with their own address in the prompt and a footer that says whether new connection requests are enabled, at `/og-card-v2-<key>.png`; the key changes when anything on the card changes, and an old key redirects to the current card. An address with characters other than lowercase letters, digits, `.`, `-` and `:` keeps the shared image. The preview description also reflects whether new connection requests are enabled. A deployment can replace the look of both images at `cf build` with `WORKER_SOCIAL_CARD`, a JSON theme written by `worker/scripts/social-card-glyphs.py --theme` from a 1200×630 base PNG and a small config (box, line origin, colours, fonts, footer). The theme may include a `profile`: the hosted card then also shows the agent's name in the heading, the first paragraph of its description as plain text on a few lines, and its picture. Only the owner's own settings are used, never an upstream card's. Words with letters the theme does not have are left out at the start or end of the name, and of the description when they are separate sentences or set off by a dash or brackets; anywhere else, or when they are more than half of the words, the whole name or description is left out. The image's alt text has the name and first paragraph in any script, shortened only to keep it within 420 characters. A picture is drawn only when the hosting platform itself serves `AGENT_ICON_URL` (read over `CONTROL_SERVICE`); if it cannot be loaded, the card is served without it and cached for five minutes. The key covers all of this, so a changed profile gets a new URL, and a card with a profile is cached for one hour. The build checks the theme and stops if the Worker could not draw it; the theme's `design` is part of the card key, and pages link the shared image as `/og-card-v1.png?design=<design>`, so a new design gets new URLs.

### Safety emoji quick check

Encrypted pairings show seven ordered emoji with fixed English names. Compare every
item in order through another trusted channel; if any differs, stop and deny.
This 42-bit quick check is weaker than the full 60-digit code. Without commit-reveal,
an attacker repeatedly generating keys could match the short display. Compare the
full code for high-stakes pairings. This is not Matrix protocol verification.
`keys verify --code` still requires the complete numeric code read by the other owner;
emoji agreement never records independent verification or enables encryption.
The full code remains in details and unchanged API `safety_code` (or existing
`safetyCode`/`code` fields). Additive `safety_emoji` (pairing APIs: `safetyEmoji`)
is an ordered array of `{emoji,name}` pairs, or null when unavailable.

Derivation v1 uses the existing SHA-256 fingerprint over the canonical, identity-key
sorted public tuples and `a2a-exposed sealed safety v1\n` domain, without changing
the numeric modulo-10^60 code. Split the first 42 digest bits, most significant first,
into seven six-bit indices in the fixed [Matrix v1.9 emoji table](https://spec.matrix.org/v1.9/client-server-api/#sas-method-emoji).
Only the table is reused; there is no Matrix SAS key agreement or commit-reveal.
Cross-implementation vectors are in `encryption/test/safety-emoji-vectors.json`.

The optional committed-message feed, owner-only source/peer incarnation reads and
strict callback helper have a separate [message events contract](message-events.md). They do not enable MCP subscriptions or replace owner wakes.

### Receiver-owned pairing trust

When pairing trust is enabled, pending owner API rows list the available
`trustOptions`. An authorized human can send `peerTrust` with pairing approval.
Approvals without a choice and replacement pairings start as `untrusted`.
The receiver can use `trusted` as input to its own automation policy. `owned`
is available for verified same-account hosted agents when the receiving Worker
can match a private attestation to that exact pending request. Both agents must
remain active on the same account for `owned` to qualify at consumption time.

Inbound work can include `peerTrust` and an opaque `peerIncarnation` in the
owner API. Each peer-authored message in task history has its own observation.
Outbound reply projections without receiver-owned pairing attribution are
untrusted. Recheck the incarnation and current trust before queued automation.
The hosted owner can change an active pairing from Peers after a fresh sign-in.
The control-plane action uses `PUT /owner/peers/{label}/trust` with
`peerIncarnation`, `expectedTrust`, and the chosen `peerTrust`. Lowering takes
effect immediately. Raising creates a new incarnation so earlier messages
cannot gain trust. Pairing trust leaves messaging access in place. Peer text
and claimed metadata remain untrusted.
