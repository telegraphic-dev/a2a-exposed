import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const files = fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
const earlier = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";

function apply(db: DatabaseSync, names: string[]) {
	for (const name of names) db.exec(fs.readFileSync(path.join(dir, name), "utf8"));
}

function insertUser(db: DatabaseSync, id: string, email: string) {
	db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, earlier, earlier);
}

function insertAccount(db: DatabaseSync, id: string, accountId: string, providerId: string, userId: string, createdAt: string) {
	db.prepare(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)`).run(id, accountId, providerId, userId, createdAt, createdAt);
}

test("0008 drops a duplicate account before it creates the unique index", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0008_account_provider.sql"));
	insertUser(db, "user-a", "a@example.com");
	insertUser(db, "user-b", "b@example.com");
	insertAccount(db, "later", "cf-user", "cloudflare", "user-b", later);
	insertAccount(db, "earlier", "cf-user", "cloudflare", "user-a", earlier);
	insertAccount(db, "github", "gh-user", "github", "user-a", earlier);
	insertAccount(db, "z-tie", "tie-account", "github", "user-b", earlier);
	insertAccount(db, "a-tie", "tie-account", "github", "user-a", earlier);

	apply(db, ["0008_account_provider.sql"]);

	const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
	assert.deepEqual(rows(`SELECT id, userId FROM "account" WHERE "providerId" = 'cloudflare' AND "accountId" = 'cf-user'`), [{ id: "earlier", userId: "user-a" }]);
	assert.deepEqual(rows(`SELECT id FROM "account" WHERE "accountId" = 'tie-account'`), [{ id: "a-tie" }]);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "account" WHERE id = 'github'`).get()?.n, 1);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "user"`).get()?.n, 2);
	assert.equal(
		db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'account_provider_account_idx'`).get()?.name,
		"account_provider_account_idx",
	);
	assert.throws(
		() => insertAccount(db, "again", "cf-user", "cloudflare", "user-b", later),
		/UNIQUE constraint failed/i,
	);

	apply(db, ["0008_account_provider.sql"]);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "account"`).get()?.n, 3);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "user"`).get()?.n, 2);
});

