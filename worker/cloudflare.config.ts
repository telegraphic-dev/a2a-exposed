// a2a-exposed Worker configuration. Everything deployment-specific comes from environment
// variables at deploy time (set by `npx -y a2a-exposed@latest init|deploy`, or export them yourself;
// see deploy.env.example). Nothing account- or owner-specific is committed here.
import { bindings, defineConfig, exports, triggers } from "cf/config";
// @ts-ignore: build-only dependency-free ESM verifier, also packaged with the CLI template.
import { checkPortableCatalog } from "./scripts/check-portable-catalog.mjs";
checkPortableCatalog();
import * as selfHost from "./src/index.ts" with { type: "cf-worker" };
import * as relayEntry from "./src/relay-entry.ts" with { type: "cf-worker" };
import * as hostedEntry from "./src/hosted.ts" with { type: "cf-worker" };

const e: Record<string, string | undefined> = (globalThis as any).process?.env ?? {};
const v = (k: string) => (e[k] ?? "").trim();

if (e.A2A_SEALED_ENABLED && !["0", "1"].includes(e.A2A_SEALED_ENABLED)) throw new Error("A2A_SEALED_ENABLED must be exactly 1 to enable encryption, or 0/unset to keep it off. Do not use true, yes or whitespace. Enable a deployment only with owner approval.");

const name = v("A2A_WORKER_NAME") || "a2a-exposed";
const hostname = v("A2A_HOSTNAME"); // e.g. agent.example.com (on a zone in your account)
// No hostname: serve on <name>.<account subdomain>.workers.dev instead of a custom domain (and the other way round:
// with a hostname, the workers.dev route is switched off). Preview URLs follow that same switch.
const workersDev = !hostname;
const wdSubdomain = v("A2A_WORKERS_DEV_SUBDOMAIN"); // the account's workers.dev subdomain, once known
// Public base URL for the agent card, derived only from where the Worker is served (no override: a local webhook,
// Tailnet or tunnel URL must never end up in the card). If still unknown, the Worker uses the request's origin.
const publicUrl = hostname ? `https://${hostname}` : wdSubdomain ? `https://${name}.${wdSubdomain}.workers.dev` : "";

