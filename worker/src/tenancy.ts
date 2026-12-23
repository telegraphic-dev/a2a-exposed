// Context for one inbox.
//
// Default (TENANCY unset): one inbox. Config and OWNER_TOKEN come from the Worker env.
// Handlers receive this object instead of reading env.* themselves. With every gate unset, owner checks and the
// outbound peer-token key are the same operations as before (existing ciphertext still decrypts).
//
// When a pushed config is set, and only when TENANCY is "host" and TENANT_DO is bound, owner auth compares a
// token hash and the peer-token key is derived from TENANT_SECRETS_KEY and the inbox id. The fetch path does not
// build that overlay. Settings below are parsed either way. Some of them stay unused until a caller reads
// ctx.gates. OpenID Connect approval is enforced by the approval pages when the issuer, client id, client secret,
// and an allowlist are all set (approval-oidc.ts).

import * as A from "./a2a.ts";
import { tenantSecretsMaterials } from "./wake-secrets.ts";
import { relayConfig, type EgressRelayConfig } from "./egress-relay.ts";

/** Subset of D1 used by the handlers. A Durable Object adapter satisfies the same shape. */
export interface SqlDb {
	prepare(query: string): SqlStmt;
	batch(statements: SqlStmt[]): Promise<{ results?: unknown[]; meta: { changes?: number; last_row_id?: number } }[]>;
	exec?(query: string): Promise<{ count: number; duration: number }>;
}

export interface SqlStmt {
	bind(...values: unknown[]): SqlStmt;
	first<T = unknown>(colName?: string): Promise<T | null>;
	all<T = unknown>(): Promise<{ results?: T[] }>;
	run(): Promise<{ results?: unknown[]; meta: { changes?: number; last_row_id?: number } }>;
	raw?<T = unknown>(options?: { columnNames?: boolean }): Promise<T[]>;
}

/** Plain config copied onto the context. Secrets are not in this list. */
export const CONFIG_KEYS = [
	"RETIRED_HOSTNAMES",
	"AGENT_NAME", "AGENT_DESCRIPTION", "AGENT_VERSION", "AGENT_SKILLS",
	/** person: the owner answers in person (card, pairing response and replies say so). Anything else: an AI agent. */
	"AGENT_KIND",
	"PROVIDER_ORGANIZATION", "PROVIDER_URL", "DOCUMENTATION_URL", "AGENT_ICON_URL",
	/** Optional https origin of the connect playbook and setup skill linked from GET / (default https://a2a.exposed). */
	"DISCOVERY_DOCS_ORIGIN",
	/** allow (default) | disallow: robots.txt Disallow: / plus X-Robots-Tag: noindex, nofollow on every response (staging). */
	"ROBOTS_POLICY",
	/** Content-Signal in robots.txt and on GET / (default search=yes, ai-input=yes, ai-train=no). */
	"CONTENT_SIGNAL",
	/** Optional https base of the canonical SKILL.md files listed by /.well-known/agent-skills/index.json (default: the release tag on GitHub). */
	"SKILLS_BASE_URL",
	"WAKE_WEBHOOK_URL", "WAKE_WEBHOOK_KEY", "WAKE_HMAC_SECRET", "WAKE_ACCESS_CLIENT_ID", "WAKE_ACCESS_CLIENT_SECRET",
	"WAKE_CONNECTOR_ID", "WAKE_CONNECTOR_GENERATION", "WAKE_TRANSPORT", "WAKE_PRESET", "WAKE_AGENT_ID", "WAKE_KEY_HEADER", "WAKE_KEY_PREFIX", "WAKE_BODY_TEMPLATE", "WAKE_CLI_COMMAND",
	"WAKE_DEBOUNCE_SECONDS", "WAKE_BUSY_SECONDS", "WAKE_MAX_PER_HOUR",
	/** shadow (default) records proposed suppression and still wakes. enforce applies it. */
	"WAKE_ROUTING",
	/** "1" when this self-host deploy has the minute cron. Hosted flushes from the inbox alarm instead. */
	"ENABLE_CRON",
	"MAX_BODY", "RATE_PER_MIN",
	/** Disabled draft local-key pairing path; never enables encrypted messages by itself. */
	"A2A_SEALED_ENABLED",
	"PAIRING_APPROVAL", "PBKDF2_ITERATIONS",
	"UPSTREAM_URL", "UPSTREAM_CARD_URL", "UPSTREAM_TOKEN", "UPSTREAM_ACCESS_CLIENT_ID", "UPSTREAM_ACCESS_CLIENT_SECRET",
	"MCP",
	/** Visitor chat at /mcp: open, ask or off. Unset: ask, or off while an encrypted pairing is active. */
	"MCP_VISITORS",
	/** Optional https URL of this agent's dashboard page. Omitted from pairing output when unset or not https. */
	"MANAGE_URL",
	/** Optional https URL that receives a signed pairing event. Omitted from the post when the secret is absent. */
	"MESSAGE_EVENT_URL", "MESSAGE_EVENT_SECRET",
	"EVENT_URL",
	/** HMAC key for that post. A Worker secret on a self-hosted agent. On a hosted agent the sealed secrets blob supplies it. */
	"EVENT_SECRET",
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];
export type ConfigFields = { [K in ConfigKey]?: string };

