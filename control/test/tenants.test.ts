import { test } from "node:test";
import assert from "node:assert/strict";
import { createTenant, listTenants } from "../src/tenants/create.ts";
import { deleteTenant } from "../src/tenants/delete.ts";
import { dataPlaneFromEnv, flushOutbox, type DataPlane, type TenantPush } from "../src/tenants/push.ts";
import { openWakeSecrets } from "../src/tenants/wake-secrets.ts";
import { openDb } from "./sql.ts";

function plane() {
	const directory = new Map<string, { id: string; status: string; region: string; version: number }>();
	const pushes: { body: TenantPush; region: string }[] = [];
	let fail = false;
	const data: DataPlane = {
		async putDirectory(name, entry) {
			const current = directory.get(name);
			if (current && current.version > entry.version) return;
			directory.set(name, entry);
		},
		async pushConfig(body, region) {
			if (fail) throw new Error("plane down");
			pushes.push({ body, region });
			return { version: body.version, applied: true };
		},
	};
	return { directory, pushes, data, setFail(next: boolean) { fail = next; } };
}

test("create writes the directory and the object, and the token is shown once", async () => {
	const db = openDb();
	const target = plane();
	const reserved = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name: "admin", domain: "example.com", dataRegion: "eu" });
	assert.equal(reserved.ok, false);
	if (!reserved.ok) assert.equal(reserved.error, "reserved_name");
	const invalid = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name: "   ", domain: "example.com" });
	assert.equal(invalid.ok, false);
	if (!invalid.ok) assert.equal(invalid.error, "invalid_name");
	assert.equal(target.directory.size, 0);
	assert.equal(target.pushes.length, 0);

	const created = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name: "Northwind", domain: "example.com", dataRegion: "eu" });
	assert.equal(created.ok, true);
	if (!created.ok) return;
	assert.equal(created.tenant.name, "northwind");
	assert.equal(created.tenant.publicUrl, "https://northwind.example.com");
	assert.equal(created.tenant.region, "eu");
	assert.equal(created.tenant.pushed, true);
	assert.match(created.tenant.ownerToken, /^a2aot_/);
	assert.equal(target.directory.get("northwind")?.region, "eu");
	assert.equal(target.pushes.length, 1);
	assert.equal(target.pushes[0].region, "eu");
	assert.equal(target.pushes[0].body.name, "northwind");
	assert.equal(target.pushes[0].body.version, 1);
	assert.equal(target.pushes[0].body.ownerTokenHash.length, 64);
	assert.equal(JSON.stringify(target.pushes[0]).includes(created.tenant.ownerToken), false);
	assert.equal(target.pushes[0].body.config.EVENT_URL, undefined);
	assert.equal(target.pushes[0].body.config.EVENT_SECRET, undefined);

	const again = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name: "northwind", domain: "example.com" });
	assert.equal(again.ok, false);
	if (!again.ok) assert.equal(again.error, "taken");

	const listed = await listTenants(db, "acct", "example.com");
	assert.equal(listed.length, 1);
	assert.equal(listed[0].name, "northwind");
	assert.equal(listed[0].publicUrl, "https://northwind.example.com");
	assert.equal(JSON.stringify(listed).includes(created.tenant.ownerToken), false);
	assert.equal(JSON.stringify(listed).includes("ownerToken"), false);
});

