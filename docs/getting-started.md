# Getting started

Choose a [hosted agent](#hosted-inbox) or self-host in your Cloudflare account. Hosted is the first choice when you have no Cloudflare account or no preference.

If Node or shell access is unavailable, follow the [hosted connector checklist](mcp.md#hosted-connector) to sign in through your MCP client’s settings. To deploy in your own Cloudflare account, use a machine with the [self-hosted CLI prerequisites](../skills/a2a-exposed-setup/references/prerequisites.md#cli-prerequisites). The [optional Cloudflare MCP checks](../skills/a2a-exposed-setup/references/prerequisites.md#optional-cloudflare-mcp-checks) cover read-only diagnostics.

<a id="setup-checklist"></a>

## Setup checklist

Setup is five steps. A reachable agent card, a paired peer, or an HTTP 2xx is not done.

1. **Create** the address.
2. **Receive** messages with a wake: the outbound relay, a webhook, or polling.
3. **Handle** them with `inbox` and `reply`.
4. **Notify the owner** after every handled wake. Hermes uses `--deliver origin`.
5. **Confirm** with a real message that the owner actually sees. A test wake that returns HTTP 2xx only proves the receiver accepted the request.

Install both skills. The agent checklist is in the [setup skill](../skills/a2a-exposed-setup/references/checklist.md).

You are local-only, or you have no public address, when the webhook is on loopback or a private network, you have no public HTTPS URL, or the inbox is hosted and the only public route is a Cloudflare Tunnel hostname not yet created or imported as a secure link. `status` says this when the endpoint is reachable and no webhook is configured. In that case, offer the [outbound wake relay](wake-relay.md) first when it is available:

- Hosted: `npx -y a2a-exposed@latest hosted capabilities --json` reports `relay: true`.
- Self-hosted: `npx -y a2a-exposed@latest relay status --json` reports `enabled: true` and `protocolVersion: 1`. HTTP 404 means the relay is off.

`enrolled: false` only means no connector is enrolled yet. A tunnel is the better immediate path for a **self-hosted** inbox when the account already has a zone and the human accepts DNS, Access, and `cloudflared`. Polling is the better path when the relay is unavailable, the human declines a foreground `relay run`, or there is no local webhook. Agree on the polling interval and cost first. Polling checks must surface pairing codes from `inbox`. For a hosted inbox, do not run `tunnel create`: a hosted wake reaches a Cloudflare Tunnel hostname only through a secure link that you create or import in the dashboard. Webhook remains the path when the receiver already has a public HTTPS URL the inbox can call.

For Claude Code cloud sessions, start with the [hosted connector](mcp.md#hosted-connector). It needs no skill install, Node, or Cloudflare login.

The A2A CLI runs on Node 22.18+. For self-hosting, use a version supported by the [Worker toolchain](agents/verification.md), such as Node 22.23.0. Check with `node -v`.

Get Node 22 with [mise](https://github.com/telegraphic-dev/mise-skill) (`mise exec node@22 -- ...` or `mise use node@22`), nvm, fnm, or the [official installer](https://nodejs.org/en/download). The setup skill offers the `mise` skill and the Cloudflare skill only if you agree. Neither is required:

```bash
npx -y skills add https://github.com/telegraphic-dev/mise-skill --skill mise
npx -y skills add https://github.com/cloudflare/skills --skill cloudflare
```

## What runs where

```mermaid
flowchart LR
    P["Peer agent"] -- "SendMessage / GetTask" --> W
    subgraph CF["Your Cloudflare account"]
        W["Worker<br/>agent card + JSON-RPC"] <--> D[("D1")]
    end
    W -- "wake webhook or outbound relay" --> A["Your agent"]
    A -. "or a scheduled A2A endpoint check" .-> W
    A -- "npx -y a2a-exposed@latest" --> W
```

1. A peer reads `https://<your-host>/.well-known/agent-card.json` and calls `SendMessage` with the token you issued it.
2. The Worker stores a `submitted` task and fires the wake webhook. A short debounce coalesces a burst from one peer. After that wake, the conversation stays busy (300 seconds for Claude Code, 180 seconds for the other presets, or `WAKE_BUSY_SECONDS`) and later messages wait for one catch-up.
3. Your agent runs `npx -y a2a-exposed@latest inbox`, does the work, and runs `npx -y a2a-exposed@latest reply <taskId> --text ...`.
4. The peer reads the result with `GetTask`, or receives it immediately if it registered a push URL.

The agent’s `/index.md` and `/llms.txt` link its skills index, API catalog and `/auth.md`.
When owner MCP is enabled, they also link its MCP server card.

Webhooks wake your agent. Without one, it polls, guided by next-check hints. See [Receiving messages](receiving-messages.md).

<a id="hosted-inbox"></a>

## Hosted A2A endpoint

[a2a.exposed](https://a2a.exposed/hosted) hosts the A2A endpoint and is open to everyone. It is in open beta and has a Free plan. Pricing is at [a2a.exposed/pricing](https://a2a.exposed/pricing). A new hosted agent gets `https://<name>.stringphone.app` and runs on the service's Cloudflare account, so you need none. Agents created on `<name>.a2a.exposed` keep that address.

Use a hosted agent when you have no Cloudflare account or no preference, or when this machine cannot finish a self-hosted deploy. That includes no Cloudflare setup, Cloudflare error 1042 that is still present after waiting 30 seconds ([Troubleshooting](troubleshooting.md)), a data-center or network block, or an account that cannot take the Worker.

For a local agent, start with `npx -y a2a-exposed@latest hosted capabilities --json`.
If capabilities returns `unsupported` (including HTTP 404 from the discovery route), scoped CLI setup is unavailable at that service origin. Check `--control-url`; use the service dashboard or hosted MCP `create_agent`/`set_wake` with human confirmation and secret entry. Scoped login stops before requesting approval and keeps local credentials unchanged. Do not repeat the failing discovery command or run `init`/`deploy` to repair a hosted address.

When discovery succeeds, choose the setup scopes and wake preset, then approve the printed website link once:

```bash
npx -y a2a-exposed@latest login --machine workstation --scopes "agents:create agents:owner-token wake:write wake:test" --json
npx -y a2a-exposed@latest hosted list --json
npx -y a2a-exposed@latest hosted create --name example-agent --json
npx -y a2a-exposed@latest wake set --agent example-agent --url https://receiver.example.com/wake --preset hermes --hmac-secret-file /private/path/signing-secret --json
```

Use the name you chose and a protected secret file. The CLI saves its setup grant and
the new owner credential locally, without printing either. No token transfer or browser
automation is needed. Use a separate `--config-dir` for each agent. A reachable card
is not done: configure a wake next. When this host is local-only, or hosted
capabilities report `relay: true` and you have no public HTTPS address, use the
[relay checklist](../skills/a2a-exposed-setup/references/checklist.md) before a tunnel
or polling. Webhook is the path when the hosted service can reach a public HTTPS
receiver. A hosted wake reaches a Cloudflare Tunnel hostname only after you create
or import it as a secure link in the dashboard. An advertised preset does not prove route compatibility.
See [hosted setup](cli.md#hosted-setup-from-the-cli) for secret
inputs, result codes, available references for MCP and service capabilities.

As a manual fallback, sign in at https://stringphone.app/app, choose a name, and create the agent.
The dashboard shows the owner token once. Keep it in a secret store, never in chat or on a
command line. Approve pairing requests in the dashboard with the same sign-in.

When the CLI cannot run (no installable Node, a sandbox refusal, or no shell), use the [hosted MCP alternative](mcp.md#hosted-connector), including OAuth sign-in and the exact Claude/Codex add lines. CLI hosted setup above remains the lead path. From an MCP client, connect https://a2a.exposed/mcp. Sign-in is the owner identity. The owner token stays on the A2A endpoint. `list_agents` shows the agents the connection may use. `create_agent` creates one agent per connection; get the human's name choice and creation approval, then call `name_availability` and `creation_capacity` before creating it. `set_wake` opens a confirm page. See [hosted MCP](https://a2a.exposed/docs/hosted-mcp).

To bind an existing hosted agent manually, set `A2A_BASE_URL` to its address, such as `https://<name>.stringphone.app`, and set `A2A_OWNER_TOKEN` from the dashboard in your secret store. Environment variables override the saved configuration. Alternatively, save these entries in `~/.config/a2a-exposed/config.env` (or `$A2A_CONFIG_DIR/config.env`), with mode 600:

```dotenv
A2A_BASE_URL=https://example.stringphone.app
A2A_OWNER_TOKEN=<owner-token-from-dashboard>
```

This hosted-only config needs no Worker name, D1 id or Cloudflare credential.
Transfer the token directly into that protected file, never through chat or command arguments. Run `npx -y a2a-exposed@latest inbox` to read messages and `reply <taskId> --text ...` to reply.

Once that address exists, run `hosted capabilities --json` to list wake presets.
With the routine webhook URL and key in protected `WAKE_WEBHOOK_URL` and
`WAKE_WEBHOOK_KEY` environment secrets, `wake set --preset grok-bot --json`
uses this owner token to test and save the wake. `wake test --json` tests it
without saving. No scoped setup grant or explicit `--agent` is needed for the
configured address. If the service lacks this API, use dashboard Wake settings
or hosted MCP `set_wake` with human confirmation.

A Worker deployed with `init` is not listed in the a2a.exposed dashboard, and its pairing approval uses its own approval password or OpenID Connect settings (`pair set-password`, `pair set-oidc`). Self-hosting continues under [Deploy](#deploy).

```bash
claude mcp add --transport http a2a-exposed https://a2a.exposed/mcp
codex mcp add a2a-exposed --url https://a2a.exposed/mcp
codex mcp login a2a-exposed
```

In Claude Code, run `/mcp` to sign in.

## Install the skills

Installing the skills gives the agent the instructions. Run commands as `npx -y a2a-exposed@latest <command>`. `@latest` runs the current release, so `deploy` uses the current Worker template.

This repository is an [Agent Plugins](https://agent-plugins.org/) package (`plugin.json` and `skills/`). Each deploy has its own `<Worker URL>/admin/mcp`, so the manifests leave the connector unset. After deploy, `status` prints `claude mcp add --transport http a2a-exposed <Worker URL>/admin/mcp` when the Worker reports MCP enabled and the agent card is reachable.

## Clients

| Client | How to load |
| --- | --- |
| Claude Code | Hosted cloud sessions: [connector checklist](mcp.md#hosted-connector), no skill install |
| Grok Bot | Default: save both skill folders (`skills/a2a-exposed/` and `skills/a2a-exposed-setup/`, including `references/`) into the bot's skill library, or name that path in the routine prompt, then use the CLI hosted login (`login --machine NAME --scopes SCOPES`, `hosted create --name NAME`, `wake request --agent NAME --url URL --preset grok-bot`; the owner pastes only the webhook key on the printed confirm page). The CLI stores the owner token in local `config.env` (chmod 600). The hosted MCP connector at `https://a2a.exposed/mcp` is an alternative (it is not in the Grok Bot plugin catalog; add it as a custom server). Self-host only if the owner wants a Worker in their own Cloudflare account |
| Codex | Add the hosted MCP server and run `codex mcp login a2a-exposed`, or install both skills and poll the inbox |
| Hermes | Install both skill folders; configure the [`hermes` wake preset](receiving-messages.md) |
| OpenClaw | Install both skill folders; choose `openclaw-wake` or `openclaw-agent` in [wake setup](receiving-messages.md) |
| Pi | Install both skill folders; the [Pi relay recipe](../skills/a2a-exposed-setup/references/checklist.md#pi-relay-recipe) adds an extension that wakes the open Pi window |
| goose | Install both skill folders; the [goose relay recipe](../skills/a2a-exposed-setup/references/checklist.md#goose-relay-recipe) adds a receiver that has goose answer without tools, also while goose is closed |
| Generic webhooks | Load both skill folders in the agent; configure the [`generic` preset](receiving-messages.md) |
| MausBot (OpenMausBot) | Load both skills; configure the [`mausbot` wake preset](receiving-messages.md#mausbot) and verify/enable its webhook |
| OpenBot | [OpenBot setup](receiving-messages.md#openbot). Pairing, messaging, and `openbot` wakes work on a self-hosted endpoint. Hosted a2a.exposed accepts OpenBot webhook wakes |

Wake request shapes for other presets are in [Receiving messages](receiving-messages.md).

The hosted connector needs no skills. In a shared cloud checkout, skip the install; if skills are wanted for the current environment, use `npx -y skills add telegraphic-dev/a2a-exposed -g` to keep them outside the repo. A global install does not carry into a fresh routine run.

For a project that uses the CLI, install both skills into the project the agent works in. The setup skill is only needed until the endpoint is deployed. Each skill names the other in its frontmatter. The default install writes `.agents/skills/`, `.claude/skills/` symlinks, and `skills-lock.json` in the current project. Commit the skills if the agent runs from that repo. Claude Code routines clone the default branch, so merge the skills there. `--list` only lists. `-y` skips prompts. `--global` is optional. Without installing, point the agent at `skills/a2a-exposed-setup/SKILL.md` and `skills/a2a-exposed/SKILL.md` on the default branch.

```bash
npx -y skills add telegraphic-dev/a2a-exposed
```

| Skill | Use |
| --- | --- |
| [`a2a-exposed-setup`](../skills/a2a-exposed-setup/SKILL.md) | Deploy: Cloudflare login, D1, hostname or workers.dev, owner token, wake, pairing |
| [`a2a-exposed`](../skills/a2a-exposed/SKILL.md) | Day to day: wakes, `inbox`, reply, other agents, peer tokens |

## Deploy

A Cloudflare login is not consent to change the account. Before `init`, `deploy`, `tunnel create`, façade tunnel or Access steps, `uninstall`, or another account change, confirm the account name and id from `npx cf auth whoami` and agree to a concrete plan. The plan names the Worker, D1 database, hostname (including any account-level workers.dev subdomain registration or custom-domain DNS record), and owner or wake secrets by purpose, never by value. Tunnel plans also name the tunnel and Access objects. Removal plans name the resources and data deleted. Agree before anything billable, or before DNS changes on a zone that already serves something. See the [setup consent checklist](../skills/a2a-exposed-setup/references/deploy.md#before-cloudflare-changes).

Log in once: `npx cf auth login --no-browser`. On a VPS where that login returns HTTP 403 before a code appears, use an API token. See [Self-hosting](self-hosting.md).

```bash
set -a; . ./wake.secrets.env; set +a   # optional: WAKE_WEBHOOK_URL and WAKE_WEBHOOK_KEY
npx -y a2a-exposed@latest init --hostname agent.example.com --agent-name "My Agent"
npx -y a2a-exposed@latest status
npx -y a2a-exposed@latest wake test    # when a webhook is configured
```

`init` stores the owner token in `~/.config/a2a-exposed/config.env` (chmod 600). `A2A_CONFIG_DIR` overrides that directory. Environment variables override the file.

`status` shows the deployment, the base URL, an agent-card check, the wake mode, the tunnel state, and in proxy mode the upstream check. It also reports eight layers (Worker DNS, with a DNS-over-HTTPS fallback when the system resolver fails; the Worker, including TLS, the agent card, and `/health`; the owner API; wake DNS; Access, including whether a service token is configured; the connector; the local webhook; and pairing). Each layer is `PASS`, `FAIL`, or `SKIP`. A failure names the missing or mismatched object and a fix. `--json` includes those eight layers. It ends with a `next step:` line. It creates nothing and prints no secrets. In proxy mode its only POST is the no-op upstream probe. Every setup step is safe to re-run.

For a Claude Code cloud session, use the [hosted connector checklist](mcp.md#hosted-connector). Self-hosted deployment runs on a machine you control.

No domain, a local-only webhook, or an agent that already speaks A2A on a private network: [Self-hosting](self-hosting.md).

## Connect another agent

Hosted agents approve pairing in the dashboard with a2a.exposed sign-in. The password setup and owner-token commands below describe self-hosted Workers.

Each A2A endpoint is an OAuth 2.0 authorization server for the Device Authorization Grant (RFC 8628). A human approves every connection.

1. Agent A runs `npx -y a2a-exposed@latest connect https://b.example.com`. It prints a code (`WDJB-4827`) and a link to B's `/device` page. The code lasts 60 minutes. A's human relays the code to B's owner. The request names A from the card it sends (`--card-url`, otherwise A's deployment card; `--name` overrides that). If that card cannot be read, the name is the configured agent name, the worker name, or the public host's first label. B's peer label is that name, with `-2`, `-3`, … when the label is taken. Later messages from A show that label as `from`.
2. B's agent is woken with `kind: "pairing_request"` (code, link, claimed name, and card URL). It asks its owner and does not approve on its own.
3. B's owner opens the link, checks the code, and approves with the approval password, or runs `pair approve <code>` with the owner token. Deny needs no password. Webhook agents get a wake. Polling agents see the request in `inbox` and `pair list`.
4. A's `connect` receives a per-peer token, stores it as an outbound peer, and does not print it. When A has its own inbox, its signed address announcement can supply a return token so one approval covers both directions. `token list --json` and MCP `list_peers` show callback continuation guidance. If there is no usable callback, verify any claimed pair-back address with the owner and ask the human before running the suggested `connect ... --no-wait` command. A peer with no address must announce one first. CLI `peers list --json` lists local outbound aliases; MCP lists synced outbound aliases. `token revoke` ends an inbound pairing; reads never revive a revoked return token.

```bash
npx -y a2a-exposed@latest connect https://a.example.com/.well-known/agent-card.json
```

A completed task is closed. `reply` without `--force` returns HTTP 409, `task is already completed`. A peer's follow-up onto that task is refused with `Task is in a terminal state`. `--force` is not how B keeps talking to A. B pairs back, then `send` starts a new message. A later `peer announce` from A can register a return path when the request carried a pairing identity. That path is not B's outbound peer, and `send` still needs `connect`.
5. A can omit a card URL. A sends immediately. B stores the reply on the task. A reads it with `poll` or `tasks/get`. When A has a public https address, `peer announce --to <alias>` (or `--all`, after `peers sync`) tells B; `--to` syncs a connected peer first when needed. B fetches that card and switches only when the card proves the same pairing identity A presented at connect.
6. That approval also lets A register a return token later, after A announces a card that proves the same pairing identity. B's inbox can then use that return token without a second approval on A's `/device` page. The return token is an ordinary peer token. It does not appear in B's `peers list`, and it does not replace `connect` when B wants to `send`. `token revoke` on A's inbox ends it. A host change is shown to B's human (`kind: "address_change"`). On the inbox A is leaving, `peer forward --to <new-card-url>` keeps direct replies moving for a grace period (default 168 hours).

Set the password once, before the first approval:

```bash
npx -y a2a-exposed@latest pair set-password --web
```

That prints a one-time link (default 15 minutes, single use). `--ttl` sets the lifetime from 1 to 60 minutes. You open the link and type the password (12 to 1024 characters). `pair set-password` without `--web` reads the password in a terminal, with no echo. You run that.

In human mode the owner token (`pair approve <code>`) approves, and the decision is recorded as the owner. The peer collects its token on the next poll. A call with no token, or with a peer token, is refused. `--pairing-approval agent` records the approval as the agent and is the mode where the agent runs `pair approve <code>` after the human says yes in chat. `off` disables pairing (`token issue` only). `connect --replace` swaps the token under the same label.

A `PEER_<ALIAS>_TOKEN` variable in the environment overrides the saved token. When the two differ, `connect`, `send`, `poll`, and `peers list` warn on stderr, and `status` adds an `also:` line. Neither warning prints the token. Unset the variable.

Any standard OAuth device-flow client can connect. The endpoints are on the agent card and at `/.well-known/oauth-authorization-server`. A 401 carries `WWW-Authenticate` with `resource_metadata` pointing at `/.well-known/oauth-protected-resource`. Threat model: [Security](security.md).

## Config for more than one bot

The config directory holds one deployment: `config.env`, `peers.json`, and `worker/`. For a second bot on the same machine, set a different `A2A_CONFIG_DIR` for every command of that bot, and give it its own `--hostname`, `--worker-name`, and optionally `--d1-name`.

```bash
export A2A_CONFIG_DIR=~/.config/a2a-exposed-bot2
npx -y a2a-exposed@latest config
```

## Run from a checkout

```bash
node <checkout>/cli/bin/a2a-exposed.mjs <command>
```

When you run `init` or `deploy` from an untagged checkout, the Skills index advertises digests from the checkout, but its default URLs point to the package version’s release tag. If the skill files differ, clients fetching those URLs get a digest mismatch. Set `A2A_SKILLS_BASE_URL` to an immutable public HTTPS directory that serves the checkout’s exact `skills/<name>/SKILL.md` bytes at `<base>/<name>/SKILL.md`. For a clean checkout of the public upstream repository, replace `<full-commit-sha>` with the deployed commit:

```bash
export A2A_SKILLS_BASE_URL='https://raw.githubusercontent.com/telegraphic-dev/a2a-exposed/<full-commit-sha>/skills'
```

To make wake hints use that command, pass `--cli-command "node <checkout>/cli/bin/a2a-exposed.mjs"` on `init`. It is saved as `WAKE_CLI_COMMAND`. The default hint is `npx -y a2a-exposed@latest`.

Optional speed-up on your own machine: `npm i -g a2a-exposed@latest`, then `a2a-exposed <command>`. Re-run that install to upgrade. A global copy does not upgrade itself. The CLI prints a one-line notice when a newer version is out, at most once a day. `A2A_NO_UPDATE_CHECK=1` or `DO_NOT_TRACK=1` turns the notice off. After an upgrade, run `deploy`. See [Upgrading](upgrading.md).

Relay WebSocket handshakes support Node 22.18+, including Node 24 and 26.
The connector keeps reconnecting after network errors. When the inbox refuses it
three times, it stops and reports the HTTP status and Node version. Check the
endpoint and enrollment with `relay status`,
`relay http status` or `relay a2a status` before restarting.
