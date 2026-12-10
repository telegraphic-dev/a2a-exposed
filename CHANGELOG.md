# Changelog

## Unreleased

- Control core (overlay contract change): `createTenant` now requires `clientIp` and refuses an empty one with `client_ip_required`; the `freeAgentLimit` input is removed, so a create can no longer change the deployment-wide agent cap. Expired creation rate counters are pruned on create and by `runControlMaintenance`.
- Control core: the stored Cloudflare refresh token is dropped when a removal finishes or a removal step fails outright, and scheduled maintenance drops grants idle for a day. Trying again after a failed removal step asks the user to connect Cloudflare again.
- Hosted: always address-check tenant-supplied outbound URLs (wake webhook, upstream façade and card URLs, pairing event URL), whatever `WAKE_TARGET_POLICY` says. A private, loopback or metadata target is refused. Self-hosted façade and event requests keep the platform fetch, so a `*.workers.dev` upstream works without extra settings. Hosted operators who serve façade upstreams from Cloudflare addresses should set `EGRESS_CLOUDFLARE_EDGE=1`.
- Hosted: seal legacy plaintext OIDC approval client secrets automatically on the control plane's scheduled run. Deploy the data-plane Worker before the control plane so tenants keep account sign-in during the change. An OIDC-only tenant whose sealed secret cannot be read now shows that account sign-in is unavailable instead of offering password approval.
- Tell the human to deny encrypted pairing requests when the compared safety codes differ (#467).

## 0.8.67

- Show each hosted agent’s address on its social preview card (#500).

## 0.8.66

- Make agent pages explain how people can connect, with one shared social preview card (#494).
- Show a shared Connect preview image when agent links are shared (#498).

- Add disabled-by-default hosted auth.md discovery for human-approved, one-agent address/status registration. Peer pairing and tenant MCP remain separate.
- Add two read-only WebMCP tools to agent landing pages through one nonce-authorized same-origin script. Pairing approval and setup pages remain script-free.

- Add separately opted-in HTTP relay profiles for fixed local webhooks and native
  A2A JSON-RPC services, with original request bytes/application authentication,
  real receiver responses, rewritten discovery and bounded incremental SSE.
  Separate connector/ingress authority, header allowlists, generation fencing,
  flow control, cancellation and tenant lifecycle checks preserve wake-v1 and
  existing inbox/pairing behavior. Finite responses are bounded-buffered before
  public headers; native unencoded SSE preserves complete application records,
  adds bounded transport keepalives and reports known uncertainty as an
  original-ID protocol error. Hosted adoption remains a separate integration.
- Distinguish definite HTTP enrollment/configuration rejection from uncertain
  delivery, clean only newly reserved files on definite failure, and give safe
  recovery guidance without overwriting credentials or automatically rotating.
- Protect native SSE first-event delivery when an initial upstream UTF-8 BOM
  arrives after keepalives, and return distinct original-ID RPC admission errors.
- Clarify invited-caller/custom-header prerequisites, JSON output, foreground
  process lifetime, credential retirement and explicit recovery; move hosted
  embedding details into the contributor reference.

- Distinguish busy and uncertain relay delivery from service incompatibility;
  preserve unconfirmed execution and advise checking the receiver and inbox before retesting.

- Make relay setup, protocol/policy failures and replacement/revocation actionable
  nonzero exits with sanitized diagnostics; bound failed handshakes and enforce
  a 500ms reconnect floor. Clock skew and temporary saturation fail only delivery.
- Preserve structured owner relay-test failure codes and actual local HTTP status
  through HTTP/RPC, and reject unsafe saved forwarding headers before dispatch.
- Fail hosted lifecycle changes closed when prior relay authority cannot be
  fenced after binding/flag loss, including initial unsaved draft enrollment.

- Fix native Node relay connector shutdown on invalid frames, without retrying
  protocol violations or forwarding rejected frames to the local receiver.
- Add an optional tenant-scoped SQLite Durable Object wake relay and a
  zero-dependency foreground CLI connector, preserving local webhook bearer/HMAC
  authentication and actual HTTP acknowledgments.
- Add owner enrollment/status/revocation, connection-generation fencing,
  bounded requests and offline inbox catch-up, with hosted control-core settings
  and lifecycle fencing. The feature defaults off; hosted services must enable
  and integrate their pinned runtime separately.