test("create seals the pairing event secret and stores the URL in config", async () => {
	const db = openDb();
	const target = plane();
	const url = "https://example.com/api/agent-events";
	const secret = "event-secret";
	const secretsKey = "platform-secret";
	const created = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name: "northwind", eventUrl: url, eventSecret: secret, secretsKey });
	assert.equal(created.ok, true);
	if (!created.ok) return;
	assert.equal(target.pushes[0].body.config.EVENT_URL, url);
	assert.equal(target.pushes[0].body.config.EVENT_SECRET, undefined);
	assert.equal(target.pushes[0].body.config.AGENT_NAME, "northwind");
	assert.equal(JSON.stringify(target.pushes[0].body.config).includes(secret), false);
	const sealed = target.pushes[0].body.secretsEnc;
	assert.equal(typeof sealed, "string");
	assert.equal(sealed?.includes(secret), false);
	assert.deepEqual(await openWakeSecrets(secretsKey, created.tenant.id, sealed), { EVENT_SECRET: secret });
	const row = await db.prepare("SELECT config_json, secrets_enc FROM tenants WHERE id = ?").bind(created.tenant.id).first<{ config_json: string; secrets_enc: string | null }>();
	assert.equal(row?.config_json.includes(secret), false);
	assert.equal(row?.config_json.includes(url), true);
	assert.equal(row?.secrets_enc, sealed);

	const partial = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct-partial", name: "partial1", eventUrl: "http://example.com/api", eventSecret: secret, secretsKey });
	assert.equal(partial.ok, true);
	assert.equal(target.pushes[1].body.config.EVENT_URL, undefined);
	assert.equal(target.pushes[1].body.config.EVENT_SECRET, undefined);
	assert.equal(target.pushes[1].body.secretsEnc, null);

	const open = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct-open", name: "opensecret", eventUrl: url, eventSecret: secret });
	assert.equal(open.ok, true);
	assert.equal(target.pushes[2].body.config.EVENT_URL, undefined);
	assert.equal(target.pushes[2].body.secretsEnc, null);
	const left = await db.prepare("SELECT config_json, secrets_enc FROM tenants WHERE name = ?").bind("opensecret").first<{ config_json: string; secrets_enc: string | null }>();
	assert.equal(left?.config_json.includes(secret), false);
	assert.equal(left?.secrets_enc, null);
});

test("a failed push stays in the outbox and a later flush delivers it", async () => {
	const db = openDb();
	const target = plane();
	target.setFail(true);
	const created = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name: "northwind" });
	assert.equal(created.ok, true);
	if (!created.ok) return;
	assert.equal(created.tenant.pushed, false);
	assert.match(created.tenant.ownerToken, /^a2aot_/);
	assert.equal(target.pushes.length, 0);
	target.setFail(false);
	const flushed = await flushOutbox(db, target.data, Date.parse("2099-01-01T00:00:00.000Z"));
	assert.equal(flushed.delivered, 1);
	assert.equal(flushed.pending, 0);
	assert.equal(target.pushes.length, 1);
	assert.equal(target.directory.get("northwind")?.region, "default");
});

test("eu and fedramp select a jurisdiction and default stays on the namespace", async () => {
	const seen: string[] = [];
	const stub = {
		idFromName(name: string) { return name; },
		get(id: unknown) {
			seen.push(`get:${String(id)}`);
			return { async pushConfig(body: TenantPush) { return { version: body.version, applied: true }; } };
		},
		jurisdiction(location: string) {
			seen.push(`jurisdiction:${location}`);
			return this;
		},
	};
	const kv = { async get() { return null; }, async put() {} };
	const bound = dataPlaneFromEnv({ TENANT_DIRECTORY: kv, TENANT_DO: stub });
	assert.ok(bound);
	const body: TenantPush = {
		version: 1, tenantId: "t1", name: "northwind", status: "active",
		config: {}, limits: {}, approval: {}, ownerTokenHash: "ab", secretsEnc: null,
	};
	await bound.pushConfig(body, "eu");
	await bound.pushConfig({ ...body, version: 2 }, "fedramp");
	await bound.pushConfig({ ...body, version: 3 }, "default");
	assert.deepEqual(seen, ["jurisdiction:eu", "get:t1", "jurisdiction:fedramp", "get:t1", "get:t1"]);
});

function tenantInsert(db: ReturnType<typeof openDb>, accountId: string) {
	return (name: string) => db.prepare(
		`INSERT INTO tenants (
		   id, name, owner_account_id, status, region, config_json, limits_json, approval_json,
		   owner_token_hash, secrets_enc, config_version, created_at, updated_at
		 ) VALUES (?, ?, ?, 'active', 'default', '{}', '{}', '{}', 'hash', NULL, 1, ?, ?)`,
	).bind(crypto.randomUUID(), name, accountId, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z").run();
}

test("creates enforce the finite default cap when no limit is configured", async () => {
	const db = openDb();
	const plane = { async putDirectory() {}, async pushConfig() { return { version: 1, applied: true }; } };
	for (const name of ["alpha1", "bravo1"]) {
		const created = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name });
		assert.equal(created.ok, true, name);
	}
	const third = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "charlie" });
	assert.deepEqual(third, { ok: false, error: "limit" });
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenants").first<{ n: number }>())?.n, 2);
});

