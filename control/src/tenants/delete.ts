import type { Sql } from "../core/sql.ts";
import { pushFromRow, withOutboxLock, type DataPlane, type OutboxRow } from "./push.ts";
import { tenantForAccount } from "./wake.ts";
import { tenantLabel } from "./reserved.ts";

export type DeleteResult = { ok: true } | { ok: false; error: "failed" | "unavailable" };

/** Default cooldown before another account may claim a deleted tenant name. */
export const DEFAULT_NAME_HOLD_DAYS = 30;
const DAY_MS = 86_400_000;

function approvalClientId(approvalJson: string): string {
	try {
		const parsed = JSON.parse(approvalJson) as Record<string, unknown>;
		return typeof parsed?.clientId === "string" ? parsed.clientId.trim() : "";
	} catch {
		return "";
	}
}

/**
 * True when a redirect URI points at this agent. Without a known domain any `<name>.` host matches, except
 * `excludeHosts`: the same name on another tenant domain is a different agent with its own client.
 */
function redirectTargetsTenant(redirectUrisJson: string, name: string, domain: string, excludeHosts: readonly string[] = []): boolean {
	try {
		const uris = JSON.parse(redirectUrisJson) as unknown;
		if (!Array.isArray(uris)) return false;
		const exactHost = domain ? `${name}.${domain}` : "";
		const prefix = `${name}.`;
		for (const uri of uris) {
			if (typeof uri !== "string") continue;
			let host = "";
			try { host = new URL(uri).hostname.toLowerCase(); } catch { continue; }
			if (exactHost ? host === exactHost : host.startsWith(prefix) && !excludeHosts.includes(host)) return true;
		}
	} catch { /* ignore malformed JSON */ }
	return false;
}

/**
 * Remove one agent the account owns.
 * The control row is deleted last, so the agent-limit slot stays taken until the Durable Object
 * storage is gone. The directory entry stays, with status `deleted`, so an older put cannot make
 * the hostname active again. A new agent id may replace that tombstone. Delivery of an outbox row
 * takes the same lock and reads the tenant again, so a flush that already loaded the row does not
 * write it back. A retry continues from `deleting`.
 */
export async function deleteTenant(
	db: Sql,
	plane: DataPlane,
	input: { accountId: string; name: string; domain?: string; holdDays?: number; nowMs?: number },
): Promise<DeleteResult> {
	const wipe = plane.deleteStorage;
	if (!wipe) return { ok: false, error: "unavailable" };
	try {
		return await withOutboxLock(db, () => deleteTenantLocked(db, plane, wipe, input));
	} catch (error) {
		console.log(JSON.stringify({ ts: new Date().toISOString(), event: "agent_delete_failed", error: String(error).slice(0, 200) }));
		return { ok: false, error: "failed" };
	}
}

