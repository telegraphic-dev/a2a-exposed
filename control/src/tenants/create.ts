import { newApprovalClient } from "./approval.ts";
import { pairingEventConfig } from "./events.ts";
import { ipRateBucket } from "../core/ip.ts";
import type { Sql } from "../core/sql.ts";
import { deliverOutbox, type DataPlane, type OutboxRow } from "./push.ts";
import { parseTenantLabel, reservedLabelsFromHostnames, storedTenantDomain, tenantLabel, tenantNameProblem } from "./reserved.ts";
import { sealWakeSecrets } from "./wake-secrets.ts";

export interface CreatedTenant {
	id: string;
	name: string;
	/** Name on the first tenant domain, the host `<name>.<domain>` on another one. Owner routes take this. */
	label: string;
	status: string;
	region: string;
	publicUrl: string | null;
	ownerToken: string;
	version: number;
	pushed: boolean;
}

/** Safe finite default free-agent cap when FREE_AGENT_LIMIT / control_settings is unset. */
export const DEFAULT_FREE_AGENT_LIMIT = 2;
export const DEFAULT_CREATES_PER_ACCOUNT_PER_DAY = 10;
export const DEFAULT_CREATES_PER_IP_PER_HOUR = 20;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Unset or not a non-negative integer: falls back to the safe finite default (DEFAULT_FREE_AGENT_LIMIT). */
export function configuredFreeAgentLimit(value: string | undefined): number {
	const trimmed = (value ?? "").trim();
	if (!/^\d+$/.test(trimmed)) return DEFAULT_FREE_AGENT_LIMIT;
	const parsed = Number(trimmed);
	return Number.isSafeInteger(parsed) ? parsed : DEFAULT_FREE_AGENT_LIMIT;
}

/** Update the deployment-wide default free-agent cap in control_settings (config/deploy path). */
export async function setFreeAgentLimit(db: Sql, limit: number): Promise<void> {
	if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("freeAgentLimit must be a non-negative integer");
	await db.prepare(
		`INSERT INTO control_settings (id, free_agent_limit) VALUES (1, ?)
		 ON CONFLICT(id) DO UPDATE SET free_agent_limit = excluded.free_agent_limit`,
	).bind(limit).run();
}

/** The account column wins. Null uses the configured default (falling back to DEFAULT_FREE_AGENT_LIMIT). */
export async function accountAgentLimit(db: Sql, accountId: string, freeAgentLimit: number | null = DEFAULT_FREE_AGENT_LIMIT): Promise<number> {
	const fallback = freeAgentLimit != null && Number.isSafeInteger(freeAgentLimit) && freeAgentLimit >= 0 ? freeAgentLimit : DEFAULT_FREE_AGENT_LIMIT;
	const row = await db.prepare('SELECT agent_limit AS n FROM "user" WHERE id = ?').bind(accountId).first<{ n: number | null }>();
	if (!row || row.n == null) return fallback;
	const parsed = Number(row.n);
	return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export type CreateResult =
	| { ok: true; tenant: CreatedTenant }
	| { ok: false; error: "invalid_name" | "reserved_name" | "taken" | "limit" | "rate_limited" | "client_ip_required" | "person_exists" };

/** Delete creation rate counters whose window has ended. Uses the expires_ms index. */
export async function pruneCreateRate(db: Sql, nowMs: number = Date.now()): Promise<number> {
	const result = await db.prepare("DELETE FROM tenant_create_rate WHERE expires_ms <= ?").bind(nowMs).run();
	return Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0);
}

async function reserveCreateRate(db: Sql, scope: string, bucket: string, windowMs: number, nowMs: number): Promise<{ count: number; windowStart: number }> {
	const windowStart = Math.floor(nowMs / windowMs);
	const expiresMs = (windowStart + 1) * windowMs;
	const row = await db.prepare(
		`INSERT INTO tenant_create_rate (scope, bucket, window_start, count, expires_ms) VALUES (?, ?, ?, 1, ?)
		 ON CONFLICT(scope, bucket, window_start) DO UPDATE SET count = count + 1 RETURNING count`,
	).bind(scope, bucket, windowStart, expiresMs).first<{ count: number }>();
	return { count: row?.count ?? 0, windowStart };
}

async function releaseCreateRate(db: Sql, scope: string, bucket: string, windowStart: number): Promise<void> {
	await db.prepare(
		"UPDATE tenant_create_rate SET count = MAX(0, count - 1) WHERE scope = ? AND bucket = ? AND window_start = ?",
	).bind(scope, bucket, windowStart).run();
}

