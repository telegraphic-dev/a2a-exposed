import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { runControlMaintenance } from "../src/tenants/maintenance.ts";
import { migratePlaintextApprovalSecrets } from "../src/tenants/approval.ts";
import { openWakeSecrets } from "../src/tenants/wake-secrets.ts";
import { openDb } from "./sql.ts";

const legacyApproval = JSON.stringify({
	issuer: "https://id.example.com",
	clientId: "a2ac_legacyClient",
	clientSecret: "a2acs_legacyPlaintextClientSecret1234567890",
	allowedSubjects: ["acct-legacy"],
	methods: ["oidc"],
});

test("plaintext secret migration reads only rows with a plaintext client secret key", async () => {
	const db = openDb();
	const now = "2026-01-01T00:00:00.000Z";
	for (const [id, approval] of [
		["camel", { clientSecret: "example-secret" }],
		["snake", { client_secret: "example-secret" }],
		["sealed", { clientSecretRef: "secrets_enc" }],
		["label", { label: "clientSecret" }],
	] as const) {
		await db.prepare(
			`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, config_version, created_at, updated_at)
			 VALUES (?, ?, ?, 'active', 'default', '{}', '{}', ?, 'hash', 1, ?, ?)`,
		).bind(id, id, `acct-${id}`, JSON.stringify(approval), now, now).run();
	}
	const selected: string[] = [];
	const result = await migratePlaintextApprovalSecrets({
		...db, prepare(sql: string) {
			const query = db.prepare(sql);
			if (!sql.includes("SELECT id, approval_json")) return query;
			return { ...query, async all() {
				const rows = await query.all();
				selected.push(...rows.results.map((row) => row.id as string));
				return rows;
			} };
		},
	} as never, "platform-keyring-secret-maint");
	assert.deepEqual(result, { migrated: 2, failed: 0 });
	assert.deepEqual(selected.sort(), ["camel", "snake"]);
});

test("scheduled maintenance attempts every step after a database failure", async (t) => {
	const steps = [
		["seal_approval_secrets", "SELECT id, approval_json"],
		["flush_outbox", "FROM config_outbox o"],
		["prune_create_rate", "DELETE FROM tenant_create_rate"],
		["expire_cloudflare_grants", "UPDATE cloudflare_grant"],
	] as const;
	for (const [failed] of steps) {
		await t.test(failed, async (t) => {
			const db = openDb();
			const visited: string[] = [];
			const logs = t.mock.method(console, "log", () => {});
			await runControlMaintenance({
				DB: { ...db, prepare(sql: string) {
					const step = steps.find(([, match]) => sql.includes(match))?.[0];
					if (step) visited.push(step);
					if (step === failed) throw new Error("private diagnostic detail");
					return db.prepare(sql);
				} },
				TENANT_DO: {}, TENANT_DIRECTORY: {},
			} as never);
			assert.deepEqual(visited, steps.map(([name]) => name));
			assert.ok(logs.mock.calls.some(({ arguments: [line] }) => {
				const entry = JSON.parse(String(line));
				return entry.event === "control_maintenance_failed" && entry.step === failed;
			}));
			assert.ok(logs.mock.calls.every(({ arguments: [line] }) => !String(line).includes("private diagnostic detail")));
		});
	}
});

test("the scheduled run seals legacy plaintext OIDC client secrets once, without operator action", async () => {
	const db = openDb();
	const now = "2026-01-01T00:00:00.000Z";
	await db.prepare(
		`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, secrets_enc, config_version, created_at, updated_at)
		 VALUES ('tid-legacy', 'legacy1', 'acct-legacy', 'active', 'default', '{}', '{}', ?, 'hash', NULL, 1, ?, ?)`,
	).bind(legacyApproval, now, now).run();
	const logs: string[] = [];
	const orig = console.log;
	console.log = (line: unknown) => { logs.push(String(line)); };
	const secretsKey = "platform-keyring-secret-maint";
	try {
		await worker.scheduled({} as ScheduledController, { DB: db, TENANT_SECRETS_KEY: secretsKey } as never);
		const row = await db.prepare("SELECT approval_json, secrets_enc, config_version FROM tenants WHERE id = 'tid-legacy'")
			.first<{ approval_json: string; secrets_enc: string | null; config_version: number }>();
		assert.equal(row?.approval_json.includes("a2acs_"), false);
		assert.equal(JSON.parse(row!.approval_json).clientSecretRef, "secrets_enc");
		assert.equal(row?.config_version, 2);
		const opened = await openWakeSecrets(secretsKey, "tid-legacy", row?.secrets_enc);
		assert.equal((opened as Record<string, string> | null)?.APPROVAL_OIDC_CLIENT_SECRET, "a2acs_legacyPlaintextClientSecret1234567890");
		const outbox = await db.prepare("SELECT version FROM config_outbox WHERE tenant_id = 'tid-legacy'").all<{ version: number }>();
		assert.deepEqual(outbox.results.map((r) => r.version), [2]);

		// Idempotent: a second run changes nothing.
		await worker.scheduled({} as ScheduledController, { DB: db, TENANT_SECRETS_KEY: secretsKey } as never);
		const again = await db.prepare("SELECT config_version FROM tenants WHERE id = 'tid-legacy'").first<{ config_version: number }>();
		assert.equal(again?.config_version, 2);
		const events = logs.filter((l) => l.includes("approval_secrets_migrated"));
		assert.equal(events.length, 1, logs.join("\n"));
		assert.deepEqual({ ...JSON.parse(events[0]), ts: undefined }, { ts: undefined, event: "approval_secrets_migrated", migrated: 1, failed: 0 });
		assert.equal(logs.some((l) => l.includes("a2acs_")), false, "no secret value is logged");
	} finally {
		console.log = orig;
	}
});

test("without a secrets key the scheduled run leaves legacy rows alone and reports them", async () => {
	const db = openDb();
	const now = "2026-01-01T00:00:00.000Z";
	await db.prepare(
		`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, secrets_enc, config_version, created_at, updated_at)
		 VALUES ('tid-nokey', 'legacy2', 'acct-legacy', 'active', 'default', '{}', '{}', ?, 'hash', NULL, 1, ?, ?)`,
	).bind(legacyApproval, now, now).run();
	const logs: string[] = [];
	const orig = console.log;
	console.log = (line: unknown) => { logs.push(String(line)); };
	try {
		await worker.scheduled({} as ScheduledController, { DB: db } as never);
	} finally {
		console.log = orig;
	}
	const row = await db.prepare("SELECT approval_json, config_version FROM tenants WHERE id = 'tid-nokey'").first<{ approval_json: string; config_version: number }>();
	assert.equal(row?.config_version, 1);
	assert.equal(JSON.parse(row!.approval_json).clientSecretRef, undefined);
	assert.ok(logs.some((l) => l.includes("approval_secrets_migrated") && l.includes("\"failed\":1")), logs.join("\n"));
});