test("the free default is enforced inside the insert", async () => {
	const db = openDb();
	await db.prepare("INSERT INTO control_settings (id, free_agent_limit) VALUES (1, 2)").run();
	const insert = tenantInsert(db, "acct");
	await insert("alpha1");
	await insert("bravo1");
	await assert.rejects(insert("charlie"), /agent_limit/);
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenants WHERE owner_account_id = 'acct'").first<{ n: number }>())?.n, 2);
	const plane = { async putDirectory() {}, async pushConfig() { return { version: 1, applied: true }; } };
	const created = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "delta1" });
	assert.deepEqual(created, { ok: false, error: "limit" });
});

test("a raised per-account limit overrides the free default", async () => {
	const db = openDb();
	const now = "2026-01-01T00:00:00.000Z";
	await db.prepare(
		`INSERT INTO "user" (id, name, email, emailVerified, image, createdAt, updatedAt, agent_limit)
		 VALUES ('acct', 'A', 'a@example.com', 1, NULL, ?, ?, 10)`,
	).bind(now, now).run();
	await db.prepare("INSERT INTO control_settings (id, free_agent_limit) VALUES (1, 2)").run();
	const insert = tenantInsert(db, "acct");
	await insert("alpha1");
	await insert("bravo1");
	await insert("charlie");
	const plane = { async putDirectory() {}, async pushConfig() { return { version: 1, applied: true }; } };
	for (let i = 3; i < 10; i++) {
		const created = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: `agent${i}x` });
		assert.equal(created.ok, true, `agent${i}x`);
	}
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenants").first<{ n: number }>())?.n, 10);
	await assert.rejects(insert("extra1"), /agent_limit/);
	const created = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "extra2" });
	assert.deepEqual(created, { ok: false, error: "limit" });
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenants").first<{ n: number }>())?.n, 10);
});

test("two overlapping creates cannot both pass the free-plan limit", async () => {
	const db = openDb();
	const plane = { async putDirectory() {}, async pushConfig() { return { version: 1, applied: true }; } };
	const first = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "alpha1" });
	assert.equal(first.ok, true);
	const raced = await Promise.all([
		createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "bravo1" }),
		createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "charlie" }),
	]);
	const results = raced.map((result) => result.ok ? "ok" : result.error).sort();
	assert.deepEqual(results, ["limit", "ok"]);
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM tenants").first<{ n: number }>())?.n, 2);
});

test("a directory write does not roll a newer version backwards", async () => {
	const versions: number[] = [];
	const kv = {
		async get() { return { version: 4 }; },
		async put(_key: string, value: string) { versions.push(JSON.parse(value).version); },
	};
	const objects = {
		idFromName(name: string) { return name; },
		get() { return { async pushConfig(body: TenantPush) { return { version: body.version, applied: true }; } }; },
	};
	const bound = dataPlaneFromEnv({ TENANT_DIRECTORY: kv, TENANT_DO: objects });
	assert.ok(bound);
	await bound.putDirectory("northwind", { id: "t1", status: "active", region: "default", version: 2 });
	assert.deepEqual(versions, []);
	await bound.putDirectory("northwind", { id: "t1", status: "active", region: "default", version: 5 });
	assert.deepEqual(versions, [5]);
});

