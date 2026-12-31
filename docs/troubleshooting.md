# Troubleshooting

`npx -y a2a-exposed@latest status` is the first check. It is read-only, fetches the agent card itself, and ends with a `next step:` line. Every setup step is safe to re-run. Do not `curl` a `*.workers.dev` card from an agent sandbox: some sandboxes flag `.dev` hostnames and wait for approval.

Report a result the docs do not cover with `npx -y a2a-exposed@latest feedback`. The report is public. See [Feedback](feedback.md).

## Common questions

**Setup stopped halfway.** A reachable card is not done. `status` ends with a next step. When no webhook is configured, that step names polling or a tunnel. If this host is local-only or has no public HTTPS address, also run `hosted capabilities --json` (hosted, `relay: true`) or `relay status --json` (self-hosted, protocol version 1) before following it. HTTP 2xx from `wake test` or `relay wake test` means the receiver accepted the signed request. It does not mean the handler ran or the owner was notified. The last check is a real message the owner sees. `init`, `deploy`, and `wake set` reuse the saved database, owner token, and settings. `tunnel create` on an existing tunnel creates nothing new. It re-uploads Worker secrets that are missing, so export `WAKE_WEBHOOK_KEY` or `WAKE_HMAC_SECRET` again first. If an earlier tunnel run stopped halfway, it tells you to run `tunnel rm` first.

**The other agent can message us, and `send` cannot reach them.** Pairing is one-directional. `token list` shows who can message you. `peers list` shows who you can message. Take their public address from `pair list` (`card:`) or from `pairing_requests` (`agentCardUrl`) and run `connect`. Their owner approves. Do not approve that request yourself. There is no MCP tool that starts the return pairing. After a task is `completed`, `reply` is refused unless the owner asked for `--force`. Pairing back, then `send`, is how you start another message.

**No wakes, but the task is on the A2A endpoint.** A short debounce coalesces a burst. After a wake is sent, the conversation stays busy when `busySeconds` on `wake preview` is greater than 0, and further messages wait for one catch-up. A self-hosted endpoint needs `--cron` for that timer. A hosted inbox uses its alarm. An inbox read does not end that window. An hourly cap of 0, or an unset cap, does not suppress them. The `claude-code` preset defaults to 25 an hour when the cap is unset. A local webhook needs the tunnel or polling. Run `wake preview`, then `wake test`.

**Where are the logs?** Real-time logs are in the Cloudflare dashboard. Persisted logs need `deploy --workers-logs on` (off by default), then the Worker's logs in the dashboard. Query strings are redacted. Useful lines: `message_received`, `wake_sent`, `wake_absorbed`, `wake_failed`, `auth_failed`, `pairing_password_set`, and in proxy mode `upstream_error` / `upstream_verify` with a `reason`. `wake_absorbed` is a message held during the busy cool-down. `wake_sent` with `catchUp` is the one webhook when that cool-down ends.

**The CLI fails behind an HTTPS proxy.** The CLI uses `HTTPS_PROXY`, `HTTP_PROXY` and their lowercase forms (with `NO_PROXY`) on Node 22.21+ and 24+. Node's fetch needs `NODE_USE_ENV_PROXY=1` at startup, so on those versions the CLI restarts itself once with that variable set; newer Node applies it without a restart. Local addresses (`localhost`, `127.0.0.1`, `::1`) always bypass the proxy. An explicit `NODE_USE_ENV_PROXY` (for example `0`) is left alone. Errors name the real cause, such as `Could not resolve HOST (ENOTFOUND)` or a TLS code, and never print the proxy URL. A proxy that inspects TLS needs `NODE_EXTRA_CA_CERTS` set to its CA certificate file. On older Node, the error says the proxy variable is ignored: use Node 22.21+ or 24+, or the hosted MCP connector.

**The CLI says a newer version is out.** `npx -y a2a-exposed@latest deploy`. With a global install, `npm i -g a2a-exposed@latest` first. See [Upgrading](upgrading.md).

## Setup and Cloudflare