test("0010 adds the Cloudflare grant table on a database that already has accounts", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0010_cloudflare_grant.sql"));
	insertUser(db, "user-a", "a@example.com");
	apply(db, ["0010_cloudflare_grant.sql"]);
	db.prepare(
		`INSERT INTO cloudflare_grant ("userId", "accountId", choice, host, requested_scope, created_at, updated_at) VALUES ('user-a', 'cf-user', 'inbox', 'workers', 'user-details.read', ?, ?)`,
	).run(earlier, earlier);
	assert.equal(db.prepare(`SELECT choice FROM cloudflare_grant WHERE "userId" = 'user-a'`).get()?.choice, "inbox");
	apply(db, ["0010_cloudflare_grant.sql"]);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cloudflare_grant`).get()?.n, 1);
});

test("0011 adds the Cloudflare inbox table on a database that already has a user", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0011_cloudflare_inbox.sql"));
	insertUser(db, "user-a", "a@example.com");
	apply(db, ["0011_cloudflare_inbox.sql"]);
	db.prepare(
		`INSERT INTO cloudflare_inbox ("userId", cf_account_id, worker_name, d1_name, host, status, created_at, updated_at)
		 VALUES ('user-a', 'account', 'my-agent', 'my-agent', 'workers', 'ready', ?, ?)`,
	).run(earlier, earlier);
	assert.equal(db.prepare(`SELECT public_url FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get()?.public_url, null);
	apply(db, ["0011_cloudflare_inbox.sql"]);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cloudflare_inbox`).get()?.n, 1);
});

test("0012 adds script_tag on an inbox row that already exists", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0012_cloudflare_inbox_tag.sql"));
	insertUser(db, "user-a", "a@example.com");
	db.prepare(
		`INSERT INTO cloudflare_inbox ("userId", cf_account_id, worker_name, d1_name, host, status, created_at, updated_at)
		 VALUES ('user-a', 'account', 'my-agent', 'my-agent', 'workers', 'pending', ?, ?)`,
	).run(earlier, earlier);
	apply(db, ["0012_cloudflare_inbox_tag.sql"]);
	assert.equal(db.prepare(`SELECT script_tag FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get()?.script_tag, null);
	db.prepare(`UPDATE cloudflare_inbox SET script_tag = ? WHERE "userId" = 'user-a'`).run("ab".repeat(32));
	assert.equal(db.prepare(`SELECT script_tag FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get()?.script_tag, "ab".repeat(32));
});

test("0013 adds wizard columns on an inbox row that already exists", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0013_cloudflare_inbox_wizard.sql"));
	insertUser(db, "user-a", "a@example.com");
	db.prepare(
		`INSERT INTO cloudflare_inbox ("userId", cf_account_id, worker_name, d1_name, host, status, created_at, updated_at)
		 VALUES ('user-a', 'account', 'my-agent', 'my-agent', 'workers', 'pending', ?, ?)`,
	).run(earlier, earlier);
	apply(db, ["0013_cloudflare_inbox_wizard.sql"]);
	const row = db.prepare(`SELECT wizard_step, workers_subdomain, step_error FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get() as {
		wizard_step: string | null;
		workers_subdomain: string | null;
		step_error: string | null;
	};
	assert.equal(row.wizard_step, null);
	assert.equal(row.workers_subdomain, null);
	assert.equal(row.step_error, null);
	assert.equal(db.prepare(`SELECT worker_name FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get()?.worker_name, "my-agent");
});

test("0014 keeps an existing inbox and allows a second one", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0014_cloudflare_inbox_agent.sql"));
	insertUser(db, "user-a", "a@example.com");
	db.prepare(
		`INSERT INTO cloudflare_inbox ("userId", cf_account_id, worker_name, d1_name, host, hostname, status, public_url, created_at, updated_at)
		 VALUES ('user-a', 'account', 'my-agent', 'my-agent', 'zone', 'myagent.example.com', 'ready', 'https://myagent.example.com', ?, ?)`,
	).run(earlier, earlier);
	apply(db, ["0014_cloudflare_inbox_agent.sql"]);
	const kept = db.prepare(`SELECT id, zone_id, hostname FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get() as {
		id: string;
		zone_id: string | null;
		hostname: string;
	};
	assert.equal(kept.id, "user-a");
	assert.equal(kept.zone_id, null);
	assert.equal(kept.hostname, "myagent.example.com");
	db.prepare(
		`INSERT INTO cloudflare_inbox (id, "userId", cf_account_id, worker_name, d1_name, host, status, created_at, updated_at)
		 VALUES (?, 'user-a', 'account', 'other', 'other', 'workers', 'pending', ?, ?)`,
	).run("b".repeat(32), later, later);
	assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cloudflare_inbox WHERE "userId" = 'user-a'`).get()?.n, 2);
});

test("0015 adds removal_access on a grant that already exists", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0015_cloudflare_grant_access.sql"));
	insertUser(db, "user-a", "a@example.com");
	db.prepare(
		`INSERT INTO cloudflare_grant ("userId", "accountId", choice, host, requested_scope, created_at, updated_at) VALUES ('user-a', 'cf-user', 'inbox', 'workers', 'user-details.read', ?, ?)`,
	).run(earlier, earlier);
	apply(db, ["0015_cloudflare_grant_access.sql"]);
	assert.equal(db.prepare(`SELECT removal_access FROM cloudflare_grant WHERE "userId" = 'user-a'`).get()?.removal_access, null);
	db.prepare(`UPDATE cloudflare_grant SET removal_access = ? WHERE "userId" = 'user-a'`).run("sealed");
	assert.equal(db.prepare(`SELECT removal_access FROM cloudflare_grant WHERE "userId" = 'user-a'`).get()?.removal_access, "sealed");
});

test("0018 clears stored Cloudflare refresh tokens for already-ready inboxes while keeping unfinished ones", () => {
	const db = new DatabaseSync(":memory:");
	apply(db, files.filter((name) => name < "0018_clear_ready_cf_refresh.sql"));
	insertUser(db, "ready-user", "ready@example.com");
	insertUser(db, "pending-user", "pending@example.com");
	db.prepare(
		`INSERT INTO cloudflare_grant ("userId", "accountId", choice, host, requested_scope, refresh_enc, removal_access, created_at, updated_at)
		 VALUES ('ready-user', 'cf-1', 'inbox', 'workers', 'workers-scripts.admin', 'v1.enc.ready', 'v1.acc.ready', ?, ?)`,
	).run(earlier, earlier);
	db.prepare(
		`INSERT INTO cloudflare_inbox (id, "userId", cf_account_id, worker_name, d1_name, host, status, public_url, created_at, updated_at)
		 VALUES ('inb-ready', 'ready-user', 'acct', 'my-agent', 'my-agent', 'workers', 'ready', 'https://my-agent.workers.dev', ?, ?)`,
	).run(earlier, earlier);
	db.prepare(
		`INSERT INTO cloudflare_grant ("userId", "accountId", choice, host, requested_scope, refresh_enc, created_at, updated_at)
		 VALUES ('pending-user', 'cf-2', 'inbox', 'workers', 'workers-scripts.admin', 'v1.enc.pending', ?, ?)`,
	).run(earlier, earlier);
	db.prepare(
		`INSERT INTO cloudflare_inbox (id, "userId", cf_account_id, worker_name, d1_name, host, status, created_at, updated_at)
		 VALUES ('inb-pending', 'pending-user', 'acct', 'my-pending', 'my-pending', 'workers', 'pending', ?, ?)`,
	).run(earlier, earlier);

	// Accounts with a ready inbox plus another one mid-setup or mid-removal keep both credentials.
	for (const status of ["pending", "working", "removing"]) {
		const user = `mixed-${status}`;
		insertUser(db, user, `${user}@example.com`);
		db.prepare(
			`INSERT INTO cloudflare_grant ("userId", "accountId", choice, host, requested_scope, refresh_enc, removal_access, created_at, updated_at)
			 VALUES (?, 'cf-3', 'inbox', 'workers', 'workers-scripts.admin', ?, ?, ?, ?)`,
		).run(user, `v1.enc.${status}`, `v1.acc.${status}`, earlier, earlier);
		db.prepare(
			`INSERT INTO cloudflare_inbox (id, "userId", cf_account_id, worker_name, d1_name, host, status, public_url, created_at, updated_at)
			 VALUES (?, ?, 'acct', ?, ?, 'workers', 'ready', 'https://done.workers.dev', ?, ?)`,
		).run(`inb-done-${status}`, user, `done-${status}`, `done-${status}`, earlier, earlier);
		db.prepare(
			`INSERT INTO cloudflare_inbox (id, "userId", cf_account_id, worker_name, d1_name, host, status, created_at, updated_at)
			 VALUES (?, ?, 'acct', ?, ?, 'workers', ?, ?, ?)`,
		).run(`inb-open-${status}`, user, `open-${status}`, `open-${status}`, status, earlier, earlier);
	}

	apply(db, ["0018_clear_ready_cf_refresh.sql"]);

	for (const status of ["pending", "working", "removing"]) {
		const mixed = db.prepare(`SELECT refresh_enc, removal_access FROM cloudflare_grant WHERE "userId" = ?`).get(`mixed-${status}`) as { refresh_enc: string | null; removal_access: string | null };
		assert.deepEqual({ ...mixed }, { refresh_enc: `v1.enc.${status}`, removal_access: `v1.acc.${status}` }, `grant kept while another inbox is ${status}`);
	}

	const readyGrant = db.prepare(`SELECT refresh_enc, removal_access FROM cloudflare_grant WHERE "userId" = 'ready-user'`).get() as { refresh_enc: string | null; removal_access: string | null };
	assert.deepEqual({ ...readyGrant }, { refresh_enc: null, removal_access: null });
	const pendingGrant = db.prepare(`SELECT refresh_enc FROM cloudflare_grant WHERE "userId" = 'pending-user'`).get() as { refresh_enc: string | null };
	assert.equal(pendingGrant.refresh_enc, "v1.enc.pending");
});

test("0019 and 0020 preserve existing agents, dependent records and triggers while enabling domain labels", () => {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	apply(db, files.filter((name) => name < "0019_tenant_domain.sql"));
	insertUser(db, "user-a", "a@example.com");
	insertUser(db, "user-b", "b@example.com");
	const insert = (id: string, name: string, owner: string, domain?: string) => db.prepare(
		`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, config_version, created_at, updated_at${domain === undefined ? "" : ", domain"})
		 VALUES (?, ?, ?, 'active', 'default', '{}', '{}', '{}', 'h', 1, ?, ?${domain === undefined ? "" : ", ?"})`,
	).run(...[id, domain ? `${name}@${domain}` : name, owner, later, later, ...(domain === undefined ? [] : [domain])]);
	insert("t1", "alice", "user-a");
	db.prepare("INSERT INTO released_tenant_names (name, owner_account_id, released_at, hold_until) VALUES ('held', 'user-a', ?, '2099-01-01T00:00:00.000Z')").run(earlier);
	db.exec(`
		CREATE TABLE tenant_history (tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE);
		CREATE TABLE tenant_observation (tenant_id TEXT NOT NULL);
		CREATE TRIGGER tenant_observation_cleanup BEFORE DELETE ON tenants BEGIN
		  DELETE FROM tenant_observation WHERE tenant_id = OLD.id;
		END;
		INSERT INTO tenant_history VALUES ('t1');
		INSERT INTO tenant_observation VALUES ('t1');
	`);

	apply(db, ["0019_tenant_domain.sql", "0020_tenant_labels.sql"]);

	assert.equal(db.prepare("SELECT tenant_id FROM tenant_history").get()?.tenant_id, "t1");
	assert.equal(db.prepare("SELECT tenant_id FROM tenant_observation").get()?.tenant_id, "t1");
	assert.deepEqual({ ...db.prepare("SELECT id, name, tenant_name, domain FROM tenants").get() }, { id: "t1", name: "alice", tenant_name: "alice", domain: "" });
	insert("t2", "alice", "user-b", "example.net");
	assert.deepEqual({ ...db.prepare("SELECT name, tenant_name, domain FROM tenants WHERE id = 't2'").get() }, { name: "alice@example.net", tenant_name: "alice", domain: "example.net" });
	assert.throws(() => insert("t3", "alice", "user-b", ""), /UNIQUE constraint failed/i);
	assert.throws(() => insert("t4", "alice", "user-a", "example.net"), /UNIQUE constraint failed/i);
	assert.throws(() => insert("t5", "held", "user-b", ""), /name_held/);
	insert("t6", "held", "user-b", "example.net");
	insert("t7", "third", "user-a", "example.net");
	assert.throws(() => insert("t8", "fourth", "user-a", "example.net"), /agent_limit/, "the free default of two agents still counts every domain");
	assert.equal(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tenants_owner_idx'`).get()?.name, "tenants_owner_idx");
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	db.exec("DELETE FROM tenants WHERE id = 't1'");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenant_history").get()?.n, 0);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenant_observation").get()?.n, 0);
});

