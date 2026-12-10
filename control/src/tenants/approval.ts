import type { Sql } from "../core/sql.ts";
import { openWakeSecrets, sealWakeSecrets, type WakeSecrets } from "./wake-secrets.ts";

export interface ApprovalClient {
	clientId: string;
	secretHash: string;
	redirectUris: string[];
	clientSecret: string;
	approval: Record<string, unknown>;
}

/** https origin, or "" when the value is empty, not https, or carries userinfo. */
export function httpsOrigin(value: string | undefined): string {
	const raw = (value || "").trim();
	if (!raw) return "";
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" || url.username || url.password) return "";
		return url.origin;
	} catch {
		return "";
	}
}

function bytes(size: number): Uint8Array {
	const out = new Uint8Array(size);
	crypto.getRandomValues(out);
	return out;
}

function b64url(data: Uint8Array): string {
	let raw = "";
	for (const byte of data) raw += String.fromCharCode(byte);
	return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function buttonLabel(value: string | undefined): string {
	const label = (value || "").trim();
	if (!label || label.length > 40 || /[\u0000-\u001f<>]/.test(label)) return "";
	return label;
}

function callbackUris(publicUrl: string | null): string[] {
	if (!publicUrl) return [];
	try {
		const url = new URL(publicUrl);
		if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return [];
	} catch {
		return [];
	}
	return [`${publicUrl}/device/oidc/callback`, `${publicUrl}/oauth/authorize/oidc/callback`];
}

/** Confidential client for one tenant. Null when there is no https issuer or public host. */
export async function newApprovalClient(input: {
	accountId: string;
	issuer: string;
	publicUrl: string | null;
	label?: string;
}): Promise<ApprovalClient | null> {
	const issuer = httpsOrigin(input.issuer);
	const redirectUris = callbackUris(input.publicUrl);
	if (!issuer || !redirectUris.length) return null;
	const clientId = `a2ac_${b64url(bytes(16))}`;
	const clientSecret = `a2acs_${b64url(bytes(32))}`;
	const label = buttonLabel(input.label);
	const approval: Record<string, unknown> = {
		issuer,
		clientId,
		clientSecretRef: "secrets_enc",
		allowedSubjects: [input.accountId],
		methods: ["oidc"],
	};
	if (label) approval.label = label;
	return { clientId, clientSecret, secretHash: await sha256(clientSecret), redirectUris, approval };
}

/**
 * Migrate existing tenant rows whose approval_json still carries a plaintext OIDC clientSecret:
 * seal the secret into secrets_enc (preserving any existing sealed secrets), remove it from
 * approval_json, set clientSecretRef = "secrets_enc", bump config_version, and enqueue outbox.
 * Fails closed per row if secretsKey is missing or existing secrets_enc cannot be decrypted.
 */
export async function migratePlaintextApprovalSecrets(
	db: Sql,
	secretsKey: string,
	opts: { nowMs?: number } = {},
): Promise<{ migrated: number; failed: number }> {
	const ikm = (secretsKey || "").trim();
	const rows = await db.prepare(
		`SELECT id, approval_json, secrets_enc, config_version
		 FROM tenants
		 WHERE instr(approval_json, '"clientSecret":') > 0 OR instr(approval_json, '"client_secret":') > 0`,
	).all<{ id: string; approval_json: string; secrets_enc: string | null; config_version: number }>();
	let migrated = 0;
	let failed = 0;
	const now = new Date(opts.nowMs ?? Date.now()).toISOString();
	for (const row of rows.results) {
		let parsed: Record<string, unknown>;
		try {
			const raw = JSON.parse(row.approval_json) as unknown;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			parsed = { ...(raw as Record<string, unknown>) };
		} catch {
			failed += 1;
			continue;
		}
		const plain = typeof parsed.clientSecret === "string" ? parsed.clientSecret.trim()
			: typeof parsed.client_secret === "string" ? parsed.client_secret.trim() : "";
		if (!plain) continue;
		if (!ikm) { failed += 1; continue; }
		let current: WakeSecrets = {};
		if (row.secrets_enc) {
			const opened = await openWakeSecrets(ikm, row.id, row.secrets_enc);
			if (!opened) { failed += 1; continue; }
			current = { ...opened };
		}
		current.APPROVAL_OIDC_CLIENT_SECRET = plain;
		const sealed = await sealWakeSecrets(ikm, row.id, current);
		if (!sealed) { failed += 1; continue; }
		delete parsed.clientSecret;
		delete parsed.client_secret;
		parsed.clientSecretRef = "secrets_enc";
		const nextVersion = row.config_version + 1;
		const res = await db.batch([
			db.prepare(
				`UPDATE tenants SET approval_json = ?, secrets_enc = ?, config_version = ?, updated_at = ?
				 WHERE id = ? AND config_version = ?`,
			).bind(JSON.stringify(parsed), sealed, nextVersion, now, row.id, row.config_version),
			db.prepare(
				`INSERT INTO config_outbox (tenant_id, version, created_at)
				 SELECT id, ?, ? FROM tenants WHERE id = ? AND config_version = ? AND changes() = 1`,
			).bind(nextVersion, now, row.id, nextVersion),
		]) as { meta?: { changes?: number } }[];
		if (res[0]?.meta?.changes === 1) migrated += 1;
		else failed += 1;
	}
	return { migrated, failed };
}