// Plain (non-secret) vars exposed to the Worker; empty values are omitted.
const plain: Record<string, string> = {
	PUBLIC_URL: publicUrl,
	AGENT_NAME: v("A2A_AGENT_NAME"),
	AGENT_DESCRIPTION: v("A2A_AGENT_DESCRIPTION"),
	AGENT_KIND: v("A2A_AGENT_KIND"), // person: the owner answers in person (card, pairing response, replies)
	AGENT_VERSION: v("A2A_AGENT_VERSION"),
	AGENT_SKILLS: v("A2A_AGENT_SKILLS"), // JSON array of A2A AgentSkill objects
	PROVIDER_ORGANIZATION: v("A2A_PROVIDER_ORGANIZATION"),
	PROVIDER_URL: v("A2A_PROVIDER_URL"),
	DOCUMENTATION_URL: v("A2A_DOCUMENTATION_URL"),
	AGENT_ICON_URL: v("A2A_AGENT_ICON_URL"), // public https icon for the agent card
	DISCOVERY_DOCS_ORIGIN: v("A2A_DISCOVERY_DOCS_ORIGIN"), // where GET / links the connect playbook (default https://a2a.exposed)
	ROBOTS_POLICY: v("A2A_ROBOTS_POLICY"), // allow (default) | disallow: robots.txt Disallow: / and X-Robots-Tag: noindex, nofollow
	CONTENT_SIGNAL: v("A2A_CONTENT_SIGNAL"), // robots.txt Content-Signal (default search=yes, ai-input=yes, ai-train=no)
	SKILLS_BASE_URL: v("A2A_SKILLS_BASE_URL"), // https base of the SKILL.md files the skills index links (default: the release tag on GitHub)
	// Explicit operator opt-in; a hosted tenant inherits this flag unless its operator config overrides it.
	A2A_SEALED_ENABLED: e.A2A_SEALED_ENABLED === "1" ? "1" : "",
	HTTP_RELAY_ENABLED: v("A2A_HTTP_RELAY") === "1" ? "1" : "",
	WAKE_RELAY_ENABLED: v("A2A_WAKE_RELAY") === "1" ? "1" : "",
	WAKE_TRANSPORT: v("WAKE_TRANSPORT"), // unset/webhook | relay
	WAKE_PRESET: v("WAKE_PRESET") || "generic", // grok-bot | claude-code | openclaw-wake | openclaw-agent | hermes | openbot | mausbot | generic
	WAKE_AGENT_ID: v("WAKE_AGENT_ID"), // openclaw presets (default "main")
	WAKE_KEY_HEADER: v("WAKE_KEY_HEADER"), // generic preset (default "authorization")
	WAKE_KEY_PREFIX: e.WAKE_KEY_PREFIX ?? "", // generic preset; unset = "Bearer "
	WAKE_BODY_TEMPLATE: v("WAKE_BODY_TEMPLATE"), // generic preset JSON template
	WAKE_CLI_COMMAND: v("WAKE_CLI_COMMAND"), // how the woken agent runs the CLI (default "npx -y a2a-exposed@latest")
	WAKE_DEBOUNCE_SECONDS: v("WAKE_DEBOUNCE_SECONDS"),
	WAKE_BUSY_SECONDS: v("WAKE_BUSY_SECONDS"),
	WAKE_MAX_PER_HOUR: v("WAKE_MAX_PER_HOUR"),
	// shadow (default, also any value other than enforce) records auto suppressions and still wakes.
	// enforce stores ack and idle or unchanged status without a wake, and batches a changed status.
	WAKE_ROUTING: e.WAKE_ROUTING ?? "",
	WAKE_ROUTING_ENV: e.WAKE_ROUTING_ENV ?? "", // exact staging enables staging-enforce; default is shadow
	// Visible at runtime so a busy catch-up is held only when this minute cron will flush it.
	ENABLE_CRON: v("A2A_ENABLE_CRON") === "1" ? "1" : "",
	MAX_BODY: v("A2A_MAX_BODY"),
	RATE_PER_MIN: v("A2A_RATE_PER_MIN"),
	RETIRED_HOSTNAMES: v("A2A_RETIRED_HOSTNAMES"), // custom domains this agent moved away from (see movedResponse)
	PAIRING_APPROVAL: v("PAIRING_APPROVAL") || "human", // device-flow pairing: human (approval password on /device) | agent | off
	PAIRING_TRUST_ENABLED: e.TENANCY === "host" && e.PAIRING_TRUST_ENABLED === "1" ? "1" : "",
	VISITOR_SIGN_IN: e.TENANCY === "host" && e.VISITOR_SIGN_IN === "1" ? "1" : "", // the platform issuer signs in visitors (scope `visitor`)
	MCP: v("A2A_MCP"), // remote MCP server (owner inbox at /admin/mcp, visitor chat at /mcp): on unless "off"; never in proxy mode
	MCP_VISITORS: v("A2A_MCP_VISITORS"), // who may chat at /mcp: open | ask (default) | off
	PBKDF2_ITERATIONS: v("A2A_PBKDF2_ITERATIONS"), // approval password hashing; default 100000 (the Workers maximum), at least 50000
	// proxy / expose mode: forward A2A to an agent that already speaks it, published through a Tunnel hostname behind
	// Access (never a Tailnet / LAN URL: the Worker can't reach those, and they never appear in the public card)
	UPSTREAM_URL: v("A2A_UPSTREAM_URL"),
	UPSTREAM_CARD_URL: v("A2A_UPSTREAM_CARD_URL"), // default <upstream origin>/.well-known/agent-card.json
	// Optional gates. Empty values are omitted, so a deploy of one inbox is unchanged.
	// WAKE_TARGET_POLICY=public-https refuses a wake that is not public https. The socket opens to an address from that check, and TLS names the hostname (see wake-target.ts).
	// APPROVAL_OIDC_* turn on OpenID Connect approval when issuer, client id, secret and allowlist are all set.
	TENANCY: v("TENANCY"),
	// Discovery only: remains off until the platform implements agent-scoped registration.
	AGENT_REGISTRATION_ENABLED: e.AGENT_REGISTRATION_ENABLED === "1" ? "1" : "",
	TENANT_DOMAIN: v("TENANT_DOMAIN"),
	TENANT_DOMAINS: v("TENANT_DOMAINS"), // extra tenant parent domains, comma-separated; each agent answers on its own
	DATA_REGION: v("DATA_REGION"), // eu | fedramp; unset = Cloudflare's default placement
	QUOTAS: v("QUOTAS"),
	USAGE_SINK: v("USAGE_SINK"),
	WAKE_TARGET_POLICY: v("WAKE_TARGET_POLICY"),
	// Exactly 1: a pinned socket that the Workers socket policy refuses for a checked Cloudflare address is retried once with the platform fetch.
	EGRESS_CLOUDFLARE_EDGE: e.EGRESS_CLOUDFLARE_EDGE === "1" ? "1" : "",
	// https URL of a pinned egress relay (docs/egress-relay.md). Needs the EGRESS_RELAY_KEY secret; then it replaces the retry above.
	EGRESS_RELAY_URL: v("EGRESS_RELAY_URL"),
	SIGNUP_URL: v("SIGNUP_URL"),
	BRANDING: v("BRANDING"),
	FEEDBACK_URL: v("FEEDBACK_URL"),
	APPROVAL_OIDC_ISSUER: v("APPROVAL_OIDC_ISSUER"),
	APPROVAL_OIDC_CLIENT_ID: v("APPROVAL_OIDC_CLIENT_ID"),
	APPROVAL_OIDC_ALLOWED_SUBJECTS: v("APPROVAL_OIDC_ALLOWED_SUBJECTS"),
	APPROVAL_METHODS: v("APPROVAL_METHODS"),
	// Optional https URL of this agent's dashboard page. A pairing wake and the MCP inbox line include it as manageUrl.
	MANAGE_URL: v("MANAGE_URL"),
	// Optional https URL for a signed pairing event. EVENT_SECRET is uploaded as a secret. Both are required for a post.
	EVENT_URL: v("EVENT_URL"),
	MESSAGE_EVENT_URL: v("MESSAGE_EVENT_URL"),
	MESSAGE_EVENT_INGRESS_ORIGIN: v("MESSAGE_EVENT_INGRESS_ORIGIN"),
	SITE_ENV: v("SITE_ENV"),
};
const hosted = v("TENANCY") === "host";
const relay = v("A2A_WAKE_RELAY") === "1";
const httpRelay = v("A2A_HTTP_RELAY") === "1";
// Daily R2 snapshots. Unset: no binding and no extra cron, so a self-host deploy stays the single-tenant Worker.
const backups = v("A2A_BACKUP_BUCKET") === "1";
const envBindings: Record<string, any> = {
	DB: bindings.d1(v("A2A_D1_ID") ? { name: v("A2A_D1_NAME") || name, id: v("A2A_D1_ID") } : { name: v("A2A_D1_NAME") || name }),
};
// Per-tenant SQLite and the name directory exist only on a hosted deploy. A self-host build does not export the
// Durable Object class and does not declare these bindings, so `cf deploy` stays the single-tenant Worker on D1.
if (hosted) {
	envBindings.TENANT_DO = bindings.durableObject({ worker: name, exportName: "TenantStore" });
	envBindings.TENANT_DIRECTORY = bindings.kv();
}
if (httpRelay) envBindings.HTTP_RELAY = bindings.durableObject({ worker: name, exportName: "HttpRelay" });
if (relay) envBindings.WAKE_RELAY = bindings.durableObject({ worker: name, exportName: "WakeRelay" });
// Optional service binding for OpenID Connect discovery, token, and JWKS when the issuer shares
// the tenant zone. Unset: those calls use fetch. Set A2A_CONTROL_SERVICE to the issuer Worker's name
// so a tenant on the same zone does not fetch the issuer through the public route.
const controlService = v("A2A_CONTROL_SERVICE");
if (controlService) envBindings.CONTROL_SERVICE = bindings.worker({ worker: controlService });
if (backups) {
	const region = v("DATA_REGION");
	const bucketName = v("A2A_BACKUP_BUCKET_NAME");
	envBindings.BACKUP_BUCKET = bindings.r2({
		...(bucketName ? { name: bucketName } : {}),
		...(region === "eu" || region === "fedramp" ? { jurisdiction: region } : {}),
	});
}
const crons = [
	...(v("A2A_ENABLE_CRON") === "1" ? [triggers.scheduled({ schedule: "* * * * *" })] : []),
	...(backups ? [triggers.scheduled({ schedule: "0 3 * * *" })] : []),
];
for (const [k, val] of Object.entries(plain)) if (val !== "" || (k === "WAKE_KEY_PREFIX" && "WAKE_KEY_PREFIX" in e)) envBindings[k] = bindings.text(val);