test("a deleted directory id is not overwritten and a new id can replace the tombstone", async () => {
	const store = new Map<string, string>();
	const kv = {
		async get(key: string) {
			const raw = store.get(key);
			return raw ? JSON.parse(raw) as unknown : null;
		},
		async put(key: string, value: string) { store.set(key, value); },
	};
	const objects = {
		idFromName(name: string) { return name; },
		get() { return { async pushConfig(body: TenantPush) { return { version: body.version, applied: true }; } }; },
	};
	const bound = dataPlaneFromEnv({ TENANT_DIRECTORY: kv, TENANT_DO: objects });
	assert.ok(bound);
	await bound.putDirectory("northwind", { id: "old", status: "deleted", region: "default", version: 4 });
	await bound.putDirectory("northwind", { id: "old", status: "active", region: "default", version: 9 });
	assert.equal(JSON.parse(store.get("tenant:northwind")!).status, "deleted");
	assert.equal(JSON.parse(store.get("tenant:northwind")!).id, "old");
	await bound.putDirectory("northwind", { id: "new", status: "active", region: "default", version: 1 });
	assert.equal(JSON.parse(store.get("tenant:northwind")!).id, "new");
	assert.equal(JSON.parse(store.get("tenant:northwind")!).status, "active");
	await bound.putDirectory("northwind", { id: "old", status: "active", region: "default", version: 20 });
	assert.equal(JSON.parse(store.get("tenant:northwind")!).id, "new");
});

test("F8 regression: create preserves the existing cap, fresh DB enforces finite default, and rate limits apply", async () => {
	const db = openDb();
	const target = plane();
	// 1. Existing cap in control_settings must not be overwritten by a create.
	await db.prepare("INSERT INTO control_settings (id, free_agent_limit) VALUES (1, 1)").run();
	const first = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct-cap", name: "capone" });
	assert.equal(first.ok, true);
	const setting = await db.prepare("SELECT free_agent_limit FROM control_settings WHERE id = 1").first<{ free_agent_limit: number | null }>();
	assert.equal(setting?.free_agent_limit, 1, "create must keep the existing control_settings cap");
	const second = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct-cap", name: "captwo" });
	assert.deepEqual(second, { ok: false, error: "limit" });

	// 2. Fresh DB with no control_settings enforces the safe finite default cap (2).
	const fresh = openDb();
	assert.equal((await createTenant(fresh, target.data, { clientIp: "198.51.100.7", accountId: "acct-fresh", name: "fresh1" })).ok, true);
	assert.equal((await createTenant(fresh, target.data, { clientIp: "198.51.100.7", accountId: "acct-fresh", name: "fresh2" })).ok, true);
	const third = await createTenant(fresh, target.data, { clientIp: "198.51.100.7", accountId: "acct-fresh", name: "fresh3" });
	assert.deepEqual(third, { ok: false, error: "limit" });

	// 3. Per-account-per-day and per-IP creation rate limits reject bursts.
	const rateDb = openDb();
	const now = "2026-01-01T00:00:00.000Z";
	await rateDb.prepare(
		`INSERT INTO "user" (id, name, email, emailVerified, image, createdAt, updatedAt, agent_limit)
		 VALUES ('acct-rate', 'R', 'r@example.com', 1, NULL, ?, ?, 50)`,
	).bind(now, now).run();
	for (let i = 0; i < 2; i++) {
		const res = await createTenant(rateDb, target.data, {
			accountId: "acct-rate", name: `ratea${i}`, clientIp: "2001:db8:abcd:1::10", maxCreatesPerAccountPerDay: 2,
		} as never);
		assert.equal(res.ok, true);
	}
	const acctBlocked = await createTenant(rateDb, target.data, {
		accountId: "acct-rate", name: "ratea2", clientIp: "2001:db8:abcd:1::10", maxCreatesPerAccountPerDay: 2,
	} as never);
	assert.deepEqual(acctBlocked, { ok: false, error: "rate_limited" });

	// Per-IP cap across different accounts sharing an IPv6 /64
	for (let i = 0; i < 2; i++) {
		const res = await createTenant(rateDb, target.data, {
			accountId: `acct-ip-${i}`, name: `rateip${i}`, clientIp: `2001:db8:ffff:2::${i + 1}`, maxCreatesPerIpPerHour: 2,
		} as never);
		assert.equal(res.ok, true);
	}
	const ipBlocked = await createTenant(rateDb, target.data, {
		accountId: "acct-ip-2", name: "rateip2", clientIp: "2001:db8:ffff:2::99", maxCreatesPerIpPerHour: 2,
	} as never);
	assert.deepEqual(ipBlocked, { ok: false, error: "rate_limited" });
});

