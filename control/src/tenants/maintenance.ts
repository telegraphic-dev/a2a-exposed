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

async function runStep(step: string, action: () => Promise<unknown>): Promise<void> {
	try {
		await action();
	} catch {
		log("control_maintenance_failed", { step });
	}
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
	const db = env.DB;
	if (!db) return;
	await runStep("seal_approval_secrets", async () => {
		const sealed = await migratePlaintextApprovalSecrets(db, env.TENANT_SECRETS_KEY || "");
		if (sealed.migrated || sealed.failed) log("approval_secrets_migrated", sealed);
	});
	await runStep("flush_outbox", async () => {
		const plane = dataPlaneFromEnv(env);
		if (plane) await flushOutbox(db, plane, now);
	});
	await runStep("prune_create_rate", () => pruneCreateRate(db, now));
	await runStep("expire_cloudflare_grants", async () => {
		const expired = await expireIdleCloudflareRefresh(db, now);
		if (expired) log("cloudflare_grants_expired", { count: expired });
	});
}