/**
 * Non-secret defaults used when a pushed config omits them.
 * Wake secrets, upstream secrets, and OWNER_TOKEN are never copied. Secret wake
 * fields come from decrypting `secrets_enc`. A plaintext copy in the pushed
 * config is used only when that ciphertext is absent.
 */
// DISCOVERY_DOCS_ORIGIN: the hosted Worker links every tenant's GET / to its own site (staging to staging).
// ROBOTS_POLICY and CONTENT_SIGNAL: the hosted Worker sets the platform default (staging: disallow); a tenant overlay may override.
// SKILLS_BASE_URL: the hosted Worker lists the skills its site serves at the same pin (same bytes, same digests).
// A2A_SEALED_ENABLED: inherit the explicit Worker flag; unset remains disabled and tenant config can override.
// WAKE_ROUTING: inherit the deployment default; tenant overrides remain subject to the deployment-only staging guard.
const HOSTED_PLATFORM_DEFAULTS: readonly ConfigKey[] = ["MAX_BODY", "RATE_PER_MIN", "PBKDF2_ITERATIONS", "MCP", "PAIRING_APPROVAL", "DISCOVERY_DOCS_ORIGIN", "ROBOTS_POLICY", "CONTENT_SIGNAL", "SKILLS_BASE_URL", "A2A_SEALED_ENABLED", "WAKE_ROUTING"];

/** Worker-to-Worker fetch. Present when the deploy sets `A2A_CONTROL_SERVICE`. */
export interface ControlFetcher {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** Bindings the Worker entry sees. Gate bindings are optional and empty by default. */
export interface WorkerBindings extends ConfigFields {
	/** Deployment-only guard; tenant overlays cannot grant staging enforcement. */
	WAKE_ROUTING_ENV?: string;
	PAIRING_TRUST_ENABLED?: string;
	/** Deployment-only: "1" when the hosted issuer answers the `visitor` scope. Visitor chat is off for hosted agents without it. */
	VISITOR_SIGN_IN?: string;
	DB: SqlDb;
	HTTP_RELAY_ENABLED?: string;
	HTTP_RELAY?: DoNamespace;
	WAKE_RELAY_ENABLED?: string;
	WAKE_RELAY?: DoNamespace;
	PUBLIC_URL?: string;
	OWNER_TOKEN?: string;
	// --- gates (spec §6 / plan §4.3). Unset = today's behaviour. Reserved ones are parsed onto ctx.gates only. ---
	TENANCY?: string;
	/** Platform-only registration discovery. Never inherited from a tenant config. */
	AGENT_REGISTRATION_ENABLED?: string;
	TENANT_SECRETS_KEY?: string;
	TENANT_DOMAIN?: string;
	/**
	 * Extra parent domains for tenant hosts, comma-separated. `TENANT_DOMAIN` stays the first one and the default
	 * for a directory entry that names no domain. Each agent answers only on its own domain.
	 */
	TENANT_DOMAINS?: string;
	/** KV name directory: tenant name → {id,status,region,version}. Read by the hosted router. */
	TENANT_DIRECTORY?: KvNamespace;
	/**
	 * Daily SQL snapshots. Present only when the deploy sets A2A_BACKUP_BUCKET=1.
	 * Unset: no backup cron and no bucket.
	 */
	BACKUP_BUCKET?: {
		put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
		list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
			objects?: { key: string }[];
			truncated?: boolean;
			cursor?: string;
		}>;
		delete(keys: string[]): Promise<void>;
	};
	/** SQLite Durable Object namespace, one object per tenant. Storage stays env.DB until this is bound. */
	TENANT_DO?: DoNamespace;
	/** unset | eu | fedramp. Applied as a DO jurisdiction when the hosted router addresses a tenant. */
	DATA_REGION?: string;
	/** Parsed and unused by this Worker. */
	QUOTAS?: string;
	/** Parsed and unused by this Worker. */
	USAGE_SINK?: string;
	/** "public-https" refuses non-https, private, and metadata wake targets. Anything else is unset. */
	WAKE_TARGET_POLICY?: string;
	/** Exactly "1": a socket-policy refusal of a checked Cloudflare address is retried once with the platform fetch (docs/security.md). */
	EGRESS_CLOUDFLARE_EDGE?: string;
	/** https URL of a pinned egress relay (docs/egress-relay.md). With EGRESS_RELAY_KEY, it replaces the EGRESS_CLOUDFLARE_EDGE retry. */
	EGRESS_RELAY_URL?: string;
	/** Secret. Shared HMAC key for EGRESS_RELAY_URL, at least 32 characters. */
	EGRESS_RELAY_KEY?: string;
	/** https URL. Parsed and unused by this Worker. */
	SIGNUP_URL?: string;
	/** https origin, no path. Posts go there when this deploy sets the URL. */
	FEEDBACK_URL?: string;
	/** Parsed string. Not rendered by this Worker. */
	BRANDING?: string;
	APPROVAL_OIDC_ISSUER?: string;
	APPROVAL_OIDC_CLIENT_ID?: string;
	APPROVAL_OIDC_CLIENT_SECRET?: string;
	/** Comma-separated `sub` or `email` values allowed to approve. Email matches only when `email_verified` is true. */
	APPROVAL_OIDC_ALLOWED_SUBJECTS?: string;
	/** Comma-separated: password, oidc. Unset keeps the password and also offers OIDC once it is fully configured. */
	APPROVAL_METHODS?: string;
	/**
	 * Service binding for OpenID Connect discovery, token, and JWKS when the issuer is on this
	 * tenant's zone. Unset: those calls use `fetch`.
	 */
	CONTROL_SERVICE?: ControlFetcher;
	/** Platform-only origin for the fixed /api/message-events service-binding ingress. */
	MESSAGE_EVENT_INGRESS_ORIGIN?: string;
	SITE_ENV?: string;
}