test("F9 regression: deleted names are held for the original owner and oauth_client rows are removed", async () => {
	const db = openDb();
	const target = plane();
	const deletePlane: DataPlane = {
		...target.data,
		async deleteStorage() {},
	};
	const t0 = Date.parse("2026-06-01T00:00:00.000Z");
	const created = await createTenant(db, deletePlane, {
		clientIp: "198.51.100.7", accountId: "acct-a", name: "phoenix1", domain: "example.com", issuer: "https://id.example.com", secretsKey: "test-platform-key", nowMs: t0,
	});
	assert.equal(created.ok, true);
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM oauth_client WHERE owner_account_id = 'acct-a'").first<{ n: number }>())?.n, 1);

	const deleted = await deleteTenant(db, deletePlane, { accountId: "acct-a", name: "phoenix1", nowMs: t0 + 1000 } as never);
	assert.deepEqual(deleted, { ok: true });
	assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM oauth_client WHERE owner_account_id = 'acct-a'").first<{ n: number }>())?.n, 0, "oauth_client must be deleted in the same transaction");

	// Account B cannot claim A's deleted name during the 30-day hold window.
	const stolen = await createTenant(db, deletePlane, {
		clientIp: "198.51.100.7", accountId: "acct-b", name: "phoenix1", domain: "example.com", nowMs: t0 + 10 * 86_400_000,
	});
	assert.deepEqual(stolen, { ok: false, error: "taken" });

	// Original owner A can reclaim the name during the hold window.
	const reclaimed = await createTenant(db, deletePlane, {
		clientIp: "198.51.100.7", accountId: "acct-a", name: "phoenix1", domain: "example.com", nowMs: t0 + 10 * 86_400_000,
	});
	assert.equal(reclaimed.ok, true);

	// After deleting again with a 1-day hold, Account B can claim once the hold expires.
	assert.deepEqual(await deleteTenant(db, deletePlane, { accountId: "acct-a", name: "phoenix1", holdDays: 1, nowMs: t0 + 11 * 86_400_000 } as never), { ok: true });
	const stillHeld = await createTenant(db, deletePlane, {
		clientIp: "198.51.100.7", accountId: "acct-b", name: "phoenix1", domain: "example.com", nowMs: t0 + 11 * 86_400_000 + 3600_000,
	});
	assert.deepEqual(stillHeld, { ok: false, error: "taken" });
	const afterHold = await createTenant(db, deletePlane, {
		clientIp: "198.51.100.7", accountId: "acct-b", name: "phoenix1", domain: "example.com", nowMs: t0 + 12 * 86_400_000 + 1000,
	});
	assert.equal(afterHold.ok, true);
});

