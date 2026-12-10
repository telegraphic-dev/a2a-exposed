// createTenant input contract: the caller cannot change the deployment-wide agent cap, a client IP is required
// for the per-IP creation limit, and expired rate counters are pruned.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTenant } from "../src/tenants/create.ts";
import { runControlMaintenance } from "../src/tenants/maintenance.ts";
import type { DataPlane } from "../src/tenants/push.ts";
import { openDb } from "./sql.ts";

const plane: DataPlane = { async putDirectory() {}, async pushConfig(body) { return { version: body.version, applied: true }; } };

test("a create request cannot change the deployment-wide free agent cap", async () => {
	const db = openDb();
	await db.prepare("INSERT INTO control_settings (id, free_agent_limit) VALUES (1, 1)").run();
	const created = await createTenant(db, plane, { accountId: "acct", name: "capone", clientIp: "198.51.100.7", freeAgentLimit: 50 } as never);
	assert.equal(created.ok, true);
	const setting = await db.prepare("SELECT free_agent_limit FROM control_settings WHERE id = 1").first<{ free_agent_limit: number }>();
	assert.equal(setting?.free_agent_limit, 1);
	assert.deepEqual(await createTenant(db, plane, { accountId: "acct", name: "captwo", clientIp: "198.51.100.7", freeAgentLimit: 50 } as never), { ok: false, error: "limit" });
});

test("a create without a client IP is refused before anything is written", async () => {
	const db = openDb();
	for (const clientIp of [undefined, "", "   "]) {
		const result = await createTenant(db, plane, { accountId: "acct", name: "noip1", clientIp } as never);
		assert.deepEqual(result, { ok: false, error: "client_ip_required" }, JSON.stringify(clientIp));
	}
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenants").first<{ n: number }>())?.n, 0);
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenant_create_rate").first<{ n: number }>())?.n, 0);
	assert.equal((await createTenant(db, plane, { accountId: "acct", name: "noip1", clientIp: "198.51.100.7" })).ok, true);
});

test("expired creation rate counters are pruned on create and by scheduled maintenance", async () => {
	const db = openDb();
	const t0 = Date.parse("2026-06-01T00:00:00.000Z");
	assert.equal((await createTenant(db, plane, { accountId: "acct", name: "rateold", clientIp: "198.51.100.7", nowMs: t0 })).ok, true);
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenant_create_rate").first<{ n: number }>())?.n, 2);
	// Two days later both the hourly IP and daily account windows have expired.
	const t1 = t0 + 2 * 86_400_000;
	assert.equal((await createTenant(db, plane, { accountId: "acct", name: "ratenew", clientIp: "198.51.100.8", nowMs: t1 })).ok, true);
	const rows = await db.prepare("SELECT expires_ms FROM tenant_create_rate").all<{ expires_ms: number }>();
	assert.equal(rows.results.length, 2);
	for (const row of rows.results) assert.ok(row.expires_ms > t1, "only live windows remain");

	await db.prepare("INSERT INTO tenant_create_rate (scope, bucket, window_start, count, expires_ms) VALUES ('ip', 'v4:203.0.113.1', 1, 1, 1000)").run();
	await runControlMaintenance({ DB: db } as never);
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenant_create_rate WHERE expires_ms = 1000").first<{ n: number }>())?.n, 0);
});