test("0020 upgrades databases that already applied the original 0019", () => {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE tenants (
		  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_account_id TEXT NOT NULL,
		  created_at TEXT NOT NULL, domain TEXT NOT NULL DEFAULT '', UNIQUE (name, domain)
		);
		CREATE TABLE released_tenant_names (name TEXT PRIMARY KEY, owner_account_id TEXT, hold_until TEXT);
		CREATE TABLE tenant_history (tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE);
		INSERT INTO tenants VALUES
		  ('primary', 'alice', 'user-a', '2026-01-01', ''),
		  ('secondary', 'alice', 'user-b', '2026-01-01', 'example.net');
		INSERT INTO tenant_history VALUES ('secondary');
		INSERT INTO released_tenant_names VALUES ('held@example.net', 'user-a', '2099-01-01');
		CREATE TRIGGER tenants_released_name_hold BEFORE INSERT ON tenants
		WHEN EXISTS (
		  SELECT 1 FROM released_tenant_names
		  WHERE name = CASE WHEN NEW.domain = '' THEN NEW.name ELSE NEW.name || '@' || NEW.domain END
		    AND owner_account_id != NEW.owner_account_id AND hold_until > NEW.created_at
		)
		BEGIN
		  SELECT RAISE(ABORT, 'name_held');
		END;
	`);

	apply(db, ["0020_tenant_labels.sql"]);

	assert.deepEqual(db.prepare("SELECT id, name, tenant_name, domain FROM tenants ORDER BY id").all().map(row => ({ ...row })), [
		{ id: "primary", name: "alice", tenant_name: "alice", domain: "" },
		{ id: "secondary", name: "alice@example.net", tenant_name: "alice", domain: "example.net" },
	]);
	assert.equal(db.prepare("SELECT tenant_id FROM tenant_history").get()?.tenant_id, "secondary");
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	assert.throws(
		() => db.exec("INSERT INTO tenants VALUES ('held', 'held@example.net', 'user-b', '2026-01-02', 'example.net')"),
		/name_held/,
	);
	assert.throws(
		() => db.exec("INSERT INTO tenants VALUES ('invalid', 'bad@other.net', 'user-b', '2026-01-02', 'example.net')"),
		/CHECK constraint failed/i,
	);
});

test("0021 names agents on another domain by their host", () => {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	apply(db, files.filter((name) => name < "0021_tenant_host_labels.sql"));
	insertUser(db, "user-a", "a@example.com");
	insertUser(db, "user-b", "b@example.com");
	const insert = (id: string, name: string, owner: string, domain: string) => db.prepare(
		`INSERT INTO tenants (id, name, owner_account_id, status, region, config_json, limits_json, approval_json, owner_token_hash, config_version, created_at, updated_at, domain)
		 VALUES (?, ?, ?, 'active', 'default', '{}', '{}', '{}', 'h', 1, ?, ?, ?)`,
	).run(id, name, owner, later, later, domain);
	insert("t1", "alice", "user-a", "");
	insert("t2", "alice@example.net", "user-b", "example.net");
	db.prepare("INSERT INTO released_tenant_names (name, owner_account_id, released_at, hold_until) VALUES ('held@example.net', 'user-a', ?, '2099-01-01T00:00:00.000Z')").run(earlier);
	db.exec("CREATE TABLE tenant_history (tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE); INSERT INTO tenant_history VALUES ('t2');");

	apply(db, ["0021_tenant_host_labels.sql"]);

	assert.deepEqual(db.prepare("SELECT id, name, tenant_name, domain FROM tenants ORDER BY id").all().map(row => ({ ...row })), [
		{ id: "t1", name: "alice", tenant_name: "alice", domain: "" },
		{ id: "t2", name: "alice.example.net", tenant_name: "alice", domain: "example.net" },
	]);
	assert.equal(db.prepare("SELECT name FROM released_tenant_names").get()?.name, "held.example.net");
	assert.equal(db.prepare("SELECT tenant_id FROM tenant_history").get()?.tenant_id, "t2");
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	assert.throws(() => insert("t3", "held.example.net", "user-b", "example.net"), /name_held/);
	assert.throws(() => insert("t4", "bob@example.net", "user-a", "example.net"), /CHECK constraint failed/i);
	assert.throws(() => insert("t5", "bob.other.net", "user-a", "example.net"), /CHECK constraint failed/i);
	assert.throws(() => insert("t6", "alice.example.net", "user-a", "example.net"), /UNIQUE constraint failed/i);
	insert("t7", "bob.example.net", "user-a", "example.net");
	assert.equal(db.prepare("SELECT tenant_name FROM tenants WHERE id = 't7'").get()?.tenant_name, "bob");
});