test("F11 regression: approval OIDC client secret is sealed in secrets_enc, omitted from approval_json, and migrated safely", async () => {
	const db = openDb();
	const target = plane();
	const secretsKey = "platform-keyring-secret-f11";
	const created = await createTenant(db, target.data, {
		clientIp: "198.51.100.7", accountId: "acct-oidc", name: "oidcbox1", domain: "example.com", issuer: "https://id.example.com", secretsKey,
	});
	assert.equal(created.ok, true);
	if (!created.ok) return;

	const row = await db.prepare("SELECT approval_json, secrets_enc FROM tenants WHERE id = ?")
		.bind(created.tenant.id).first<{ approval_json: string; secrets_enc: string | null }>();
	assert.ok(row);
	assert.equal(row.approval_json.includes("a2acs_"), false, "approval_json must not contain plaintext clientSecret");
	assert.equal(JSON.stringify(target.pushes[0].body.approval).includes("a2acs_"), false, "TenantPush.approval must not contain plaintext clientSecret");
	const approval = JSON.parse(row.approval_json) as Record<string, unknown>;
	assert.equal(approval.clientSecret, undefined);
	assert.equal(approval.clientSecretRef, "secrets_enc");
	assert.match(String(approval.clientId || ""), /^a2ac_/);
	assert.equal(typeof row.secrets_enc, "string");
	const opened = await openWakeSecrets(secretsKey, created.tenant.id, row.secrets_enc);
	assert.match(String((opened as Record<string, string> | null)?.APPROVAL_OIDC_CLIENT_SECRET || ""), /^a2acs_/);

	// Without secretsKey, creating with issuer fails closed (no plaintext clientSecret stored).
	const unsealed = await createTenant(db, target.data, {
		clientIp: "198.51.100.7", accountId: "acct-unsealed", name: "oidcbox2", domain: "example.com", issuer: "https://id.example.com",
	});
	assert.equal(unsealed.ok, true);
	if (!unsealed.ok) return;
	const row2 = await db.prepare("SELECT approval_json, secrets_enc FROM tenants WHERE id = ?")
		.bind(unsealed.tenant.id).first<{ approval_json: string; secrets_enc: string | null }>();
	assert.equal(row2?.approval_json.includes("a2acs_"), false);
	assert.equal(row2?.secrets_enc, null);

	// Migration moves an existing plaintext approval_json secret into secrets_enc and blanks approval_json.
	const legacySecret = "a2acs_legacyPlaintextClientSecret1234567890";
	const legacyApproval = JSON.stringify({
		issuer: "https://id.example.com",
		clientId: "a2ac_legacyClient",
		clientSecret: legacySecret,
		allowedSubjects: ["acct-legacy"],
		methods: ["oidc"],
	});
	const now = "2026-01-01T00:00:00.000Z";
	await db.prepare(
		`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, secrets_enc, config_version, created_at, updated_at)
		 VALUES ('tid-legacy', 'legacy1', 'acct-legacy', 'active', 'default', '{}', '{}', ?, 'hash', NULL, 1, ?, ?)`,
	).bind(legacyApproval, now, now).run();
	// Also insert a corrupted-ciphertext row that must fail closed on migration.
	await db.prepare(
		`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, secrets_enc, config_version, created_at, updated_at)
		 VALUES ('tid-bad', 'legacybad', 'acct-legacy2', 'active', 'default', '{}', '{}', ?, 'hash', 'v1.corrupt.blob', 1, ?, ?)`,
	).bind(legacyApproval, now, now).run();

	const mod = await import("../src/tenants/approval.ts");
	assert.equal(typeof (mod as Record<string, unknown>).migratePlaintextApprovalSecrets, "function");
	const summary = await (mod as { migratePlaintextApprovalSecrets: (d: typeof db, k: string) => Promise<{ migrated: number; failed: number }> })
		.migratePlaintextApprovalSecrets(db, secretsKey);
	assert.deepEqual(summary, { migrated: 1, failed: 1 });

	const migratedRow = await db.prepare("SELECT approval_json, secrets_enc, config_version FROM tenants WHERE id = 'tid-legacy'")
		.first<{ approval_json: string; secrets_enc: string | null; config_version: number }>();
	assert.equal(migratedRow?.approval_json.includes("a2acs_"), false);
	assert.equal(JSON.parse(migratedRow!.approval_json).clientSecretRef, "secrets_enc");
	assert.equal(migratedRow?.config_version, 2);
	const openedLegacy = await openWakeSecrets(secretsKey, "tid-legacy", migratedRow?.secrets_enc);
	assert.equal((openedLegacy as Record<string, string> | null)?.APPROVAL_OIDC_CLIENT_SECRET, legacySecret);

	// Decryption failure on wrong key fails closed (returns null, never recovers secret).
	assert.equal(await openWakeSecrets("wrong-key", "tid-legacy", migratedRow?.secrets_enc), null);
});