function regionOf(dataRegion: string | undefined): string {
	const value = (dataRegion || "").trim().toLowerCase();
	return value === "eu" || value === "fedramp" ? value : "default";
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `a2aot_` plus 32 random bytes, base64url. Shown once. Only the SHA-256 hash is stored. */
export function newOwnerToken(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	let raw = "";
	for (const byte of bytes) raw += String.fromCharCode(byte);
	return `a2aot_${btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

export async function createTenant(
	db: Sql,
	plane: DataPlane,
	input: {
		accountId: string; name: string; domain?: string; dataRegion?: string; issuer?: string; label?: string;
		/**
		 * The deployment's first tenant domain (`TENANT_DOMAIN`). When `domain` differs from it, the agent is
		 * created on that other domain: its name only needs to be free there. Unset: `domain` is the first one.
		 */
		primaryDomain?: string;
		/**
		 * The requesting client's IP (for example `cf-connecting-ip`), bucketed for the per-IP creation limit
		 * (IPv4 /32, IPv6 /64). Required: an empty value is refused with `client_ip_required`.
		 * The deployment-wide agent cap is not an input; set it with `setFreeAgentLimit` from config.
		 */
		clientIp: string;
		/** Override default per-account daily creation limit (default 10). */
		maxCreatesPerAccountPerDay?: number;
		/** Override default per-IP hourly creation limit (default 20). */
		maxCreatesPerIpPerHour?: number;
		/** Optional clock override for deterministic tests. */
		nowMs?: number;
		/** Optional additional reserved labels or served overlay hostnames/URLs. */
		extraReserved?: Iterable<string>;
		servedHostnames?: Iterable<string>;
		/**
		 * https URL and secret for pairing events, plus the key that seals the secret.
		 * A partial pair, or a secret that cannot be sealed, is left out of the tenant.
		 */
		eventUrl?: string; eventSecret?: string; secretsKey?: string;
		/** "person": the account's person card (AGENT_KIND=person). Outside the agent limit; one per account. */
		kind?: "person";
	},
): Promise<CreateResult> {
	const clientIp = typeof input.clientIp === "string" ? input.clientIp.trim() : "";
	if (!clientIp) return { ok: false, error: "client_ip_required" };
	const name = input.name.trim().toLowerCase();
	const derivedHosts: string[] = [];
	if (input.issuer) derivedHosts.push(input.issuer);
	if (input.eventUrl) derivedHosts.push(input.eventUrl);
	if (input.servedHostnames) for (const h of input.servedHostnames) derivedHosts.push(h);
	const extra = reservedLabelsFromHostnames(derivedHosts, input.domain);
	if (input.extraReserved) {
		for (const item of input.extraReserved) {
			const clean = item.trim().toLowerCase();
			if (clean) extra.add(clean);
		}
	}
	const problem = tenantNameProblem(name, extra);
	if (problem) return { ok: false, error: problem === "reserved_name" ? "reserved_name" : "invalid_name" };
	// The same name on another tenant domain is a different agent.
	const storedDomain = storedTenantDomain(input.domain, input.primaryDomain);
	const label = tenantLabel(name, storedDomain);
	if (!parseTenantLabel(label)) return { ok: false, error: "invalid_name" };
	const existing = await db.prepare("SELECT id FROM tenants WHERE name = ?").bind(label).first<{ id: string }>();
	if (existing) return { ok: false, error: "taken" };

	const nowMs = input.nowMs ?? Date.now();
	const now = new Date(nowMs).toISOString();
	const held = await db.prepare(
		"SELECT owner_account_id, hold_until FROM released_tenant_names WHERE name = ?",
	).bind(label).first<{ owner_account_id: string; hold_until: string }>();
	if (held && held.owner_account_id !== input.accountId && held.hold_until > now) {
		return { ok: false, error: "taken" };
	}
	const acctMax = input.maxCreatesPerAccountPerDay ?? DEFAULT_CREATES_PER_ACCOUNT_PER_DAY;
	const ipMax = input.maxCreatesPerIpPerHour ?? DEFAULT_CREATES_PER_IP_PER_HOUR;
	await pruneCreateRate(db, nowMs);
	const acctRate = await reserveCreateRate(db, "account", input.accountId, DAY_MS, nowMs);
	if (acctRate.count > acctMax) {
		await releaseCreateRate(db, "account", input.accountId, acctRate.windowStart);
		return { ok: false, error: "rate_limited" };
	}
	const ipBucket = ipRateBucket(clientIp);
	const ipRate = await reserveCreateRate(db, "ip", ipBucket, HOUR_MS, nowMs);
	if (ipRate.count > ipMax) {
		await releaseCreateRate(db, "account", input.accountId, acctRate.windowStart);
		await releaseCreateRate(db, "ip", ipBucket, ipRate.windowStart);
		return { ok: false, error: "rate_limited" };
	}

	const id = crypto.randomUUID();
	const token = newOwnerToken();
	const hash = await sha256(token);
	const region = regionOf(input.dataRegion);
	const domain = (input.domain || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
	const publicUrl = domain ? `https://${name}.${domain}` : null;
	const ikm = (input.secretsKey || "").trim();
	const events = input.eventUrl && input.eventSecret ? pairingEventConfig(input.eventUrl, input.eventSecret) : null;
	const rawClient = await newApprovalClient({ accountId: input.accountId, issuer: input.issuer || "", publicUrl, label: input.label });
	const toSeal: Record<string, string> = {};
	if (events) toSeal.EVENT_SECRET = events.EVENT_SECRET;
	if (rawClient) toSeal.APPROVAL_OIDC_CLIENT_SECRET = rawClient.clientSecret;
	const secretsEnc = Object.keys(toSeal).length > 0 && ikm
		? await sealWakeSecrets(ikm, id, toSeal)
		: null;
	const config: Record<string, string> = { AGENT_NAME: name };
	if (input.kind === "person") config.AGENT_KIND = "person";
	if (events && secretsEnc) config.EVENT_URL = events.EVENT_URL;
	const client = rawClient && secretsEnc ? rawClient : null;
	const approval = client?.approval ?? {};
	const version = 1;
	try {
		await db.batch([
			db.prepare(
				`INSERT INTO tenants (
				   id, name, owner_account_id, status, region, config_json, limits_json, approval_json,
				   owner_token_hash, secrets_enc, config_version, created_at, updated_at, domain
				 ) VALUES (?, ?, ?, 'active', ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)`,
			).bind(id, label, input.accountId, region, JSON.stringify(config), JSON.stringify(approval), hash, secretsEnc, version, now, now, storedDomain),
			...(client ? [db.prepare(
				"INSERT INTO oauth_client (id, secret_hash, owner_account_id, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)",
			).bind(client.clientId, client.secretHash, input.accountId, JSON.stringify(client.redirectUris), now)] : []),
			db.prepare("INSERT INTO config_outbox (tenant_id, version, created_at) VALUES (?, ?, ?)").bind(id, version, now),
			db.prepare("DELETE FROM released_tenant_names WHERE name = ?").bind(label),
		]);
	} catch (error) {
		await releaseCreateRate(db, "account", input.accountId, acctRate.windowStart);
		await releaseCreateRate(db, "ip", ipBucket, ipRate.windowStart);
		const message = String(error);
		if (message.includes("agent_limit")) return { ok: false, error: "limit" };
		if (message.includes("tenants_one_person") || (input.kind === "person" && /owner_account_id/.test(message))) return { ok: false, error: "person_exists" };
		if (message.includes("name_held") || /unique|constraint/i.test(message)) return { ok: false, error: "taken" };
		throw error;
	}
	const row: OutboxRow = {
		id, name, status: "active", region,
		config_json: JSON.stringify(config), limits_json: "{}", approval_json: JSON.stringify(approval),
		owner_token_hash: hash, secrets_enc: secretsEnc, version, created_at: now, domain: storedDomain,
	};
	let pushed = false;
	try { pushed = await deliverOutbox(db, plane, row); }
	catch (error) {
		console.log(JSON.stringify({ ts: now, event: "outbox_push_failed", tenant: id, error: String(error).slice(0, 200) }));
	}
	return {
		ok: true,
		tenant: {
			id, name, label, status: "active", region, version, pushed, ownerToken: token,
			publicUrl,
		},
	};
}

/**
 * `domain` is the deployment's first tenant domain. An agent created on another domain uses that one, and its
 * `label` (`<name>.<domain>` off the first domain) is what the owner routes take in place of the name.
 */
export async function listTenants(db: Sql, accountId: string, domain?: string): Promise<{ id: string; name: string; label: string; domain: string; status: string; region: string; publicUrl: string | null; version: number; createdAt: string; kind: "agent" | "person" }[]> {
	const listed = await db.prepare(
		"SELECT id, tenant_name AS name, status, region, config_version, created_at, domain, json_extract(config_json, '$.AGENT_KIND') AS kind FROM tenants WHERE owner_account_id = ? ORDER BY created_at",
	).bind(accountId).all<{ id: string; name: string; status: string; region: string; config_version: number; created_at: string; domain: string | null; kind: string | null }>();
	const fallback = (domain || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
	return listed.results.map((row) => ({
		id: row.id,
		name: row.name,
		label: tenantLabel(row.name, row.domain || ""),
		domain: row.domain || fallback,
		status: row.status,
		region: row.region,
		version: row.config_version,
		createdAt: row.created_at,
		publicUrl: (row.domain || fallback) ? `https://${row.name}.${row.domain || fallback}` : null,
		kind: row.kind === "person" ? "person" as const : "agent" as const,
	}));
}
