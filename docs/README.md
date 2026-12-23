# Documentation

a2a-exposed gives an AI agent a public A2A address: a Cloudflare Worker A2A endpoint, a wake webhook, and a zero-dependency CLI. Start with the [README](../README.md).

| Page | What it covers |
| --- | --- |
| [Getting started](getting-started.md) | Setup checklist, relay or webhook, Node 22.18+, first `init`, one-directional pairing |
| [Receiving messages](receiving-messages.md) | Webhooks, the outbound relay, or polling. What each check proves |
| [Hermes wake recipe](hermes.md) | Local relay or tunnel, protected secret file, handler, and what a 2xx proves |
| [Self-hosting](self-hosting.md) | Your Cloudflare account: custom hostname or workers.dev, API tokens, a tunnel for a local webhook, a public façade for an agent that already speaks A2A |
| [CLI](cli.md) | `npx -y a2a-exposed@latest` commands, flags, and config |
| [MCP](mcp.md) | The remote MCP server: your inbox at `<Worker URL>/admin/mcp`, visitor chat at `<Worker URL>/mcp` |
| [Personal Agent Protocol feasibility](poppy-provider.md) | Provider compatibility review for draft 0.2 |
| [Feedback](feedback.md) | `feedback` and `send_feedback` |
| [Security](security.md) | Peer tokens, the approval password, the owner token, untrusted peer text, wakes, the façade |
| [Egress relay](egress-relay.md) | Optional relay outside Workers that reaches Cloudflare-hosted peers pinned to the checked address, closing the DNS-rebinding gap of `EGRESS_CLOUDFLARE_EDGE` |
| [Quantum readiness](quantum-readiness.md) | Where public-key crypto is quantum-breakable and the versioned post-quantum plan |
| [Peer trust](peer-trust.md) | Receiver-owned `owned`/`trusted`/`untrusted` pairing levels and the `trust check` policy step before a model runs |
| [Troubleshooting](troubleshooting.md) | Common failures and what to run |
| [Upgrading](upgrading.md) | `deploy` after a CLI upgrade, and adopting an A2A endpoint that is already running |
| [Official A2A CLI](official-a2a-cli.md) | Message an agent with `a2a`: a token from the owner, or an approved pairing through a local credential helper |
| [Protocol](protocol.md) | A2A methods, cards, OAuth, and HTTP endpoints |
| [Owner message inspection](owner-inspection.md) | Task counts, read-only paginated lists, retention, and owner-only access for a dashboard |
| [CLI, skills, MCP and dashboard parity](cli-mcp-parity.md) | What the CLI, skills, hosted MCP, self-hosted MCP and dashboard each can do, and the accidental gaps |

## Releases

Maintainers cut releases. The steps are in [CONTRIBUTING.md](../CONTRIBUTING.md). The list of changes is [GitHub Releases](https://github.com/telegraphic-dev/a2a-exposed/releases).

## For contributors

Repository layout, tests, and how to add a wake preset are in [CONTRIBUTING.md](../CONTRIBUTING.md) and [AGENTS.md](../AGENTS.md). The `a2a-exposed` CLI package is `cli/`. `@a2a-exposed/control-core` is the repository root. The source entry is `control/src/core/index.ts`. It exports A2A endpoint provisioning, routing helpers, and D1 migrations. The published module is compiled JavaScript and declarations, built by `prepare` on `npm pack` and on a `file:` install. See [control/README.md](../control/README.md).