export interface KvNamespace {
	get(key: string, type: "json"): Promise<unknown>;
	get(key: string): Promise<string | null>;
	put(key: string, value: string): Promise<void>;
	/** Present on Cloudflare KV. Optional so test doubles that only get and put still typecheck. */
	list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
		keys: { name: string }[];
		list_complete: boolean;
		cursor?: string;
	}>;
}

/** Enough of a Durable Object namespace to address a tenant. `jurisdiction` is optional on older typings. */
export interface DoNamespace {
	idFromName(name: string): unknown;
	get(id: unknown): {
		fetch(req: Request, init?: RequestInit): Promise<Response>;
		attestPairingOwner?(input: import("./pairing-ownership.ts").PairingOwnershipAttestation): Promise<boolean>;
	};
	jurisdiction?(loc: string): DoNamespace;
}

export type TenancyMode = "single" | "host";
export type DataRegion = "" | "eu" | "fedramp";

export interface ApprovalOidcGate {
	/** Issuer URL, or "" when unset / not https. */
	issuer: string;
	clientId: string;
	/** True when a client secret is present. The secret itself stays off the gate. */
	hasClientSecret: boolean;
	/** Hosted only: control sealed the client secret (clientSecretRef = "secrets_enc") but it could not be opened. */
	secretUnavailable?: boolean;
	allowedSubjects: string[];
	/** Unset → ["password"]. See `methodsSpecified` for whether that default was explicit. */
	methods: string[];
	/** True only when the setting listed at least one of password or oidc. Unset is false. */
	methodsSpecified: boolean;
	/** Short button label from the pushed approval config, or "". */
	label: string;
}

export interface FeatureGates {
	tenancy: TenancyMode;
	/**
	 * True only when TENANCY is exactly "host" and TENANT_DO is bound. That switches storage off env.DB.
	 * Any other combination, including TENANCY=host alone, keeps the single-inbox path on env.DB.
	 */
	hostedStorage: boolean;
	/** The hosted browser playground (browser CORS and the landing-page link) is on for hosted staging and production. */
	browserPlayground: boolean;
	quotas: boolean;
	/** The hosted issuer signs in visitors. */
	visitorSignIn: boolean;
	usageSink: "" | "d1";
	wakeTargetPolicy: "" | "public-https";
	/** Checked wake, peer, and client-metadata requests retry a socket-policy refusal of a Cloudflare address with fetch. */
	cloudflareEdgeEgress: boolean;
	/** EGRESS_RELAY_URL and a valid EGRESS_RELAY_KEY are set: that retry goes through the pinned relay instead, never fetch. */
	egressRelay: boolean;
	signupUrl: string;
	branding: "" | "hosted";
	/** https origin that accepts POST /api/feedback, or "". Ignored unless mode is host. */
	feedbackUrl: string;
	/** Platform origin for read-only, human-approved one-agent registration, or empty when disabled. */
	agentRegistrationOrigin: string;
	dataRegion: DataRegion;
	tenantDomain: string;
	/** `tenantDomain` first, then each valid `TENANT_DOMAINS` entry once. Empty when `tenantDomain` is empty. */
	tenantDomains: string[];
	approvalOidc: ApprovalOidcGate;
}

/** Pushed tenant row. Tests build a context from this; the Durable Object stores it. */
export interface HostedOverlay {
	httpRelayRegion?: DataRegion;
	relayRegion?: DataRegion;
	configVersion?: number;
	id: string;
	db: SqlDb;
	publicUrl: string;
	ownerTokenHash?: string | null;
	/** Non-secret and secret config fields. Never OWNER_TOKEN. */
	config?: Record<string, string | undefined>;
	limits?: Record<string, unknown>;
	approval?: Record<string, unknown>;
	status?: string;
}