async function deleteTenantLocked(
	db: Sql,
	plane: DataPlane,
	wipe: (tenantId: string, region: string) => Promise<void>,
	input: { accountId: string; name: string; domain?: string; holdDays?: number; nowMs?: number },
): Promise<DeleteResult> {
	const marked = await markDeleting(db, input.accountId, input.name);
	if (marked === "missing") return { ok: true };
	if (marked === "failed") return { ok: false, error: "failed" };
	await db.prepare("DELETE FROM config_outbox WHERE tenant_id = ?").bind(marked.id).run();
	const nowMs = input.nowMs ?? Date.now();
	const now = new Date(nowMs).toISOString();
	const body = pushFromRow({
		id: marked.id,
		name: marked.name,
		status: "deleting",
		region: marked.region,
		config_json: marked.config_json,
		limits_json: marked.limits_json,
		approval_json: marked.approval_json,
		owner_token_hash: marked.owner_token_hash,
		secrets_enc: marked.secrets_enc,
		version: marked.config_version,
		created_at: now,
		domain: marked.domain,
	} satisfies OutboxRow);
	try {
		await plane.putDirectory(tenantLabel(marked.name, marked.domain), { id: marked.id, status: "deleting", region: marked.region, version: marked.config_version });
		await plane.pushConfig(body, marked.region);
		await wipe(marked.id, marked.region);
		// Keep the key. Deleting it would let a stale put recreate an active hostname.
		await plane.putDirectory(tenantLabel(marked.name, marked.domain), { id: marked.id, status: "deleted", region: marked.region, version: marked.config_version });
	} catch (error) {
		console.log(JSON.stringify({ ts: now, event: "agent_delete_failed", tenant: marked.id, error: String(error).slice(0, 200) }));
		return { ok: false, error: "failed" };
	}
	const holdDays = typeof input.holdDays === "number" && Number.isFinite(input.holdDays) && input.holdDays >= 0
		? input.holdDays
		: DEFAULT_NAME_HOLD_DAYS;
	const holdUntil = new Date(nowMs + Math.round(holdDays * DAY_MS)).toISOString();
	const domain = (input.domain || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
	const clientIds = new Set<string>();
	const directClient = approvalClientId(marked.approval_json);
	if (directClient) clientIds.add(directClient);
	const existingClients = await db.prepare(
		"SELECT id, redirect_uris FROM oauth_client WHERE owner_account_id = ?",
	).bind(input.accountId).all<{ id: string; redirect_uris: string }>();
	// The same account may own this name on another tenant domain. Those hosts belong to that agent.
	const siblings = await db.prepare(
		"SELECT domain FROM tenants WHERE owner_account_id = ? AND tenant_name = ? AND id != ? AND domain != ''",
	).bind(input.accountId, marked.name, marked.id).all<{ domain: string }>();
	const siblingHosts = siblings.results.map((row) => `${marked.name}.${row.domain}`);
	for (const row of existingClients.results) {
		if (redirectTargetsTenant(row.redirect_uris, marked.name, marked.domain || domain, siblingHosts)) clientIds.add(row.id);
	}
	const cleanup = [
		db.prepare("DELETE FROM config_outbox WHERE tenant_id = ?").bind(marked.id),
		...[...clientIds].flatMap((cid) => [
			db.prepare("DELETE FROM oauth_code WHERE client_id = ?").bind(cid),
			db.prepare("DELETE FROM oauth_client WHERE id = ? AND owner_account_id = ?").bind(cid, input.accountId),
		]),
		...(holdDays > 0 ? [db.prepare(
			`INSERT INTO released_tenant_names (name, owner_account_id, released_at, hold_until) VALUES (?, ?, ?, ?)
			 ON CONFLICT(name) DO UPDATE SET owner_account_id = excluded.owner_account_id, released_at = excluded.released_at, hold_until = excluded.hold_until`,
		).bind(tenantLabel(marked.name, marked.domain), input.accountId, now, holdUntil)] : []),
		db.prepare("DELETE FROM tenants WHERE id = ? AND owner_account_id = ?").bind(marked.id, input.accountId),
	];
	const results = await db.batch(cleanup) as { meta?: { changes?: number } }[] | undefined;
	const removed = Array.isArray(results) ? results[results.length - 1] : undefined;
	if ((removed?.meta?.changes ?? 0) === 1) return { ok: true };
	const still = await tenantForAccount(db, input.accountId, input.name);
	return still ? { ok: false, error: "failed" } : { ok: true };
}

async function markDeleting(db: Sql, accountId: string, name: string) {
	const row = await tenantForAccount(db, accountId, name);
	if (!row) return "missing" as const;
	if (row.status === "deleting" || row.status === "deleted") return row;
	const version = row.config_version + 1;
	const now = new Date().toISOString();
	const updated = await db.prepare(
		`UPDATE tenants SET status = 'deleting', config_version = ?, updated_at = ?
		 WHERE id = ? AND owner_account_id = ? AND config_version = ? AND status NOT IN ('deleting', 'deleted')`,
	).bind(version, now, row.id, accountId, row.config_version).run();
	if ((updated.meta?.changes ?? 0) === 1) return { ...row, status: "deleting", config_version: version };
	const again = await tenantForAccount(db, accountId, name);
	if (!again) return "missing" as const;
	if (again.status !== "deleting" && again.status !== "deleted") return "failed" as const;
	return again;
}
