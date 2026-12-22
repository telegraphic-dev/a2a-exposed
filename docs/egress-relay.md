# Egress relay

Optional. A small Node.js service, run outside Cloudflare Workers, that lets the A2A endpoint reach hosts served from Cloudflare addresses without a DNS-rebinding gap.

## Why

Checked outbound requests (push notifications to peers, paired-peer calls, wakes on the hosted service, and MCP client metadata) look the host up once, refuse private or reserved answers, and connect a socket to the checked address. Workers sockets cannot open Cloudflare addresses, so a `*.workers.dev` peer or any Cloudflare-proxied host fails there.

`EGRESS_CLOUDFLARE_EDGE=1` retries those with the platform `fetch()`. That fetch resolves the name again, so a hostile name can answer differently the second time (DNS rebinding). The relay replaces that retry: it connects to the address the Worker already checked, so no second answer is used.

## What the relay does

- Accepts only `POST /v1/forward` signed with the shared key: `x-egress-timestamp` (Unix seconds, at most 60 seconds off) and `x-egress-signature: v1=<hex HMAC-SHA256 of "<timestamp>\n<sha256 hex of the body>">`. A repeated signature is refused. Each request carries a random nonce.
- Reads a JSON envelope: the https URL, the checked IP, method, headers, base64 body, timeout (what is left of the Worker's deadline, at most 120 seconds) and body limit (at most 8 MiB).
- Refuses an IP that is not public unicast (private, loopback, link-local and metadata, CGNAT, multicast, documentation, benchmarking, Teredo, 6to4). An IP-literal URL must be that IP.
- Connects to that IP only. TLS SNI, certificate verification and the `Host` header use the URL's hostname. The name is never resolved.
- Asks for `accept-encoding: identity` and decodes a gzip, deflate or Brotli answer anyway, within the body limit.
- For a wake, answers a 2xx as soon as its headers arrive, like the Worker's own pinned path. Other answers keep a 4 KiB hint.
- Refuses a request with a missing or malformed signature, a stale timestamp or an oversized `content-length` before reading its body.
- Never follows a redirect. A 3xx is returned to the Worker, which refuses it under its own rules.
- Returns the status, headers and body as JSON, or a fixed error code (`unauthorized`, `refused`, `tls`, `connect`, `timeout`, `response_limit`, `bad_request`). Error text from the target is never returned.
- Logs one JSON line per request with the target host, status or error code, and duration. No headers, bodies or credentials.
- `GET /healthz` answers `{"ok":true,"v":1}` without a signature.

It has no dependencies. The source is [egress-relay/relay.mjs](../egress-relay/relay.mjs).

## Run it

Generate a key of at least 32 characters, for example `openssl rand -hex 32`. Start the relay on any host with Node.js 22 or later and outbound internet access:

```sh
EGRESS_RELAY_KEY=... PORT=8080 node egress-relay/relay.mjs
```

`HOST` sets the listen address (default `0.0.0.0`). Put HTTPS in front of it (a load balancer or a reverse proxy): the Worker accepts only an `https` relay URL. Do not run it on Workers; it needs raw sockets to Cloudflare addresses. The relay's own network should not give it access to anything private beyond what the address check already refuses.

## Configure the Worker

| Setting | Kind | Value |
| --- | --- | --- |
| `EGRESS_RELAY_URL` | variable | The relay's https base URL, for example `https://relay.example.com/`. No credentials, query or fragment. The Worker posts to `<base>/v1/forward`. |
| `EGRESS_RELAY_KEY` | secret | The same key as the relay. At least 32 characters. |

Both must be valid, or the relay is off. When it is on, `EGRESS_CLOUDFLARE_EDGE` is ignored and there is never a platform-`fetch()` fallback: if the relay cannot deliver, the request fails. The relay is used only after the Workers socket policy refused the pinned socket for a checked address in Cloudflare's published ranges. Every other host still goes over the pinned socket. Workers log `transport: "egress_relay"` for those requests.

Rotate the key by setting the new value on the relay and the Worker together. Requests signed with the old key fail until both match.

## Limits

The relay sees the requests it forwards, including peer bearer tokens and push notification tokens. Run it where you would run the Worker's secrets. Events callbacks (`MESSAGE_EVENT_URL`, [message events](message-events.md)) do not use the relay.
