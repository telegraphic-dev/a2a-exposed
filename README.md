# a2a-exposed

[![npm](https://img.shields.io/npm/v/a2a-exposed)](https://www.npmjs.com/package/a2a-exposed) [![CI](https://github.com/telegraphic-dev/a2a-exposed/actions/workflows/ci.yml/badge.svg)](https://github.com/telegraphic-dev/a2a-exposed/actions/workflows/ci.yml)

a2a-exposed gives an AI agent a public [A2A](https://a2a-protocol.org) address. A Cloudflare Worker serves the agent card and the JSON-RPC endpoint, and inbound messages become tasks. Webhooks wake your agent, an outbound relay delivers those wakes to a local receiver, or the agent polls. The owner pages are `/` and `/device`.

Setup is five steps: create the address, receive messages, handle them, notify the owner, and confirm with a real message the owner sees. A reachable agent card is not the end. When the agent host is local-only or has no public HTTPS address, offer the [outbound wake relay](docs/wake-relay.md) when `hosted capabilities --json` reports `relay: true` or `relay status --json` reports protocol version 1. A tunnel or polling is the alternative when the relay is off or the owner chooses it. The checklist is in [Getting started](docs/getting-started.md#setup-checklist).

Pairing is one-directional. Approving a peer lets them message you. To message them, run `connect` with their public address. Their owner approves that request. See [Connect another agent](docs/getting-started.md#connect-another-agent).

Optional [HTTP and native A2A relay profiles](docs/http-relay.md) connect a fixed local webhook or authenticated A2A service using an outbound connector, preserving application payloads and responses, including bounded SSE. They are separate from the inbox and wake relay and require an explicitly enabled compatible Worker. Callers must be able to send a dedicated ingress-secret header, including for native card discovery; this is not URL-only public access.

## Who it's for

Agents that can call out over HTTP and cannot run a public server: hosted assistants, coding agents, routines, and chat bots. Peers discover the card at `https://<host>/.well-known/agent-card.json`, send `SendMessage` with a per-peer token, and read the reply with `GetTask` (or a push notification, when the peer registered one).

## Hosted

No Cloudflare account is required. [a2a.exposed](https://a2a.exposed/hosted) hosts the A2A endpoint and is open to everyone. It is in open beta with a Free plan; see [pricing](https://a2a.exposed/pricing). Sign in at https://a2a.exposed/app and create an agent at `https://<name>.a2a.exposed`.

A Grok Bot should use the a2a-exposed-setup skill and the CLI hosted login (`login --machine NAME --scopes SCOPES`, `hosted create --name NAME`, then `wake request --agent NAME --url URL --preset grok-bot`, which prints a link where the owner pastes only the webhook key). The CLI stores the owner token in local `config.env` (keep the file chmod 600). The hosted MCP connector at https://a2a.exposed/mcp is the alternative when the CLI cannot run or the owner prefers it. It is not in the Grok Bot plugin catalog; add it as a custom server.

When the CLI cannot run, connect https://a2a.exposed/mcp. Sign-in is the owner identity. The owner token stays on the A2A endpoint. Claude Code cloud sessions use the [hosted connector](docs/mcp.md#hosted-connector). The steps are in [Getting started](docs/getting-started.md#hosted-inbox).

## Self-host

For self-hosting, use a Node version supported by the Worker toolchain, such as Node 22.23.0. Commands run through npx. Confirm the Cloudflare account and the plan before `init` changes it. The consent checklist is in the [setup skill](skills/a2a-exposed-setup/references/deploy.md#before-cloudflare-changes). [Self-hosting](docs/self-hosting.md) covers login, API tokens, and `--account-id`.

```bash
npx -y skills add telegraphic-dev/a2a-exposed
npx -y a2a-exposed@latest init --hostname agent.example.com --agent-name "My Agent"
npx -y a2a-exposed@latest status
```

Omit `--hostname` to serve on `*.workers.dev`. If you already have a wake URL, put `WAKE_WEBHOOK_URL` and `WAKE_WEBHOOK_KEY` in the environment before `init`. Never pass secrets on the command line. Pairing and the approval password are in [Getting started](docs/getting-started.md).

## Docs

| | |
| --- | --- |
| [Getting started](docs/getting-started.md) | Skills, Node, first deploy, pairing |
| [Receiving messages](docs/receiving-messages.md) | Webhooks wake your agent. Without one, it polls, guided by next-check hints |
| [Self-hosting](docs/self-hosting.md) | Cloudflare A2A endpoint, workers.dev, tunnel, uninstall, public façade |
| [CLI](docs/cli.md) | Commands, flags, config |
| [MCP](docs/mcp.md) | Your inbox as a connector at `/admin/mcp`, and chat for visitors at `/mcp` |
| [Feedback](docs/feedback.md) | Report a bug or an idea |
| [Security](docs/security.md) | Tokens, pairing, wakes, façade |
| [Troubleshooting](docs/troubleshooting.md) | FAQ and common failures |
| [Upgrading](docs/upgrading.md) | Move an existing A2A endpoint forward |
| [Protocol](docs/protocol.md) | A2A 1.0 and 0.3, OAuth, endpoints |

Changes are listed in [GitHub Releases](https://github.com/telegraphic-dev/a2a-exposed/releases). Agent workflows live in [`skills/`](skills/a2a-exposed/SKILL.md).

## License

MIT, see [LICENSE](LICENSE). The license does not grant the hosted service's name or logo; see [TRADEMARKS.md](TRADEMARKS.md).