export interface ParsedGates {
	gates: FeatureGates;
	secretsKey?: string;
	/** Relay URL and key. Kept off `gates` because the key is a secret. */
	egressRelay?: EgressRelayConfig;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** HKDF info for outbound peer tokens. Self-host uses the bare label so existing ciphertext decrypts. */
export const PEER_KEY_INFO = "outbound-peer-token v1";
const PEER_KEY_SALT = "a2a-exposed";

/** Hosted info binds the key to one tenant. The NUL keeps a tenant id from colliding with the version label. */
export function peerKeyInfoForTenant(tenantId: string): string {
	return `${PEER_KEY_INFO}\0${tenantId}`;
}

/** AES-GCM key for outbound peer tokens. `info` defaults to the self-host label. */
export async function derivePeerKey(ikm: string, info = PEER_KEY_INFO): Promise<CryptoKey> {
	const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(ikm), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(PEER_KEY_SALT), info: new TextEncoder().encode(info) },
		base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
	);
}

/** https dashboard URL with no userinfo, at most 500 characters. Any other value returns "". */
export function publicManageUrl(value: string | undefined): string {
	const s = (value || "").trim();
	if (!s || s.length > 500) return "";
	try {
		const u = new URL(s);
		if (u.protocol !== "https:" || u.username || u.password) return "";
		return s;
	} catch {
		return "";
	}
}