// Secrets are uploaded separately (never in this file): OWNER_TOKEN, WAKE_WEBHOOK_URL, WAKE_WEBHOOK_KEY, WAKE_HMAC_SECRET,
// and in proxy mode UPSTREAM_TOKEN, UPSTREAM_ACCESS_CLIENT_ID, UPSTREAM_ACCESS_CLIENT_SECRET.
// They are declared only in development mode (`cf dev`), so local dev reads them from .dev.vars while
// production deploys never fail because an optional wake secret is unset.
const SECRETS = ["OWNER_TOKEN", "WAKE_WEBHOOK_URL", "WAKE_WEBHOOK_KEY", "WAKE_HMAC_SECRET", "UPSTREAM_TOKEN", "UPSTREAM_ACCESS_CLIENT_ID", "UPSTREAM_ACCESS_CLIENT_SECRET",
	// Declared for `cf dev` only when a deploy asks for them, so a self-host .dev.vars without these still starts.
	...(v("TENANCY") === "host" ? ["TENANT_SECRETS_KEY"] : []),
	...(v("TENANCY") === "host" || v("APPROVAL_OIDC_ISSUER") ? ["APPROVAL_OIDC_CLIENT_SECRET"] : []),
	...(v("EVENT_URL") ? ["EVENT_SECRET"] : []),
	...(v("MESSAGE_EVENT_URL") ? ["MESSAGE_EVENT_SECRET"] : []),
	...(v("EGRESS_RELAY_URL") ? ["EGRESS_RELAY_KEY"] : [])];

