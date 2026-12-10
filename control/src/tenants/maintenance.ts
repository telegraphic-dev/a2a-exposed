// Periodic control-plane upkeep. The control Worker's cron runs it; an overlay app with its own
// scheduled handler calls runControlMaintenance from there. Every step is idempotent.
import type { ControlEnv } from "../env.ts";
import { migratePlaintextApprovalSecrets } from "./approval.ts";
import { pruneCreateRate } from "./create.ts";
import { expireIdleCloudflareRefresh } from "../provision/grant.ts";
import { dataPlaneFromEnv, flushOutbox } from "./push.ts";

function log(event: string, fields: Record<string, unknown>): void {
	console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

/**
 * 1. Seal any plaintext OIDC client secret still in approval_json (rows from before sealing).
 *    Rows it cannot seal (no TENANT_SECRETS_KEY, unreadable secrets_enc) stay as they are and are counted as failed.
 * 2. Push queued config to the data plane, including the versions step 1 queued.
 * 3. Delete tenant creation rate counters whose window has ended.
 * 4. Drop stored Cloudflare refresh tokens of setups and removals idle for a day.
 * Logs counts only, never a secret.
 */
export async function runControlMaintenance(env: ControlEnv, now: number = Date.now()): Promise<void> {
	if (!env.DB) return;
	const sealed = await migratePlaintextApprovalSecrets(env.DB, env.TENANT_SECRETS_KEY || "");
	if (sealed.migrated || sealed.failed) log("approval_secrets_migrated", sealed);
	const plane = dataPlaneFromEnv(env);
	if (plane) await flushOutbox(env.DB, plane);
	await pruneCreateRate(env.DB, now);
	const expired = await expireIdleCloudflareRefresh(env.DB, now);
	if (expired) log("cloudflare_grants_expired", { count: expired });
}