function csv(v: string | undefined): string[] {
	return (v || "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** https origin with no userinfo and no path, or "". A path, query, or hash is refused. */
function httpsOriginOnly(v: string | undefined): string {
	const s = (v || "").trim();
	if (!s) return "";
	try {
		const u = new URL(s);
		if (u.protocol !== "https:" || u.username || u.password) return "";
		if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return "";
		return u.origin;
	} catch { return ""; }
}

/** https URL with no userinfo, or "" when the value is missing or not https. The string is kept as configured. */
function httpsUrl(v: string | undefined): string {
	const s = (v || "").trim();
	if (!s) return "";
	try {
		const u = new URL(s);
		if (u.protocol !== "https:" || u.username || u.password) return "";
		return s;
	} catch { return ""; }
}

const LABEL_MAX = 40;

function recognizedMethods(raw: string[]): { methods: string[]; specified: boolean } {
	const methods = raw.map((s) => s.trim().toLowerCase()).filter((s) => s === "password" || s === "oidc");
	return { methods: methods.length ? methods : ["password"], specified: methods.length > 0 };
}

function shortLabel(v: unknown): string {
	if (typeof v !== "string") return "";
	const s = v.trim();
	if (!s || s.length > LABEL_MAX || /[\u0000-\u001f<>]/.test(s)) return "";
	return s;
}

function subjectsOf(v: unknown): string[] {
	const list = Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : typeof v === "string" ? csv(v) : [];
	return list.map((s) => s.trim()).filter(Boolean).slice(0, 100);
}

/** Approval gate from a pushed `approval` object (camelCase). The client secret is returned beside the gate. */
export function approvalFromRecord(raw: Record<string, unknown> | undefined): { gate: ApprovalOidcGate; clientSecret: string; publicRecord: Record<string, unknown> } {
	const { methods, specified } = recognizedMethods(Array.isArray(raw?.methods) ? raw!.methods.map((s) => String(s)) : typeof raw?.methods === "string" ? csv(raw.methods) : []);
	const clientSecret = typeof raw?.clientSecret === "string" ? raw.clientSecret.trim() : "";
	const publicRecord: Record<string, unknown> = raw ? { ...raw } : {};
	delete publicRecord.clientSecret;
	delete publicRecord.client_secret;
	return {
		clientSecret,
		publicRecord,
		gate: {
			issuer: httpsUrl(typeof raw?.issuer === "string" ? raw.issuer : ""),
			clientId: typeof raw?.clientId === "string" ? raw.clientId.trim() : "",
			hasClientSecret: !!clientSecret,
			...(raw?.clientSecretRef === "secrets_enc" && !clientSecret ? { secretUnavailable: true } : {}),
			allowedSubjects: subjectsOf(raw?.allowedSubjects),
			methods, methodsSpecified: specified, label: shortLabel(raw?.label),
		},
	};
}

function normalDomain(value: string | undefined): string {
	return (value || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * The primary tenant domain, then the extras from `TENANT_DOMAINS`. A value that is not a hostname with at least
 * two labels is dropped, and so is a repeat. Without a primary domain there are no tenant hosts at all.
 */
export function tenantDomainList(primary: string | undefined, extra: string | undefined): string[] {
	const first = normalDomain(primary);
	if (!first) return [];
	const out = [first];
	for (const part of (extra || "").split(",")) {
		const d = normalDomain(part);
		if (d && DOMAIN.test(d) && !out.includes(d)) out.push(d);
	}
	return out;
}

/** Exact tokens only. Anything else is the unset behaviour, so a typo cannot turn a gate on. */
export function parseGates(env: WorkerBindings): ParsedGates {
	const tenancy: TenancyMode = env.TENANCY === "host" ? "host" : "single";
	const regionRaw = (env.DATA_REGION || "").trim().toLowerCase();
	const dataRegion: DataRegion = regionRaw === "eu" || regionRaw === "fedramp" ? regionRaw : "";
	const parsedMethods = recognizedMethods(csv(env.APPROVAL_METHODS));
	const relay = relayConfig(env.EGRESS_RELAY_URL, env.EGRESS_RELAY_KEY);
	return {
		secretsKey: (env.TENANT_SECRETS_KEY || "").trim() || undefined,
		...(relay ? { egressRelay: relay } : {}),
		gates: {
			tenancy,
			hostedStorage: tenancy === "host" && !!env.TENANT_DO,
			browserPlayground: env.SITE_ENV === "staging" || env.SITE_ENV === "production",
			quotas: env.QUOTAS === "on",
			visitorSignIn: tenancy === "host" && env.VISITOR_SIGN_IN === "1",
			usageSink: env.USAGE_SINK === "d1" ? "d1" : "",
			wakeTargetPolicy: env.WAKE_TARGET_POLICY === "public-https" ? "public-https" : "",
			cloudflareEdgeEgress: env.EGRESS_CLOUDFLARE_EDGE === "1",
			egressRelay: !!relay,
			signupUrl: httpsUrl(env.SIGNUP_URL),
			branding: env.BRANDING === "hosted" ? "hosted" : "",
			feedbackUrl: httpsOriginOnly(env.FEEDBACK_URL),
			agentRegistrationOrigin: tenancy === "host" && env.AGENT_REGISTRATION_ENABLED === "1"
				? httpsOriginOnly(env.FEEDBACK_URL) : "",
			dataRegion,
			tenantDomain: normalDomain(env.TENANT_DOMAIN),
			tenantDomains: tenantDomainList(env.TENANT_DOMAIN, env.TENANT_DOMAINS),
			approvalOidc: {
				issuer: httpsUrl(env.APPROVAL_OIDC_ISSUER),
				clientId: (env.APPROVAL_OIDC_CLIENT_ID || "").trim(),
				hasClientSecret: !!(env.APPROVAL_OIDC_CLIENT_SECRET || "").trim(),
				allowedSubjects: csv(env.APPROVAL_OIDC_ALLOWED_SUBJECTS),
				methods: parsedMethods.methods,
				methodsSpecified: parsedMethods.specified,
				label: "",
			},
		},
	};
}

/**
 * DO namespace for a tenant. `eu` and `fedramp` select that jurisdiction; anything else uses the namespace's
 * default placement. The same name in another jurisdiction is a different object. Callers pass the region stored
 * on the directory entry (`pinDirectoryRegion` writes it once).
 */
export function namespaceForRegion<T extends { jurisdiction?(loc: string): T }>(ns: T, region: string): T {
	if ((region === "eu" || region === "fedramp") && typeof ns.jurisdiction === "function") return ns.jurisdiction(region);
	return ns;
}

function pickConfig(src: ConfigFields | Record<string, string | undefined> | undefined, keys: readonly ConfigKey[]): ConfigFields {
	const out: ConfigFields = {};
	if (!src) return out;
	for (const k of keys) {
		const v = src[k];
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

/**
 * One tenant's view of config, storage and auth. Handlers take this and do not read Worker bindings themselves.
 * `mode: "single"` is every self-host deploy and any process that has not been handed a hosted overlay.
 */
export class TenantContext implements ConfigFields {
	readonly pairingTrustEnabled: boolean;
	readonly stagingWakeRouting: boolean;
	readonly id: string;
	readonly configVersion: number;
	readonly mode: TenancyMode;
	readonly status: string;
	readonly DB: SqlDb;
	readonly PUBLIC_URL: string;
	readonly messageEventIngressOrigin: string;
	readonly taskReplyEventsEnabled: boolean;
	readonly gates: FeatureGates;
	readonly limits: Record<string, unknown>;
	readonly approval: Record<string, unknown>;
	readonly RETIRED_HOSTNAMES?: string;
	readonly AGENT_NAME?: string;
	readonly AGENT_DESCRIPTION?: string;
	readonly AGENT_VERSION?: string;
	readonly AGENT_SKILLS?: string;
	readonly AGENT_KIND?: string;
	readonly PROVIDER_ORGANIZATION?: string;
	readonly PROVIDER_URL?: string;
	readonly DOCUMENTATION_URL?: string;
	readonly AGENT_ICON_URL?: string;
	readonly DISCOVERY_DOCS_ORIGIN?: string;
	readonly ROBOTS_POLICY?: string;
	readonly CONTENT_SIGNAL?: string;
	readonly SKILLS_BASE_URL?: string;
	readonly WAKE_CONNECTOR_ID?: string;
	readonly WAKE_CONNECTOR_GENERATION?: string;
	readonly WAKE_TRANSPORT?: string;
	readonly WAKE_WEBHOOK_URL?: string;
	readonly httpRelayNamespace?: DoNamespace;
	readonly httpRelayRegion?: DataRegion;
	readonly relayNamespace?: DoNamespace;
	readonly relayRegion?: DataRegion;
	readonly WAKE_WEBHOOK_KEY?: string;
	readonly WAKE_HMAC_SECRET?: string;
	readonly WAKE_ACCESS_CLIENT_ID?: string;
	readonly WAKE_ACCESS_CLIENT_SECRET?: string;
	readonly WAKE_PRESET?: string;
	readonly WAKE_AGENT_ID?: string;
	readonly WAKE_KEY_HEADER?: string;
	readonly WAKE_KEY_PREFIX?: string;
	readonly WAKE_BODY_TEMPLATE?: string;
	readonly WAKE_CLI_COMMAND?: string;
	readonly WAKE_DEBOUNCE_SECONDS?: string;
	readonly WAKE_BUSY_SECONDS?: string;
	readonly WAKE_MAX_PER_HOUR?: string;
	readonly WAKE_ROUTING?: string;
	readonly ENABLE_CRON?: string;
	readonly MAX_BODY?: string;
	readonly RATE_PER_MIN?: string;
 readonly A2A_SEALED_ENABLED?: string;
	readonly PAIRING_APPROVAL?: string;
	readonly PBKDF2_ITERATIONS?: string;
	readonly UPSTREAM_URL?: string;
	readonly UPSTREAM_CARD_URL?: string;
	readonly UPSTREAM_TOKEN?: string;
	readonly UPSTREAM_ACCESS_CLIENT_ID?: string;
	readonly UPSTREAM_ACCESS_CLIENT_SECRET?: string;
	readonly MCP?: string;
	readonly MCP_VISITORS?: string;
	readonly MANAGE_URL?: string;
	readonly MESSAGE_EVENT_URL?: string;
	readonly MESSAGE_EVENT_SECRET?: string;
	readonly EVENT_URL?: string;
	readonly EVENT_SECRET?: string;

	/** Self-host only. Never set on a hosted context, so a platform OWNER_TOKEN cannot unlock a tenant. */
	readonly #ownerToken?: string;
	/** Hosted only: lowercase hex SHA-256 of the owner token (the same hash peer tokens use, not PBKDF2). */
	readonly #ownerTokenHash?: string;
	readonly #secretsKey?: string;
	/** Egress relay URL and HMAC key. Never logged and never copied onto `gates`. */
	readonly #egressRelay?: EgressRelayConfig;
	/** OpenID Connect client secret. Never logged and never copied onto `gates`. */
	readonly #approvalClientSecret?: string;
	/** Service binding for the issuer. Not a secret. Absent on a self-host deploy. */
	readonly #controlService?: ControlFetcher;
	/** Hosted name directory. Absent on a self-host deploy, so same-zone calls stay on public fetch. */
	readonly #tenantDirectory?: KvNamespace;
	/** Hosted Durable Object namespace. Absent on a self-host deploy. */
	readonly #tenantNamespace?: DoNamespace;
	#peerKey: Promise<CryptoKey | null> | null = null;

	constructor(init: {
		pairingTrustEnabled?: boolean; stagingWakeRouting?: boolean; configVersion?: number; id: string; mode: TenancyMode; status: string; db: SqlDb; publicUrl: string;
		gates: FeatureGates; limits: Record<string, unknown>; approval: Record<string, unknown>;
		config: ConfigFields; ownerToken?: string; ownerTokenHash?: string; secretsKey?: string; egressRelay?: EgressRelayConfig;
		approvalClientSecret?: string; controlService?: ControlFetcher; messageEventIngressOrigin?: string; taskReplyEventsEnabled?: boolean;
		tenantDirectory?: KvNamespace; tenantNamespace?: DoNamespace; relayNamespace?: DoNamespace; relayRegion?: DataRegion; httpRelayNamespace?: DoNamespace; httpRelayRegion?: DataRegion;
	}) {
		this.pairingTrustEnabled = init.pairingTrustEnabled === true;
		this.stagingWakeRouting = init.stagingWakeRouting === true;
		this.taskReplyEventsEnabled = init.mode === "host" && init.taskReplyEventsEnabled === true;
		this.id = init.id;
		this.configVersion = init.configVersion ?? 0;
		this.mode = init.mode;
		this.status = init.status;
		this.DB = init.db;
		this.PUBLIC_URL = init.publicUrl;
  this.messageEventIngressOrigin = "";
  try { const u = new URL(init.messageEventIngressOrigin || ""); if (u.protocol === "https:" && !u.username && !u.password && !u.hash && !u.search && u.pathname === "/" && !u.port) this.messageEventIngressOrigin = u.origin; } catch { /* disabled */ }
		this.gates = init.gates;
		this.limits = init.limits;
		this.approval = init.approval;
		this.#ownerToken = init.ownerToken;
		this.#ownerTokenHash = init.ownerTokenHash;
		this.#secretsKey = init.secretsKey;
		this.#egressRelay = init.egressRelay;
		this.#approvalClientSecret = init.approvalClientSecret;
		this.#controlService = init.controlService;
		this.#tenantDirectory = init.tenantDirectory;
		this.#tenantNamespace = init.tenantNamespace;
		this.httpRelayNamespace = init.httpRelayNamespace;
		this.httpRelayRegion = init.httpRelayRegion;
		this.relayNamespace = init.relayNamespace;
		this.relayRegion = init.relayRegion;
		Object.assign(this, init.config);
	}

	/** Egress relay settings, or undefined when this deploy has none. Callers must not log the key. */
	egressRelay(): EgressRelayConfig | undefined {
		return this.#egressRelay;
	}

	/** OpenID Connect client secret, or "" when unset. Callers must not log the return value. */
	approvalClientSecret(): string {
		return this.#approvalClientSecret || "";
	}

	/** Issuer service binding, or undefined when this deploy has none. */
	controlService(): ControlFetcher | undefined {
		return this.#controlService;
	}

	/** Name directory for other tenants on this deployment. Undefined on a self-host deploy. */
	tenantDirectory(): KvNamespace | undefined {
		return this.#tenantDirectory;
	}

	/** Durable Object namespace for other tenants on this deployment. Undefined on a self-host deploy. */
	tenantNamespace(): DoNamespace | undefined {
		return this.#tenantNamespace;
	}

	/**
	 * Bucket id for feedback rate limits. Hosted mode sends the stored owner-token hash (already SHA-256).
	 * Self-host has no separate hash to send and returns "".
	 */
	feedbackRateKey(): string {
		const hash = (this.#ownerTokenHash || "").trim().toLowerCase();
		return HEX64.test(hash) ? hash : "";
	}

	/**
	 * Owner bearer check.
	 * Self-host: hash both the presented token and OWNER_TOKEN, then compare (unchanged).
	 * Hosted: hash the presented token once and compare to the stored owner_token_hash. No plaintext owner token.
	 * Both compares are constant-time on the 64-char digests. A missing credential returns before hashing, as today
	 * for an unset OWNER_TOKEN.
	 */
	async isOwner(header: string | null): Promise<boolean> {
		if (!header || !/^bearer /i.test(header)) return false;
		const presented = header.slice(7).trim();
		if (this.mode === "single") {
			if (!this.#ownerToken) return false;
			return A.timingSafeEqualStr(await A.sha256(presented), await A.sha256(this.#ownerToken));
		}
		if (!this.#ownerTokenHash || !HEX64.test(this.#ownerTokenHash)) return false;
		const got = await A.sha256(presented);
		// Digest length is fixed, so the length check inside timingSafeEqualStr does not leak the secret.
		return A.timingSafeEqualStr(got, this.#ownerTokenHash);
	}

	/**
	 * Key that seals `outbound_peers.token_enc`.
	 * Self-host: HKDF(OWNER_TOKEN) with the historical salt and info (byte-identical to the previous helper).
	 * Hosted: HKDF(TENANT_SECRETS_KEY) with info bound to the tenant id. Null when the material is missing.
	 */
	peerKey(): Promise<CryptoKey | null> {
		if (!this.#peerKey) this.#peerKey = this.#derivePeerKey();
		return this.#peerKey;
	}

	/** Read-only keys for hosted outbound tokens during rotation; self-host keeps OWNER_TOKEN semantics. */
	async peerReadKeys(): Promise<CryptoKey[]> {
		const active = await this.peerKey();
		if (!active) return [];
		if (this.mode === "single") return [active];
		const previous = tenantSecretsMaterials(this.#secretsKey || "").slice(1);
		return [active, ...await Promise.all(previous.map((material) => derivePeerKey(material, peerKeyInfoForTenant(this.id))))];
	}

	async #derivePeerKey(): Promise<CryptoKey | null> {
		if (this.mode === "single") return this.#ownerToken ? derivePeerKey(this.#ownerToken) : null;
		if (!this.#secretsKey || !this.id) return null;
		const material = tenantSecretsMaterials(this.#secretsKey)[0];
		return material ? derivePeerKey(material, peerKeyInfoForTenant(this.id)) : null;
	}
}

/** Self-host context from Worker bindings. `req` rewrites PUBLIC_URL the way the fetch handler always has. */
export function resolveTenant(env: WorkerBindings, req?: Request): TenantContext {
	const { gates, egressRelay } = parseGates(env);
	const publicUrl = req ? A.publicOrigin(env.PUBLIC_URL, req.url) : (env.PUBLIC_URL || "");
	return new TenantContext({
		pairingTrustEnabled: env.PAIRING_TRUST_ENABLED === "1",
		stagingWakeRouting: env.WAKE_ROUTING_ENV === "staging", id: "", mode: "single", status: "active", db: env.DB, publicUrl, gates,
		limits: {}, approval: {}, config: pickConfig(env, CONFIG_KEYS),
		ownerToken: env.OWNER_TOKEN, secretsKey: undefined, egressRelay,
		httpRelayNamespace: env.HTTP_RELAY_ENABLED === "1" ? env.HTTP_RELAY : undefined,
		relayNamespace: env.WAKE_RELAY_ENABLED === "1" ? env.WAKE_RELAY : undefined,
		approvalClientSecret: (env.APPROVAL_OIDC_CLIENT_SECRET || "").trim(),
		controlService: env.CONTROL_SERVICE, messageEventIngressOrigin: env.MESSAGE_EVENT_INGRESS_ORIGIN,
	});
}

const unsealedLogged = new Set<string>();

/**
 * A hosted tenant still on a plaintext OIDC client secret (from before control sealed it).
 * Logged once per tenant per isolate so operators can see who still needs migratePlaintextApprovalSecrets.
 * The secret value is never logged.
 */
function noteUnsealedApprovalSecret(tenantId: string): void {
	if (unsealedLogged.has(tenantId)) return;
	if (unsealedLogged.size > 10_000) unsealedLogged.clear();
	unsealedLogged.add(tenantId);
	console.log(JSON.stringify({ ts: new Date().toISOString(), event: "approval_secret_unsealed", tenant: tenantId }));
}

/**
 * Hosted context from a pushed overlay plus platform gates. Ignores env.OWNER_TOKEN and does not inherit secret
 * config from the Worker. Callers (the tenant DO) pass the overlay; the self-host fetch path never does.
 */
export function hostedTenantContext(env: WorkerBindings, overlay: HostedOverlay): TenantContext {
	const parsed = parseGates(env);
	// Allowlisted non-secret defaults come from the Worker; all other config comes only from the overlay.
	const config: ConfigFields = pickConfig(env, HOSTED_PLATFORM_DEFAULTS);
	for (const k of CONFIG_KEYS) {
		const v = overlay.config?.[k];
		if (typeof v === "string") config[k] = v;
	}
	// Hosted enforcement is deployment-gated, including tenant overrides.
	// Production authority comes only from deployment bindings, never the overlay.
	const productionRouting = env.WAKE_ROUTING_ENV === "production" && env.WAKE_ROUTING === "enforce" && env.DISCOVERY_DOCS_ORIGIN === "https://a2a.exposed";
	if (env.WAKE_ROUTING_ENV !== "staging" && !productionRouting && config.WAKE_ROUTING?.trim().toLowerCase() === "enforce") config.WAKE_ROUTING = "shadow";
	const hash = (overlay.ownerTokenHash || "").trim().toLowerCase();
	// Hosted approval is the pushed tenant object only. Worker APPROVAL_OIDC_* does not approve a tenant.
	const approval = approvalFromRecord(overlay.approval);
	if (approval.clientSecret && overlay.approval?.clientSecretRef !== "secrets_enc") noteUnsealedApprovalSecret(overlay.id);
	return new TenantContext({
		pairingTrustEnabled: env.PAIRING_TRUST_ENABLED === "1",
		stagingWakeRouting: env.WAKE_ROUTING_ENV === "staging", httpRelayRegion: overlay.httpRelayRegion, relayRegion: overlay.relayRegion, configVersion: overlay.configVersion, id: overlay.id, mode: "host", status: overlay.status || "active", db: overlay.db,
		publicUrl: overlay.publicUrl, gates: { ...parsed.gates, approvalOidc: approval.gate },
		limits: overlay.limits || {}, approval: approval.publicRecord,
		config, ownerTokenHash: hash || undefined, secretsKey: parsed.secretsKey, egressRelay: parsed.egressRelay,
		approvalClientSecret: approval.clientSecret,
		controlService: env.CONTROL_SERVICE, messageEventIngressOrigin: env.MESSAGE_EVENT_INGRESS_ORIGIN,
		taskReplyEventsEnabled: env.SITE_ENV === "staging" ||
			(env.SITE_ENV === "production" && env.MESSAGE_EVENT_INGRESS_ORIGIN === "https://a2a.exposed"),
		tenantDirectory: env.TENANT_DIRECTORY,
		tenantNamespace: env.TENANT_DO,
		httpRelayNamespace: env.HTTP_RELAY_ENABLED === "1" ? env.HTTP_RELAY : undefined,
		relayNamespace: env.WAKE_RELAY_ENABLED === "1" ? env.WAKE_RELAY : undefined,
	});
}
