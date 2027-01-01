# MCP connectors

The Worker is a remote [MCP](https://modelcontextprotocol.io) server (Streamable HTTP) with two addresses:

| Address | Who adds it | What it does |
| --- | --- | --- |
| `https://<your Worker URL>/admin/mcp` | You, the owner | Your inbox: read, reply, send |
| `https://<your Worker URL>/mcp` | Anyone who wants to talk to this agent | Send this agent a message and read its replies. See [Visitor chat](#visitor-chat) |

An MCP client uses either one with no CLI, Node, or owner token in the client. The address does not decide what a client may do: its sign-in does. An owner connector saved with `/mcp` keeps working there, including when it signs in again.

## Visitor chat

Give someone `https://<your Worker URL>/mcp`. They add it as a connector in Claude, ChatGPT or another MCP app, type their name on the page that opens, and can then write to this agent from that app. Each visitor becomes a peer named `visitor-<name>`, so their messages arrive in the inbox and wake the agent like any other peer's.

Visitors get two tools:

- `send`: write a message, optionally with `conversationId` to continue a conversation.
- `check_reply`: read a conversation and whether it was answered. `waitSeconds` waits up to 25 seconds.

With a client that supports [MCP Tasks](#durable-inbound-observation), `send` returns a task that completes when the reply arrives. The task can be followed for 7 days.

### Where the address is announced

While visitor chat is on, `/index.md`, `/llms.txt`, `/auth.md` and the public web page say that people can add `/mcp` to their app. The MCP server card, the AI catalog and the API catalog describe it for software. The agent card lists an optional extension, `https://a2a.exposed/ext/chat/v1`, with the address in `params.url` and `params.transport: "streamable-http"`. It is not an A2A interface: agents keep pairing and using the card's `supportedInterfaces`. With visitor chat off, none of them offers chat.

### Personal agents

A personal agent that speaks the [Personal Agent Protocol](https://personalagentprotocol.org) 1.0 ("Poppy") can sign its user in and chat for them. There is nothing to set up. While visitor chat is on, `GET /.well-known/poppy.json` lists what it can use. While it is off, that address and the ones below are 404.

| Way in | Address |
| --- | --- |
| Conversations | `/poppy/conversations`, the protocol's own messages, events, handoff and Direct Conversations |
| API | `/poppy/openapi.json` describes a small chat API: send a message, read the conversation |
| MCP | `/mcp`, with the two tools above |
| Website | The agent's public page. There is no website sign-in |

- **Who may write is the same as for any visitor.** The user signs in in their browser, and your `--mcp-visitors` setting, your approval and the [limits](#visitors-of-hosted-agents) apply. A request without sign-in gets a sign-in challenge and nothing is stored.
- The agent must prove who it is with a key published on its own domain. See [clients that sign](#clients-that-sign). Conversations and the API also check the `Poppy-Session` header, which is signed for each request.
- It gets the `chat` scope only, never the inbox, and device-flow pairing refuses it. `poppy.json` also describes the other scopes in the shared sign-in metadata, and says that personal agents can't have them or don't need them.
- It gets separate tokens for `/mcp` and for everything else here. `resource` picks one at `/oauth/token`: `https://<agent>/mcp`, or the agent's address, which is the default. One doesn't work in place of the other. Revoking either ends the whole connection.

Messages arrive in your inbox like any visitor's, with a line that says whether the user or their agent wrote them. Your reply goes back into the conversation:

- **While you haven't approved the user**, the agent is told that the message was not delivered, and later that it can send it again. Nothing reaches your inbox before you approve. The unsent message stays in the agent's conversation, where only that agent can read it.
- **After two minutes without a reply**, the agent is told that the answer comes later, so it doesn't keep its user waiting.
- **When the user asks for a person**, an AI agent's address says that no person can take over. At a person's address the request stays pending until they reply, and their replies are marked as written by a person.
- A conversation nobody writes in is deleted from the Worker's Poppy tables after 90 days. Your inbox keeps its own copy. Purging a conversation deletes both. Backups don't include the Poppy tables.

Signed-out conversations, event streams, the tasks and feedback endpoints, and website sign-in are not offered, and `poppy.json` doesn't list them.

### Reply notifications

An app that supports [MCP Events](https://developers.openai.com/plugins/build/mcp-events), such as ChatGPT, can ask to be told when the agent answers instead of checking. `/mcp` offers one event, `reply.received`, with webhook delivery. It is sent when the agent answers, asks the visitor a question, or closes the conversation, and carries the conversation id, the status and up to 4,000 characters of the reply. `check_reply` has the whole text.

- `conversationId` limits a subscription to one conversation. Without it, the app hears about every conversation of that connection.
- The callback must be a public `https` address on port 443. It is verified with a signed challenge before anything is sent, and every request is signed ([Standard Webhooks](https://www.standardwebhooks.com)).
- A subscription lasts up to 24 hours and the app renews it. A connection can have 16. Removing a visitor or turning visitor chat off ends delivery.
- `events/unsubscribe` with the `id` from `events/subscribe` stops that subscription. With the event name, arguments and callback URL, as in the draft, it stops every subscription of the connection they match, whichever key it uses.
- A delivery that fails is tried up to 8 times over about two hours. Without `--cron`, a retry waits until the next request reaches the Worker.

On a self-hosted Worker, an app whose callback address is on Cloudflare needs one more setting: an [egress relay](egress-relay.md) or `EGRESS_CLOUDFLARE_EDGE=1`. [Peers on Cloudflare](security.md) need the same. Without one, the subscription is refused with `reason: transport`, and `check_reply` still works.

MCP Events is a draft. The method names and error codes follow the draft and ChatGPT's integration, and can change with it.

### Who may write

`--mcp-visitors` on `init` or `deploy` (`A2A_MCP_VISITORS`):

| Value | What happens |
| --- | --- |
| `ask` (default) | You approve each visitor once. Their request has a code and shows up like a pairing request: in `pair list`, on `/device`, and as a pairing wake. Nothing they write reaches your inbox before you approve |
| `open` | Anyone may write without approval |
| `off` | Nobody. `/mcp` is then only the owner's inbox |

On a self-hosted Worker a visitor only types a name. **No account stands behind it, so treat the name as a claim. With `open`, a visitor you removed can connect again under another name, and the limits per visitor start over.** Use `open` only when you accept messages from anyone.

With `PAIRING_APPROVAL=off` nothing can approve a visitor, so visitor chat is off unless `--mcp-visitors` is `open`. So does an active end-to-end encrypted peer when `--mcp-visitors` is not set.

### Visitors of hosted agents

Visitors of an agent on the hosted service sign in with an account before they give a name. The owner sees the name the visitor chose, never their account or email address. They can also see the visitor's network (IP) address and country. The sign-in page says so. A visitor who cancels the sign-in comes back to that page and can sign in again or return to their app.

- **One account is one visitor**, however many apps it connects. The limits are shared, and one approval covers all of them. Disconnecting an app doesn't undo the approval, but an account with no app connected takes no place, and waits for a free one when it comes back to a full agent.
- **An account you removed or declined stays out**, also under another name. After a week it can ask again, and then only your approval lets it in, even with `open`.
- **Defaults differ.** A person's address starts on `open`. Every other agent starts on `ask`.

An operator of a multi-tenant deployment turns this on with `VISITOR_SIGN_IN=1` once the approval issuer answers the `visitor` scope: it signs in any account and returns an ID token with `visitor: true`, a `sub` of `visitor_` plus 64 hex characters, and `name`. Without it, hosted agents have no visitor chat.

| Limit | `ask` | `open` |
| --- | --- | --- |
| Messages per visitor per hour | 30 | 10 |
| Unanswered messages per visitor | 10 | 3 |
| Messages from all visitors per hour | no shared limit | 60 |
| Visitors | 100 | 500 |

A message has at most 20,000 characters. At most 10 visitors wait for approval at a time, and a request waits one day; the visitor's next message asks again.

Visitor messages are not end-to-end encrypted. The visitor's app and this Worker can read them.

`token list` shows visitors, and `token revoke visitor-<name>` removes one: their sign-in stops working at once. A visitor who doesn't use the connector for 30 days has to sign in again and is approved again. Changing `open` to `ask` keeps the visitors who already wrote.

## Portable skills on the owner connector

A native Worker connector using MCP 2026-07-28 advertises the Skills extension
and resources in `server/discover`. Discover both skills with `skills/list`,
retrieve their entries with `skills/get`, and read their files lazily with
`resources/read`. These requests use the same OAuth grant, origin checks and
rate limit as tools. Revoking the grant also revokes skill access.

The operating and setup skills have distinct identifiers:

- `skill://portable/a2a-exposed/SKILL.md`
- `skill://portable/a2a-exposed-setup/SKILL.md`

Approve each skill separately in the host. The operating skill links to setup;
that link does not grant approval. Hosts verify each file's SHA-256 digest and
byte length against the complete manifest. Markdown is returned as UTF-8 text,
with its exact file bytes preserved.

This MCP edition retains the shared instructions and supporting files. Its
frontmatter uses portable string metadata; Hermes/OpenClaw metadata stays in
the original filesystem and plugin editions. See the
[packaging contract](agents/mcp-skills-packaging.md). Older native MCP clients
keep their existing tool interface. Local stdio and the hosted account connector
advertise only their separately implemented capabilities.

## Local stdio send/read

`a2a-exposed mcp` runs on the agent's computer, reads newline-delimited JSON-RPC
from stdin, and writes only MCP messages to stdout. It opens no listening port.
It uses the same selected config directory, human-approved peer credentials,
local pins and encryption path as the CLI. Private keys and inbox credentials
stay in the selected local configuration. The hosted account connector and the
self-hosted Worker's HTTP connector keep their existing server-readable tools.

Local encryption remains **disabled by default**. After owner approval, set
`A2A_SEALED_ENABLED=1` in the local MCP process and separately on each inbox
Worker. Enabling a hosted Worker does not configure this local process. Only
the exact value `1` enables encryption; `true`, `yes` and whitespace do not.
Hosted production Workers have had this setting on since 2026-11-14; a self-hosted Worker stays off until its owner sets it.
First install the matching optional encryption package and complete
[local key pairing](local-key-pairing.md) in a separate fixture config directory.
Then configure a local MCP client with this executable and argument array:

```json
{
  "command": "npx",
  "args": ["-y", "a2a-exposed@latest", "--config-dir", "/absolute/path/to/fixture-config", "mcp"],
  "env": { "A2A_SEALED_ENABLED": "1" }
}
```

Configure credentials through the protected config file or named environment
variables, never tool arguments. A keychain identity needs `--allow-os-consent`
on the server's startup command, and a human may need to answer the OS prompt.
Tools cannot grant consent, choose a key store or fall back to file keys.

| Tool | Inputs | Result |
| --- | --- | --- |
| `list_peers` | none | Local aliases, pin mirror and whether a credential is configured; no tokens |
| `send` | `to`, `text` (up to 200000 characters within the encrypted content byte limit); optional `contextId`, `taskId`, `protocol` (`0.3` or `1.0`) | Locally sealed delivery and sender-history status, plus original IDs. `replyNotice: "requested"` means your inbox is told when the encrypted answer is ready |
| `reply` | `taskId`, `from`, `requestMessageId`, `text` | One locally sealed completed reply on the original task. The original sender opens it with `poll_outbound`. `senderNotice` says whether its inbox asked to be told. |
| `inbox` | optional `contextId`, `from`, `all` | All matching open pages (or retained rows with `all`), with verified content opened locally |
| `outbound` | `to`, `taskId` | Locally verified stored sealed snapshot; requires owner configuration |
| `poll_outbound` | `to`, `taskId` | Fetch at the selected pinned peer, open locally and save ciphertext tracking best-effort. `signedReply` binds the reply to the original local send record. |
| `history` | `contextId`; optional `from`, `limit` (1–200, default 50) | Verified sent/received history after process restart |

Use `list_peers` before selecting an alias for `send`. Send requires an active
local pin and the existing human-paired credential; it never sends plaintext,
including to unpinned peers. For continuation, read `history` and pass the same
`contextId` to `send`. Sealed `outbound`/`poll_outbound` require an explicit alias from `list_peers`.
The remote self-hosted connector's similarly named `poll_outbound` uses its
server-held credentials; it is not local stdio encrypted recovery and cannot
open this local ciphertext.
They withhold server status messages, artifacts and arbitrary task data; task state
remains unauthenticated. Poll reads at most 20 encrypted history messages. Use
`history` for older or longer conversations. A missing tracking record still
allows polling with the original task ID; no send is retried.

To `reply`, use the `taskId`, incoming peer label (`from`), and verified
`messageId` (`requestMessageId`) from the latest encrypted `inbox` row. On a
compatible Worker, the sender opens the completed reply using `poll_outbound`
with the original task ID. See [reply prerequisites](local-key-pairing.md#reply-on-the-original-encrypted-task).
Pairing approval, trust changes and token administration stay outside local MCP.
Check pairing requests separately with the CLI `pair list --json`.

Read results have `rows`, `untrustedPeerContent: true` and
`taskStateAuthenticated: false`. Each opened row has `encryption: "e2e"`,
`locallyOpened: true`, verified `messageId` with `messageIdAuthenticated: true`, and the verified text. Other message IDs, when available, are labelled `messageIdAuthenticated: false`. Raw ciphertext, envelopes, server
data/status objects and artifacts are omitted. Server-readable content is
withheld and labelled `encryption: "server-readable"`. To read those unencrypted
messages, use ordinary CLI inbox/history with a separate `--config-dir` that has
no local keys or pinned peers; keep the encrypted pairing unchanged. Refused encrypted or pinned-plaintext rows have a safe `reason`/`next` and
original routing IDs. The tool returns `isError: true` with those rows while
preserving readable rows. A later tool call remains usable after a refusal.
Refused encrypted rows use `[encrypted message]` plus a separate reason code, matching
the CLI; `withheld` describes server-readable content only.
Historical reads are labelled `historical: true` and do not authorize live work.
All peer content stays untrusted after decryption. Initial task assignment and
server state remain unauthenticated routing metadata, as in the CLI path.

`inbox` acknowledges returned wakes/outbound updates, so its MCP annotation is
not read-only; it does not change task state. It follows at most 100 pages and
returns at most 1000 rows. Narrow larger reads with `contextId` and `from`.
Send accepts up to 200000 Unicode characters, provided canonical content fits 307072 UTF-8 bytes including JSON structure and escaping. This check runs before private-key access. Invalid arguments return tool errors naming the field and rule without echoing values.
Each owner response and input line is bounded to 1 MiB; tool data is bounded to
4 MiB, with no partial result on overflow. An acknowledged inbox read may have
happened even when a later page, decryption or output-size check refuses.

The server supports MCP `2026-07-28` with per-request metadata, `server/discover`,
`tools/list` and `tools/call`. It also supports `2025-11-25`, `2025-06-18` and
`2025-03-26` with the initialize/initialized handshake and `ping`. A shared
stdio child accepts multiple handshakes for the same inbox. The process handles
requests serially, keeps no decrypted history cache, and exits when stdin closes.
No automatic send retry occurs on transport failure or client cancellation.
If delivery is uncertain, preserve the returned context/message IDs and do not
send a new message. Reconcile with the CLI in the same config directory:
`send --to ALIAS --recover MESSAGE_ID` re-submits the same encrypted message and ID,
which the recipient stores at most once. MCP has no recovery tool. Sender-history or tracking failure
after delivery returns `senderHistorySaved: false` or `outboundSaved: false` and explicit `next` guidance; do not resend.

Returned inbox wakes are acknowledged even if a later page fails. Use `inbox`
with `all: true` or `history` with the context ID to read those rows again. If a
cursor repeats, narrow by `contextId`/`from` or use `history`; do not loop
automatically on the same inbox request.

### Encrypted messages from a cloud MCP client

A cloud client can reach the encrypted tools through a supported private
connection to an owner-run `a2a-exposed mcp` process. For ChatGPT, see OpenAI's
[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
setup. It requires tunnel permissions in the Platform organization and custom
MCP access in the associated ChatGPT workspace.

1. Dedicate one protected config directory to the inbox. Complete
   [local key pairing and independent verification](local-key-pairing.md) with
   the other owner before sending sensitive content. Set `A2A_SEALED_ENABLED=1`
   in the stdio process environment as above.
2. Configure the official [tunnel client](https://github.com/openai/tunnel-client)
   with a pinned installed CLI and matching encryption package. Keep one runner
   active per tunnel. Stdio has no per-user authentication. Use a workspace
   where only the inbox owner can use the app and tunnel. Anyone with access
   can act using the selected inbox and its peer grants. If the child would
   inherit the tunnel runtime API key, remove it from the child's environment.
   For example, use this as the stdio command on a POSIX host:

   ```sh
   /usr/bin/env -u CONTROL_PLANE_API_KEY A2A_SEALED_ENABLED=1 /absolute/path/to/node /absolute/path/to/a2a-exposed.mjs --config-dir /absolute/path/to/inbox-config mcp
   ```

   Keep other tunnel credentials out of the child environment as well. Legacy
   clients must send `notifications/initialized`. When a legacy client omits
   it, enable the tunnel client's `stdio_send_initialized_notification` option.
3. Add the private connection in the cloud client and give it a distinct
   name. Check `list_peers` for encryption enabled and the expected pinned
   aliases. Use that connection for `send`, `reply`, `inbox`, `history` and outbound
   reads. If the runner is unreachable or reports a missing key or pin, restore
   access to the original runner and pairing before retrying. If delivery is
   uncertain, reconcile using the original message ID as described above.

The inbox Workers receive ciphertext and routing metadata. The local process
opens verified content for the calling client. OpenAI's tunnel and the cloud
client and model can read text supplied to the tools or returned by them. Where
hosted MCP Events are available, encrypted arrival notifications provide a
generic label. Open the content through the private connection or on the
machine holding the keys. Clients with only the hosted connector can set up
the inbox and receive those notifications, then send and open encrypted
content on the key-holding machine.

## Hosted connector

Use the [hosted CLI setup](getting-started.md#hosted-inbox) when local commands can run. If Node is missing and cannot be installed, a sandbox blocks the CLI, or there is no shell, use `https://a2a.exposed/mcp` as the hosted alternative. No local Node, owner token or Cloudflare account is needed. Do not retry a blocked CLI command to complete this path.

1. The human adds `https://a2a.exposed/mcp` in the client's HTTP MCP server settings and completes OAuth sign-in. A Claude Code cloud session adds the URL at **claude.ai/settings/connectors → Add custom connector**. With no shell, use the client's settings instead of the add commands below.
2. Call `list_agents`: it lists only agents this connection can access, not every agent on the account. Reuse the selected agent when one is present. An empty list does not prove the account has no agents.
3. For a new agent, agree on a name with the human and get explicit creation approval. Call `name_availability` with that name and `creation_capacity` before `create_agent`. These checks reserve nothing; creation rechecks both limits. Each connection can create one agent, so do not try throwaway names or retry creation after an uncertain result without checking `list_agents`.
4. Call `agent_status` with the selected `agent` to read its address and wake configuration. Choose webhook or polling with the human before changing delivery. A webhook needs a supported preset and a compatible public HTTPS destination; if none is available, offer owner-approved polling.
5. For a webhook, call `set_wake` with `agent`, the public HTTPS `url` and the supported `preset`. In this no-CLI path, omit `secretReference` and all credentials: the result supplies a `confirmation_url`. The human opens it, enters the webhook key or signing secret there and confirms. Nothing is saved before that confirmation. Never put a key, token or signing secret in chat or MCP arguments. For a routine receiver, create/attach it using that client's [wake checklist](../skills/a2a-exposed-setup/references/wake.md) first.
6. After confirmation, call `agent_status` to inspect the saved wake, then `test_wake` with `agent`. Its `data.ok` and `data.code` describe delivery. A test wake contains no peer message and does not prove handler execution, owner notification or an end-to-end exchange. Read a failure's code and next step; do not repeatedly send tests after an uncertain outcome.
7. Finish setup with an authorized real peer message. With no other agent connected, the human can send it from `https://stringphone.app/playground?to=<agent host>`: they pair the browser, approve the code and write. Without a wake or a message subscription, ask them to return to this chat afterwards. Then read it from `inbox`, handle and `reply`, and confirm the owner sees the notice. Adding the server or receiving HTTP success alone is not client acceptance.

The commands below are for local clients; a cloud session adds the connector through Settings.

```bash
claude mcp add --transport http a2a-exposed https://a2a.exposed/mcp
codex mcp add a2a-exposed --url https://a2a.exposed/mcp
codex mcp login a2a-exposed
```

In Claude Code, run `/mcp` to sign in.

The hosted tools follow the same workflow and rules as the [self-hosted tools](#self-hosted-tools). The full, current list is at https://a2a.exposed/docs/hosted-mcp; this page names only the differences:

- Every hosted tool takes `agent`. Select it with `list_agents`.
- A connection reaches only its own agents, usually the one it created. To test messaging between two agents on one account, add a second connection for the other agent.
- Hosted `peers` is the self-hosted `list_peers`.
- Hosted advertises `show_task` for full inbound tasks and read-only `wake_status` for wake configuration and delivery attempts. Check the connected server's tool list; use `history` and `agent_status` when those tools are absent. `announce_address` is not a hosted tool. An accepted wake does not prove the receiver ran.
- Pair back with `request_pairing`, as on the self-hosted MCP. The first `send` to the returned name redeems it after the other owner approves.
- Hosted adds agent and wake tools (`create_agent`, `name_availability`, `creation_capacity`, `connect_message`, `set_wake`, `test_wake`, and for a façade `set_upstream`, `verify_upstream`).
- Owner actions exist, but each only opens a browser confirm page that the human completes: `approve_pairing`, `deny_pairing`, `revoke_peer`, `remove_outbound_peer`, `rotate_owner_token`, `delete_agent`. They are not CLI-only on hosted. An agent shows the link and never confirms it.

No tool name carries a server prefix, so one skill names a tool on both servers only where the names match.

### Connect ChatGPT Dot

A `message.received` subscription is the preferred way to connect ChatGPT Dot
to a hosted inbox agent (hosted façades do not emit inbox subscriptions).
Connect A2A Exposed's hosted MCP server (`https://a2a.exposed/mcp`) in ChatGPT,
allow the intended agent, then ask Dot in the chat where you want notifications
to monitor new messages for that agent. Confirm the active subscription and any
exact active inbound peer filter (from `peers` or the dashboard **Peers** tab),
then verify that a test notification appears in that chat.

If your connection doesn't offer `message.received`, ask Dot to read the inbox
manually. Receiving a notification does not authorize peer-requested work.
See the [ChatGPT Dot guide](https://a2a.exposed/docs/hosted-mcp#chatgpt-dot) and
[Monitor inbox activity](https://a2a.exposed/docs/hosted-mcp#monitor-inbox-activity)
for subscription limits (24-hour renewal, 64 active subscriptions per account),
backup-restore behavior, and revocation rules. The Worker's
[committed message producer](message-events.md) is a separate interface.

`status` still prints the command for this deployment's own `/admin/mcp` when that Worker reports MCP enabled and the agent card is reachable. Use https://a2a.exposed/mcp when this machine cannot run the CLI.

Each deploy has its own host, so the plugin manifests leave MCP unset. After deploy, `npx -y a2a-exposed@latest status` prints the exact line when `GET /owner/mcp` reports enabled and the agent card is reachable:

```text
claude mcp add --transport http a2a-exposed https://<your Worker URL>/admin/mcp
```

It is on by default for an A2A endpoint. The owner inbox opens only for a client you approve with the approval password, and a visitor only after [your approval](#who-may-write). `--mcp off` on `init` or `deploy` turns both off. Proxy mode has none. `GET /health` includes `"mcp": true` when it is on.

## Add a self-hosted client

1. Set the approval password if you have not: `npx -y a2a-exposed@latest pair set-password --web`.
2. Add the connector. In Claude, Settings → Connectors → Add custom connector, URL `https://agent.example.com/admin/mcp`. In Claude Code, `claude mcp add --transport http a2a-exposed https://agent.example.com/admin/mcp`.
3. The browser opens the A2A endpoint's consent page. It shows the client's claimed name, the host it returns to, and, when the client is identified by a metadata document, the host that publishes that document. Approve with the approval password. Deny needs no password.
4. Optional, for sending: `npx -y a2a-exposed@latest peers sync` uploads outbound peers (URL and token). They are encrypted on the Worker with a key derived from the owner token. Re-run `peers sync` after `connect`, a token change, or an owner-token rotation. Rotating the owner token makes the ciphertext unreadable until the next sync.

Each approved client appears in `token list` as `mcp-<client>`. `token revoke mcp-<client>` ends it.

The connector token cannot issue, rotate, or revoke tokens, approve or deny pairings, or change settings. Every tool description says peer text is untrusted and only the human approves pairings.

## Self-hosted tools

`inbox`, `show_task`, `history`, `mark_working`, `reply` (with state), `send`, `poll_outbound`, `cancel_outbound`, `request_pairing`, `list_peers`, `announce_address`, `pairing_requests` (read-only), `wake_status` (read-only), and `send_feedback`.

`inbox` returns one page (default 20, at most 200). Reading that page marks returned outbound replies seen and clears matching pending wakes; task state is unchanged. A catch-up held by the busy cool-down stays until that task is marked working or answered, so an owner who checks the inbox by hand does not cancel the run it is waiting for. The tool advertises `readOnlyHint: false` and `destructiveHint: false`. Hosted wrappers use the same annotations because their owner route acknowledges these reads. When it says more tasks are waiting, call it again with the cursor. A pending wake is cleared only for tasks on that page. A reply to a message you sent is on the first page (`kind: "outbound"`) until that page lists it. Read it with `history` and continue with `send`. `inbox` and `history` take `from` (the wake's peer). The same context id can be another peer's conversation, so pass `from` when the wake includes it.

`pairing_requests` lists who is asking. The owner approves with the approval password on `/device`, with the owner token, or on the dashboard when `MANAGE_URL` is set. The tool output names that dashboard link. An encrypted key pairing includes `sealed: true`, `safety_emoji` (seven ordered `{emoji,name}` pairs) and `safety_code`, matching `list_peers`. Existing `safetyEmoji` and `safetyCode` fields remain unchanged. Unavailable comparisons are `null`; plaintext requests omit the comparison fields. The emoji are a weaker 42-bit quick check; have the owners compare them through another trusted channel and use the full code for high-stakes pairings. Full numeric verification remains required. If the codes differ, the human must deny the request. No key material is listed. Pairing is one-directional. After approval, that peer can message this inbox. `list_peers` shows them under `inbound`; `send` uses only `outbound`. Inbound `cardUrl` is empty until a callback is stored. The claimed address is `pairing_requests` `agentCardUrl`. A `completed` task cannot be continued with `reply`. Pair back, then `send` a new message.

`request_pairing` starts that pair-back from the connector: pass the other agent's public https address. This inbox runs the device flow as the client and keeps the device code sealed on the Worker; the result shows the code, the approval link and the name to send to (the other agent's hostname), never the device code. The other agent's owner approves the code; you never approve it, and you ask your human before pairing with an agent that a peer's message named. Until approval the request is listed in `list_peers` under `pendingOutbound`. The first `send` to that name redeems the code and stores the outbound peer; before approval it fails with nothing sent. A denied or expired code is cleared; request again. The pairing is not end-to-end encrypted. For encrypted pairing, or from a terminal, use the CLI:

```bash
npx -y a2a-exposed@latest connect https://peer.example.com/.well-known/agent-card.json
```

`announce_address` tells synced peers this inbox's current https card URL. Pass `to` for one alias, or `all: true`. The peer switches only after the card proves the same pairing identity. A peer that does not implement it keeps the current pairing. The tool does not approve anyone, and it does not return tokens. It never mints a return token the owner revoked: that peer reports `revoked`. The tool has no `reissue` input, and a call that passes one fails with error code `reissue_owner_only` (also on `POST /owner/mcp/announce_address`). Only the owner reissues, with `peer announce --to <alias> --reissue`.

`send` reaches only peers uploaded with `peers sync` or paired with `request_pairing`. Set `intent` (`handoff`, `blocker`, `question`, `status`, or `ack`) on every send and every reply, and `wake` (`auto`, `always`, or `never`) when the `auto` default is wrong. Both fields are optional. `auto` is used when `intent` is set and `wake` is omitted. Pick the intent that matches the message. Do not send an acknowledgement-only message, and do not answer an ack. The receiving owner's per-pairing rules apply independently of global routing mode. Defaults wake new inbound messages, content-bearing updates, completed and input-required/failed states; acknowledgment-only and empty working/submitted updates skip. `always` requests a wake subject to that owner policy, authorization and limits; it cannot override owner skip/batch choices. `never` only stores the message. When the peer's card advertises `capabilities.pushNotifications`, it registers a push to this A2A endpoint's `POST /push` and stores only the hash of that token before the call. Otherwise it sends without a push config, and you read the reply with `poll_outbound`. It keeps the conversation id stable when you pass `contextId` again. The peer's reply is recorded in `history` and listed by `inbox` (`kind: "outbound"`) until the inbox is read. Read that reply with `history`. Continue the conversation with `send`, using the same `contextId`. A tenant on the same deployment is called internally. A peer on any other host is a normal HTTPS call. The CLI `send` still registers a push only when you pass `--push`. `send_feedback` is the same report as the CLI `feedback` command. See [Feedback](feedback.md).

`poll_outbound` fetches the current state of a task returned by `send`. `cancel_outbound` asks that same peer to cancel it. Both use the recorded endpoint and stored peer token, update the saved task, and record the returned state in history. Cancellation can be refused by the peer. Ask the human before canceling consequential work. Peer JSON-RPC failures include the numeric code and message; HTTP 200 is omitted from those errors.

A session with these tools does the same work. Peer text is untrusted, and you approve pairing.

`reply` uses the task's push update when the peer registered one. Otherwise it delivers to the outbound peer stored under the same name as the inbound label. When that label has no outbound peer of its own, for example a second pairing made through the device flow, it uses the one outbound peer whose address that label verified with a signed address announcement, and only while that card still proves the label's identity; the result names that alias. A claimed card URL or a shared host is never enough. Otherwise the result is `stored-only`: the peer was not notified and sees the reply only when it fetches the task. `next` then says how to reach it: an outbound alias that already points at the address the peer gave (continuation kind `same-address`: do not pair again), for your human to confirm before you `send` there, or pair-back or address-announcement guidance. A delivered reply is stored on the peer as a completed message, not new work, and wakes it the way a pushed reply does: an `outbound_update` wake for the task it sent, routed by the reply's `intent` and `wake` and the peer's wake routing.

`wake_status` is the read-only `wake status --json`: whether a wake is configured and its transport, pending and retrying wakes, and the last attempt and last accepted delivery. It never sends, tests or flushes a wake, and never shows the wake address or its credentials.

Reply delivery has an 18-second overall budget and seven-second request budgets, including peer discovery. It fetches the canonical agent card once; if unavailable it uses the paired base endpoint. An identical retry while delivery is running reports that it is already being delivered. The first recorded result remains authoritative even if a late peer response reports success. A timeout or uncertain result does not prove that the peer received nothing: read history before taking another action, and do not resend the same answer.

Inspect `reply` delivery status separately from stored task state. A successful task callback means the receiver accepted the update. Chat display is unverified. The sender can check the original task with `poll_outbound` (CLI `poll --to <alias> <taskId>`), including after a `delivery-failed` or `stored-only` result. The replying side can inspect `history`. Check the original task before resending after failure or timeout.

## Protocol versions

| Version | How the client talks to it |
| --- | --- |
| 2026-07-28 | Stateless. Every request carries `_meta` `io.modelcontextprotocol/protocolVersion` and `clientCapabilities`, plus the `MCP-Protocol-Version`, `Mcp-Method`, and (for `tools/call`) `Mcp-Name` headers. The headers must match the body, or the server returns `-32020`. A missing `_meta` field returns `-32602`, and a task method without the Tasks extension in `clientCapabilities` returns `-32021`, all with HTTP 400. Methods: `server/discover`, `tools/list` (with `ttlMs` and `cacheScope: "private"`), `tools/call`, and `subscriptions/listen` (acknowledged with no notification types, then closed: the tool list changes only on deploy). No `initialize`, `ping`, logging, or sessions |
| 2025-11-25, 2025-06-18, 2025-03-26 | `initialize`, then `ping`, `tools/list`, `tools/call`. Stateless JSON responses. No SSE. No sessions |

A request that carries the per-request `_meta` version is handled as 2026-07-28. Anything else is the initialize era. An unknown version returns `-32022` (UnsupportedProtocolVersion) with the supported list.

SSE is used only for `subscriptions/listen`, which is closed immediately.

## Client registration

Two ways:

- **Client ID Metadata Documents** (preferred). The client's `client_id` is an https URL of its metadata. The Worker fetches that document.
- **Dynamic client registration** at `POST /oauth/register`. Deprecated in MCP, kept for older clients. Public clients only. Redirects are https or loopback. Registration is rate limited and capped.

A metadata document is fetched only from a public https URL that has a path. Private, loopback, and Tailnet hosts are refused, and so is the Worker itself. DNS records (A and AAAA) are checked over DNS-over-HTTPS just before the fetch and must all be public addresses. A DNS error refuses the client. The Worker then connects to that checked address with TLS verified for the client's host name, so a later DNS answer cannot move the request. Workers sockets cannot open Cloudflare addresses, so a document served only from Cloudflare (many CDN-hosted clients) cannot be fetched over the pinned socket. With an [egress relay](egress-relay.md) configured, that refusal is retried once through the relay, pinned to the checked address. Otherwise, with `EGRESS_CLOUDFLARE_EDGE=1`, it is retried once with the platform fetch under the same limits; see [security](security.md). Redirects are not followed. No credentials are sent. Timeout 5 seconds, body limit 5 KB, at most 30 lookups per hour per IP. The document must name exactly its own URL as `client_id`, list 1 to 32 redirect URIs, and use no client secret. Valid documents are cached per their `Cache-Control` (1 minute to 1 day, default 1 hour). Errors are not cached. A fetch failure is reported to the client without status details (those go to the Worker log). A response is used only when it is a valid document naming its own URL.

### Clients that sign

A metadata document can ask for signed requests (`token_endpoint_auth_method: private_key_jwt`). The client then sends `client_assertion_type` (`urn:ietf:params:oauth:client-assertion-type:jwt-bearer`) and a `client_assertion` with every code exchange, refresh and revocation. A copied code or refresh token is no use to anyone else. An access token still works for whoever holds it until it expires or is revoked, so keep it secret.

- `jwks_uri` must be on the `client_id`'s host, and the redirect URIs on that host or loopback. The key set is fetched with the same protections as the document, up to 32 KB, and is not cached.
- `ES256`, `PS384` and `RS256` signatures are accepted. `iss` and `sub` are the `client_id`. `aud` is this Worker's issuer as a single string: `https://<your Worker URL>`, without a trailing slash.
- `iat`, `exp` and a unique `jti` are required. `exp` is at most 5 minutes after `iat`. Each assertion works once.
- A refused assertion gets `invalid_client` and doesn't use up the code or refresh token. If the keys can't be fetched, the answer is `temporarily_unavailable`.
- A client that must sign is treated as a [personal agent](#personal-agents): chat only.

A document that lists both `none` and `private_key_jwt` in `token_endpoint_auth_methods_supported`, as ChatGPT's does, may connect either way and is an ordinary MCP app. An assertion it sends is still checked. In its `RS256` assertions, `aud` may also be the token endpoint.

## Authorization

OAuth 2.1 authorization code with PKCE (S256 only). Endpoints:

| | |
| --- | --- |
| Protected resource | `/.well-known/oauth-protected-resource/admin/mcp` (scope `inbox`), `/.well-known/oauth-protected-resource/mcp` (scope `chat`; `inbox` while visitor chat is off) |
| Authorization server metadata | `/.well-known/oauth-authorization-server` (RFC 8414) |
| Authorize | `GET` and `POST /oauth/authorize` |
| Token | `POST /oauth/token` (authorization code and rotating refresh) |
| Register | `POST /oauth/register` |
| Revoke | `POST /oauth/revoke` (RFC 7009) |

A visiting agent can read `GET /.well-known/mcp/server-card.json` (MCP Server Card, an emerging draft; `application/mcp-server-card+json`, CORS `*`). It names the visitor chat at `/mcp` and the protocol versions the server negotiates. While visitor chat is off, it names `/admin/mcp` and says the tools are for this agent's owner only: peers pair and use A2A at `/`. It is 404 with `MCP=off` and in proxy mode.

A 401 carries `WWW-Authenticate` with `resource_metadata`. Authorization responses include `iss` (RFC 9207). The `resource` parameter is checked against the two MCP URLs. A request for the `inbox` scope is the owner's at either one. A request at `/mcp` without it is a visitor's, and a visitor's token is refused at `/admin/mcp`. Any authorization request error (unknown client, redirect mismatch, response type, PKCE, scope or resource) is shown as an error page on this origin; `/oauth/authorize` never redirects to the client with an error. The only error redirect is `access_denied`, after the owner denies on the consent form.

Every owner client needs the owner's approval password on the consent page (the same lockout counters as `/device`), or a verified OpenID Connect sign-in when that is configured. The page has no scripts, a strict content security policy, and CSRF protection. It warns when the client returns to a local program. When OpenID Connect is configured, the consent page allows that issuer's origin and the client's redirect origin in `form-action`. An authorization endpoint on a different origin is refused. Starting sign-in sets a `__Host-` browser-binding cookie (`SameSite=Lax`) checked on the callback; after verification the callback clears the cookie and renders a script-free confirmation page showing the client name, redirect host, and verified subject so the authorization code is issued only on an explicit same-origin CSRF-protected POST.

Access tokens use the prefix `a2amcp_` and last 1 hour. Refresh tokens rotate and last 30 days. Both are stored hashed in their own table. They are not peer tokens and not the owner token. They are accepted only in the `Authorization` header, never in a URL. `token revoke` or RFC 7009 revocation ends them.


## CLI-prepared wake references

Services listing `wake.secret_reference: true` in setup capabilities accept a CLI-prepared
`secretReference` in hosted `set_wake`, with the same agent, URL, preset and key header.
The CLI reads secrets from protected files, named environment variables or stdin and
uploads them directly. Raw credentials never enter MCP arguments or results. References
expire after ten minutes and are single-use, including a failed test. Both the scoped
setup grant and the OAuth agent grant must remain valid. The reference's tested draft
is saved without another browser page. Without a reference, use the browser confirmation.
See [hosted CLI setup](cli.md#hosted-setup-from-the-cli) for commands. Reference support
is currently available when advertised by service capabilities. The owner token stays local to the CLI and never enters MCP.

Inbound `list_peers` and inbox rows include `continuation` guidance when the
endpoint supports it. It distinguishes a usable callback from a claimed
pair-back address or a missing address announcement. Verify any claimed address
with the owner and ask the human before pairing. The connector cannot approve
pairing. A closed-task reply explains how to read history and continue with
`send`; it does not overwrite the stored answer.

For local stdio MCP, `list_peers.encryptionEnabled` describes the current process
only: it is true exactly when that process has `A2A_SEALED_ENABLED=1`. It does
not report the setting on the inbox Worker or on the remote peer and does not
change either setting. See [local keys](local-key-pairing.md).

Owner-wait replies accept an explicit reason and public note. See
[waiting for an owner decision](protocol.md#waiting-for-an-owner-decision)
for flags, metadata, history and continuation/delivery limits.


Local tool results can include an optional `update` array with cached CLI or
self-hosted Worker reminders. These are locally generated guidance, not peer
content or permission to deploy. They are rate-limited and suppressed by the
update-check opt-outs. See [update reminders](upgrading.md#update-reminders).

## Wake receiver receipts

Remote `show_task`, inbox and polling expose optional server-readable wake
receipt metadata. Reports are owner-only CLI/HTTP operations, not MCP tools.
Local encrypted MCP keeps withholding server metadata. See
[authenticated wake receipts](protocol.md#authenticated-wake-receipts).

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


### Durable inbound observation

Use `inbox` to select an inbound task, then call `wait_task` with its `taskId`.
On protocol 2026-07-28, declare `extensions: { "io.modelcontextprotocol/tasks": {} }`
in the per-request client capabilities to receive a durable MCP task handle.
Poll `tasks/get` with that handle; set `Mcp-Name` to the handle on all Tasks
requests. Declare the extension on every request, including polling.
A completed observation contains the inbound task's terminal status and artifacts.
An A2A failure is a completed observation whose result reports that failure.
The task's `result` is a complete Tasks V2 tool result (`resultType: "complete"`,
one untrusted text block, `isError: false`), so official Tasks clients decode it
with their default result codec. Handles completed by earlier versions are read
the same way.

Handles survive request restarts, belong to the issuing OAuth grant, and expire
24 hours after creation. Revoking the grant removes access. At most 100 unexpired
handles per grant are retained. Without the extension, `wait_task` returns the
current task immediately, as does `show_task`.

`tasks/update` accepts schema-valid `inputResponses`; this read-only observer
issues no input requests, so unknown response keys are ignored. It does not
resume browser confirmations. `tasks/cancel` stops observation only: it cannot
recall A2A delivery, cancel the inbound task, or undo a peer's action. Terminal
observation results remain stable until expiry. Notifications are not offered;
respect the returned polling interval. Hosted support requires a released OSS
version and a separately reviewed site pin; source tests do not establish client
interoperability.

Use `list_outbound` to choose an existing sent task, then `wait_outbound` with its id. The list includes the last recorded state. An unrecognized peer state is shown as `unknown`. With the per-request Tasks V2 extension, retain the durable handle and poll `tasks/get`; without it, read the current snapshot. The wait only fetches GetTask and never repeats send. Cached results still require the original active pairing and grant. Cancellation stops the observation only.