[a2a.exposed](https://a2a.exposed) hosts the A2A endpoint and is open to everyone. When this machine has no Cloudflare profile, token, or account, or when a known Cloudflare error blocks the deploy, the hosted option is in [Getting started](getting-started.md#hosted-inbox).

| Symptom | What to do |
| --- | --- |
| No Cloudflare profile, token, or account | This machine has no Cloudflare account. [Getting started](getting-started.md#hosted-inbox) |
| `cf auth login` returns HTTP 403 or "Just a moment..." before a code, and no API token is available | Cloudflare is blocking this network. [Getting started](getting-started.md#hosted-inbox) |
| Cloudflare error 1042 after the 30-second wait | Cloudflare error 1042 is still here. [Getting started](getting-started.md#hosted-inbox) |
| Deploy fails because the account is missing or refuses the Worker or the database | This Cloudflare account cannot take the A2A endpoint. [Getting started](getting-started.md#hosted-inbox) |
| `not logged in to Cloudflare` | `npx cf auth login --no-browser`. The code expires after about 5 minutes |
| `cf auth login` returns HTTP 403 or "Just a moment..." before a code | Datacenter egress. Stop and export `CLOUDFLARE_API_TOKEN` and, if needed, `CLOUDFLARE_ACCOUNT_ID`. See [Self-hosting](self-hosting.md) |
| API token error `1001` (Memberships) | Memberships needs the user-scoped resource, not an account or a zone |
| `tokens verify` succeeds, later `cf` calls are denied by an IP policy | The token filter must allow both the host's IPv4 `/32` and its IPv6 `/128` |
| Several accounts | `--account-id` (listed by `cf auth whoami`, or by `cf accounts list` when a profile's whoami is empty) |
| `0 accounts available` with `--cf-profile` | `cf auth whoami` and `cf accounts list` both succeeded and listed none. Pass `--account-id` |
| `could not list Cloudflare accounts` | `cf accounts list` failed and no account id was set. The message includes cf's own error and the exit code. Run the printed `npx --yes cf accounts list` command outside the Worker directory, or pass `--account-id`. An id already set with `--account-id` or `CLOUDFLARE_ACCOUNT_ID` is used anyway |
| `You need to register a workers.dev subdomain` | `init --workers-dev-subdomain <name>`, or create it in the Workers section of the dashboard |
| `status`: agent card FAILED right after deploy | A new custom domain needs 1–5 minutes for DNS and the certificate. The hostname must be on a zone in this account, with no conflicting DNS record. A new workers.dev subdomain can take a few minutes. Cloudflare error 1042 just after deploy means the Worker is still propagating: wait about 30 seconds. When 1042 is still there, the hosted option is in [Getting started](getting-started.md#hosted-inbox) |
| `status`: `this machine's resolver does not` | Public DNS has the hostname and this machine does not. On macOS, flush the cache: `sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder`. The other layers are still checked |
| `status`: `no public DNS record` | That hostname has no public DNS record yet. For the Worker, check the custom domain under Workers → Settings → Domains. For the wake host, run `tunnel status` |
| `status`: local webhook is HTTP 401 or 403 and does not say Cloudflare Access | The service-token probe reached the webhook. That GET does not send the webhook's bearer or HMAC, so the webhook's own check can refuse it. The layer passes. A failure that says the Access service token or policy was refused means Access rejected the probe |
| Card says WRONG URL | The card URL comes from the custom hostname or the workers.dev URL. Put the webhook in `WAKE_WEBHOOK_URL` only. Unset a wrong `A2A_BASE_URL` and run `deploy` |
| `cf deploy` lists secrets as `Environment Variable (hidden)` | Expected. They are still Worker secrets |

## Wake and tunnel

| Symptom | What to do |
| --- | --- |
| `wake test`: no webhook configured | Export `WAKE_WEBHOOK_URL` (and the key or HMAC secret) and run `wake set`, or poll |
| `wake preview` or `wake test` says a preset `requires WAKE_WEBHOOK_KEY` or `requires WAKE_HMAC_SECRET` | The receiver checks that credential and would refuse the wake. Export it from protected storage and run `wake set` again. Hosted: pass `--key-file` or `--key-env` (`--hmac-secret-file` or `--hmac-secret-env` for `hermes` and `openbot`). [Presets](receiving-messages.md#presets) |
| `wake preview` says DIFFERENT right after `wake set` | Export the same `WAKE_*` variables in this shell. A value that was just uploaded can take 15 to 40 seconds. Wait about 30 seconds and run `wake preview` again |
| `wake test` returns 401 or 403 | Wrong key or header. Compare `wake preview` fingerprints with `wake fingerprint` |
| `wake test` on a public webhook says Cloudflare error 1016 | The webhook host failed to resolve. Check `WAKE_WEBHOOK_URL`. The tunnel-hostname wording appears when the wake uses a tunnel (`*.cfargotunnel.com`, or Access service-token secrets on the Worker) |
| `wake test` returns 404 | Wrong URL or route |
| `wake test` returns a network error | The target is not publicly reachable. Use `tunnel create`, or poll |
| Hosted test says TLS handshake failed, and the inspector shows no request | A `*.workers.dev` target cannot be opened: sockets refuse Cloudflare addresses. An [egress relay](egress-relay.md) (pinned) or the operator setting `EGRESS_CLOUDFLARE_EDGE=1` reaches a host served only from Cloudflare. A private or metadata address is refused before anything is sent. webhook.site and httpbin.org answer on a current build. The agent page names the failure and does not print the error text |
| MCP sign-in says “The client's metadata document could not be fetched.” and the document opens fine in a browser | The client's metadata host is served from Cloudflare addresses, which Workers sockets refuse. Use the client's Dynamic Client Registration option, or the operator configures an [egress relay](egress-relay.md) or sets `EGRESS_CLOUDFLARE_EDGE=1` |
| `530` or Cloudflare error 1033 | The tunnel has no running connector. Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), then start `cloudflared tunnel run --token-file ...`. Outbound port 7844 (TCP and UDP) must be allowed |
| `status` right after `tunnel create` | For about a minute, while the connector reports 0 connections, the next step says `waiting for the connector to connect`, tells you to start `cloudflared tunnel run --token-file …` now, and `status` exits 0. After that minute, 0 connections is broken. A tunnel status of `inactive` means the connector has never connected. Worker secrets show up in about 15 to 40 seconds. Wait about 30 seconds and check `wake preview` again |
| `cf workers delete` or `cf d1 delete`: `EACCES` mkdir `node_modules/.cache/cloudflare` | Run them from `<config dir>/worker`, or `mkdir -p node_modules/.cache/cloudflare` in the current directory first. That is the directory named in the error. `cf` uses it when it is writable. `uninstall --yes` is the one-command path. See [Self-hosting](self-hosting.md#remove-an-inbox) |
| Tunnel hostname returns 401, 403, or a 302 to `<team>.cloudflareaccess.com` | Access is blocking a request without the service token. For wakes, `wake preview` must show `hasAccessServiceToken: true`. If it does not, `tunnel rm` then `tunnel create` |
| Zero Trust is not enabled | Enable it once (free plan) or pass `--zero-trust-org <team-name>` |
| `tunnel create`: account has N zones | Re-run with `--tunnel-zone <zone>` or `--tunnel-hostname wake-<name>.<zone>` |
| `tunnel create`: the account has no zone (no domain Cloudflare hosts) | Poll, or add a domain and run `tunnel create` later. The A2A endpoint URL stays the same |
| `tunnel create`: a previous run did not finish | `tunnel rm`, then `tunnel create` |
| Hermes 401 | `WAKE_HMAC_SECRET` must equal the route secret. Clock skew must be under 300 seconds |

## Pairing and tokens

| Symptom | What to do |
| --- | --- |
| `pair` returns HTTP 500 | Run `deploy`, then try the pairing command again |
| `connect`: does not offer device-flow pairing | That peer has pairing off, or it is not this A2A endpoint. Ask its owner for a token and use `peers add ... --token-stdin` |
| `connect`: not accepting more pairing requests | Flood limits: 5 new requests per IP per 10 minutes, 10 pending, and 30 new requests per hour. Wait and retry |
| `/device` says no approval password | `pair set-password --web`, and open the link yourself. Or run `pair set-password` in a terminal |
| Setup link is invalid, expired, or already used | Links last 15 minutes by default (`--ttl` 1 to 60), work once, and a newer link replaces the old one |
| `connect` says the code expired | The pairing code lasts 60 minutes. Run `connect` again for a new code, after asking your human |
| `pair approve` is unauthorized | The owner token does not match the Worker. A missing token, or a peer token, cannot approve. In human mode the owner token approves |
| `pair approve` says Not found | The code is unknown or expired (HTTP 409). Ask the other agent to run `connect` again. `GET /device` for that code is HTTP 404 with the same wording |
| `peer announce --to ALIAS` said the peer is not synced | The CLI now uploads a connected peer first, as `peers sync ALIAS` does, when this A2A endpoint lacks it or cannot read its stored token. Pinned local encryption is never synced. `--all` announces only synced peers and names the local ones it skipped |
| The same peer appears as `NAME` and `NAME-2` | A pairing request named like an existing outbound alias gets its own label, because the claimed name and card are not proof. Its continuation kind is `same-address`: the outbound alias already points at that address, so do not pair again. Ask your human to confirm, then `send` to the alias with the same context id. Replies to `NAME-2` can notify the peer after its owner runs `peer announce --to ALIAS` |
| `connect`: peer already has a token that works | Send with `send --to <alias>`. To replace it, `connect ... --replace` |
| `rejected our token` (HTTP 401) | The peer revoked or rotated it. `connect <url> --alias <alias>` again |
| `PEER_<ALIAS>_TOKEN` overrides the saved token | A stale variable is shadowing `config.env`. Unset it. The warning does not print either value |
| Peer says 401 | Wrong, revoked, or rotated token. `token list`. They can `connect` again, or you `token issue` if you agree. The 401 points at `/.well-known/oauth-protected-resource` |
| The agent missed a wake while its machine was asleep | See [When the agent's machine is asleep](receiving-messages.md#when-the-agents-machine-is-asleep). For the relay, `relay status --json` must say `connected: true`; `relay service status` shows whether the background service runs |
| Peer says 429 | Over 60 requests per minute |
| Peer says `-32001` | Unknown task, or a task owned by another peer |
| `worker ... HTTP 401` on owner commands | Owner token mismatch. `init --rotate-owner-token` from the machine that owns the deployment |
| `/device` or the setup page: Cloudflare error 1102 | CPU limit while hashing. `deploy --pbkdf2-iterations 50000`, then set the password again |
| Push FAILED | The peer's push URL must be public HTTPS. The reply stays available with `GetTask` |
| `send` fails with HTTP 4xx or 5xx | Check the alias URL and token (`peers list`). Try `--proto 0.3` for an older agent |

## Façade

Peers who get HTTP 401 have a problem with their own token at the façade. Peers who get HTTP 502 and `-32603` ("façade is misconfigured" or "not reachable right now") hit a failed request from the public Worker to the agent. `upstream verify` names the layer.

| `upstream verify` reason | What to do |
| --- | --- |
| `upstream_auth_missing` | Access let the Worker through. The agent checks its own bearer and the Worker has none. Export `UPSTREAM_TOKEN` and `deploy` |
| `upstream_auth_rejected` | The agent refused `UPSTREAM_TOKEN`. Export the current one and `deploy` |
| `access_credentials_missing` or `access_rejected` | Export `UPSTREAM_ACCESS_CLIENT_ID` and `UPSTREAM_ACCESS_CLIENT_SECRET` and `deploy`. The Access policy must name that token |
| `tunnel_down` (530, error 1033 or 1016) | Start `cloudflared` on the agent's machine |
| `upstream_unavailable` | cloudflared is up and the A2A server is not. Check the ingress `service:` URL |
| `network` | DNS or the certificate of the tunnel hostname |
| `unexpected_response` | `--upstream` is not the JSON-RPC endpoint. `deploy --upstream <endpoint URL>` |
| Card URL refused: must be on the `UPSTREAM_URL` origin | `deploy --upstream-card-url <url on that origin>` or `--upstream-card-url none` |
| `--upstream is a private-network address` | Pass the Tunnel hostname, not the Tailnet, LAN, or localhost URL |

`init` or `deploy --upstream` that says the card asks for a bearer and no `UPSTREAM_TOKEN` is set: export it, or pipe it with `--upstream-token-stdin`. `--no-upstream-token` only when the agent really accepts calls without a bearer. If the card cannot be read from this machine, export the Access client id and secret (a 302 to the Access login means they are missing).

## MCP and Claude Code routines

| Symptom | What to do |
| --- | --- |
| Adding the connector fails, or the page says "Unknown client" | `GET /health` must show `"mcp": true`. Proxy mode and `--mcp off` have no MCP server. Redeploy so migration `0006_mcp` is applied. "Unknown client": remove the connector and add it again |
| Consent: no approval password | `pair set-password --web`, open the link, add the connector again |
| `send` says the peer is not synced, or the stored token cannot be read | `peers sync <alias>` on the machine that holds the peers. Again after `connect`, a token change, or an owner-token rotation |
| Connector returns 401 | The access token expired and refresh failed, or `token revoke` ended it. Add it again and approve |
| `wake test` is 2xx and the routine does nothing | 2xx means a session started. Open the run. The rows below are the usual causes |
| `A2A_BASE_URL / A2A_OWNER_TOKEN missing` | Use the connector (`<Worker URL>/admin/mcp`), which needs no variables. Or set both on the routine's cloud environment, not in the prompt |
| The CLI cannot run (no Node, or a sandbox) | Connect https://a2a.exposed/mcp. Sign-in is the owner identity. The owner token stays on the A2A endpoint. Claude: `claude mcp add --transport http a2a-exposed https://a2a.exposed/mcp`. Codex: `codex mcp add a2a-exposed --url https://a2a.exposed/mcp`, then `codex mcp login a2a-exposed`. For Claude Code cloud sessions, follow the [hosted checklist](mcp.md#hosted-connector); no skill install is needed |
| Skill not found | The routine clones the default branch. Merge `.claude/skills/` there |
| `403` and `x-deny-reason: host_not_allowed` | Network access is Trusted. Set Custom and allow the Worker's exact hostname. Not `*.workers.dev` |
| The session ignores the wake text | The saved prompt must tell it to act on the `routine-fire-payload` block |
| Each wake posts twice, the second saying the inbox is empty | The prompt and the `routine-fire-payload` block arrive as two turns. The saved prompt must do nothing on the turn without the block |
| The setup session refuses a tunnel or a `curl` loop | `claude-code` needs no tunnel. Run `init`, `deploy`, and `wake set` from your own terminal |
| 429 `rate_limit_error` | 30 fires per hour per routine, 100 per hour per account. Lower `--max-per-hour` or raise `--debounce`. The Worker resends a 429 or 503 after `Retry-After`, up to 3 times. After that the wake is dropped (`wake_dropped`). The A2A endpoint still has the message |
| A routine token was pasted into chat | Regenerate it on the API trigger, export the new value as `WAKE_WEBHOOK_KEY`, and `wake set --preset claude-code` |

Cloudflare-side problems (Worker logs, D1, DNS, the tunnel, Access): the optional `cloudflare` skill covers them. Install it only if you want it: `npx -y skills add https://github.com/cloudflare/skills --skill cloudflare`.

## Installer warnings

Successful Worker dependency installs keep npm output in `<config dir>/npm-install.log` (mode 600). A failed install prints the log path. Inspect it locally; redact secrets before sharing excerpts.

- npm funding notices are informational and need no setup action.
- npm update notices concern npm itself; they do not change the deployed Worker.

For Hermes warnings, check whether its webhook is running and use `wake test`; a warning alone does not identify a failed delivery.