test("reserved tenant names, punycode labels, and served overlay subdomains are rejected", async () => {
	const reserved = await import("../src/tenants/reserved.ts");
	const required = [
		"mcp", "oauth", "id", "auth", "login", "account", "accounts", "dashboard",
		"app", "api", "a2a", "security", "status", "docs", "www", "mail", "mta-sts",
		"autodiscover", "admin", "support", "billing", "hosted", "pricing",
	];
	for (const label of required) {
		assert.equal(reserved.RESERVED_NAMES.has(label), true, `RESERVED_NAMES must include ${label}`);
		assert.equal(reserved.tenantNameProblem(label), "reserved_name", `${label} must return reserved_name`);
	}
	assert.equal(reserved.tenantNameProblem("xn--bcher-kva"), "reserved_name");
	assert.equal(reserved.tenantNameProblem("XN--test"), "reserved_name");

	const db = openDb();
	const target = plane();
	for (const name of ["oauth", "dashboard", "billing", "mta-sts", "autodiscover", "xn--homograph"]) {
		const res = await createTenant(db, target.data, { clientIp: "198.51.100.7", accountId: "acct", name, domain: "example.com" });
		assert.equal(res.ok, false, `createTenant must reject ${name}`);
		if (!res.ok) assert.equal(res.error, "reserved_name", `createTenant must return reserved_name for ${name}`);
	}

	// Served overlay subdomains (including issuer/eventUrl subdomains on the tenant domain) are reserved too.
	const served = await createTenant(db, target.data, {
		clientIp: "198.51.100.7", accountId: "acct",
		name: "custom-overlay",
		domain: "example.com",
		issuer: "https://custom-overlay.example.com",
	});
	assert.equal(served.ok, false);
	if (!served.ok) assert.equal(served.error, "reserved_name");

	const extra = (reserved as Record<string, unknown>).reservedLabelsFromHostnames as
		((hosts: Iterable<string>, tenantDomain?: string) => Set<string>) | undefined;
	assert.equal(typeof extra, "function");
	const derived = extra!(["https://edge-eu.example.com/hook", "ops.example.com", "other.notexample.com"], "example.com");
	assert.equal(derived.has("edge-eu"), true);
	assert.equal(derived.has("ops"), true);
	assert.equal(derived.has("other"), false);
	assert.equal(reserved.tenantNameProblem("edge-eu", derived), "reserved_name");
});

test("the same name on another tenant domain is a different agent", async () => {
	const db = openDb();
	const target = plane();
	const base = { clientIp: "198.51.100.7", primaryDomain: "example.com" };
	const legacy = await createTenant(db, target.data, { ...base, accountId: "acct-a", name: "northwind", domain: "example.com" });
	assert.equal(legacy.ok, true);
	const fresh = await createTenant(db, target.data, { ...base, accountId: "acct-b", name: "northwind", domain: "Example.NET" });
	assert.equal(fresh.ok, true);
	if (!legacy.ok || !fresh.ok) return;
	assert.equal(legacy.tenant.label, "northwind");
	assert.equal(fresh.tenant.label, "northwind.example.net");
	assert.equal(fresh.tenant.publicUrl, "https://northwind.example.net");
	assert.equal(target.directory.get("northwind")?.id, legacy.tenant.id);
	assert.equal(target.directory.get("northwind.example.net")?.id, fresh.tenant.id);
	assert.equal(target.pushes.find((p) => p.body.tenantId === legacy.tenant.id)?.body.domain, undefined);
	assert.equal(target.pushes.find((p) => p.body.tenantId === fresh.tenant.id)?.body.domain, "example.net");
	const again = await createTenant(db, target.data, { ...base, accountId: "acct-a", name: "northwind", domain: "example.net" });
	assert.equal(again.ok, false);
	if (!again.ok) assert.equal(again.error, "taken");
	assert.deepEqual((await listTenants(db, "acct-b", "example.com")).map((row) => [row.label, row.publicUrl]), [["northwind.example.net", "https://northwind.example.net"]]);
	assert.deepEqual((await listTenants(db, "acct-a", "example.com")).map((row) => [row.label, row.publicUrl]), [["northwind", "https://northwind.example.com"]]);
	// Owner routes take the label, so one owner can tell two agents of the same name apart.
	const deleted = await deleteTenant(db, { ...target.data, async deleteStorage() {} }, { accountId: "acct-b", name: "northwind" });
	assert.equal(deleted.ok, true);
	assert.equal((await listTenants(db, "acct-b", "example.com")).length, 1, "the bare name is not acct-b's agent");
	assert.equal((await deleteTenant(db, { ...target.data, async deleteStorage() {} }, { accountId: "acct-b", name: "northwind.example.net" })).ok, true);
	assert.equal((await listTenants(db, "acct-b", "example.com")).length, 0);
	assert.equal(target.directory.get("northwind.example.net")?.status, "deleted");
	assert.equal(target.directory.get("northwind")?.status, "active");
});