export default defineConfig((ctx) => ({
	...(v("CLOUDFLARE_ACCOUNT_ID") ? { accountId: v("CLOUDFLARE_ACCOUNT_ID") } : {}),
	worker: {
		name,
		compatibilityDate: "2026-10-06",
		...(httpRelay ? { compatibilityFlags: ["enable_request_signal"] } : {}),
		entrypoint: hosted ? hostedEntry : (relay || httpRelay) ? relayEntry : selfHost,
		...((hosted || relay || httpRelay) ? { exports: { ...(hosted ? { TenantStore: exports.durableObject({ storage: "sqlite" }) } : {}), ...(relay ? { WakeRelay: exports.durableObject({ storage: "sqlite" }) } : {}), ...(httpRelay ? { HttpRelay: exports.durableObject({ storage: "sqlite" }) } : {}) } } : {}),
		...(hostname ? { domains: [hostname] } : {}),
		workersDev,
		previewUrls: workersDev,
		// Optional persisted Workers Logs (A2A_WORKERS_LOGS=1, `init|deploy --workers-logs`): the JSON event lines plus
		// invocation logs with CPU time. Query strings are redacted, so one-time setup links never reach the logs.
		...(v("A2A_WORKERS_LOGS") === "1" ? { observability: { enabled: true, redactQueryString: true, logs: { enabled: true, invocationLogs: true } } } : {}),
		env: ctx.mode === "development" ? { ...envBindings, ...Object.fromEntries(SECRETS.map((k) => [k, bindings.secret()])) } : envBindings,
		// Optional cron flush of debounced wakes (the Worker also flushes opportunistically on every request).
		// Requires a workers.dev subdomain on the account (always the case for workers.dev deployments).
		// A2A_BACKUP_BUCKET=1 adds a second trigger, 03:00 UTC, which writes SQL snapshots and does not flush wakes.
		...(crons.length ? { triggers: crons } : {}),
	},
}));