test("deleting an agent keeps the OAuth client of the same name on another domain", async () => {
	const db = openDb();
	const target = plane();
	const data = { ...target.data, async deleteStorage() {} };
	const base = { clientIp: "198.51.100.7", accountId: "acct-both", primaryDomain: "example.com", issuer: "https://id.example.com", secretsKey: "test-platform-key" };
	assert.equal((await createTenant(db, data, { ...base, name: "alice", domain: "example.com" })).ok, true);
	assert.equal((await createTenant(db, data, { ...base, name: "alice", domain: "example.net" })).ok, true);
	const clients = async () => (await db.prepare("SELECT redirect_uris FROM oauth_client WHERE owner_account_id = 'acct-both'").all<{ redirect_uris: string }>()).results.map((row) => new URL(JSON.parse(row.redirect_uris)[0]).hostname).sort();
	assert.deepEqual(await clients(), ["alice.example.com", "alice.example.net"]);
	assert.equal((await deleteTenant(db, data, { accountId: "acct-both", name: "alice" })).ok, true);
	assert.deepEqual(await clients(), ["alice.example.net"], "the agent on the other domain keeps its client");
	assert.equal((await deleteTenant(db, data, { accountId: "acct-both", name: "alice.example.net" })).ok, true);
	assert.deepEqual(await clients(), []);
});

test("a label is the bare name on the first domain and the host on another", async () => {
	const { parseTenantLabel, tenantLabel } = await import("../src/tenants/reserved.ts");
	assert.equal(tenantLabel("alice", ""), "alice");
	assert.equal(tenantLabel("alice", "example.net"), "alice.example.net");
	assert.deepEqual(parseTenantLabel("alice.example.net"), { name: "alice", domain: "example.net" });
	assert.deepEqual(parseTenantLabel("Alice.Agents.Example.net"), { name: "alice", domain: "agents.example.net" });
	assert.deepEqual(parseTenantLabel("alice@example.net"), { name: "alice", domain: "example.net" });
	assert.deepEqual(parseTenantLabel("alice"), { name: "alice", domain: "" });
	assert.equal(parseTenantLabel("al.example.net"), null);
	assert.equal(parseTenantLabel("alice.localhost"), null);
});

test("the person card sits outside the agent limit and an account has at most one", async () => {
	const db = openDb();
	const plane = { async putDirectory() {}, async pushConfig() { return { version: 1, applied: true }; } };
	for (const name of ["alpha1", "bravo1"]) assert.equal((await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name })).ok, true, name);
	const person = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "vlad-person", kind: "person" });
	assert.equal(person.ok, true, JSON.stringify(person));
	assert.deepEqual(await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "vlad-again", kind: "person" }), { ok: false, error: "person_exists" });
	assert.deepEqual(await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "acct", name: "charlie" }), { ok: false, error: "limit" });
	const listed = await listTenants(db, "acct");
	assert.deepEqual(listed.map((row) => [row.name, row.kind]), [["alpha1", "agent"], ["bravo1", "agent"], ["vlad-person", "person"]]);
	const config = await db.prepare("SELECT config_json FROM tenants WHERE tenant_name = 'vlad-person'").first<{ config_json: string }>();
	assert.equal(JSON.parse(config!.config_json).AGENT_KIND, "person");
	// another account can have its own
	assert.equal((await createTenant(db, plane, { clientIp: "198.51.100.8", accountId: "acct-2", name: "ada-person", kind: "person" })).ok, true);
});
