// D1 migrations: file naming and order, and what `cf d1 migrations apply` (run by init/deploy) does to databases
// created by earlier builds. cf records applied migrations by file name in `d1_migrations` and applies every file whose
// name isn't recorded, in numeric order. So 0002_wake_budget.sql, added after 0003 shipped, still runs on a database
// that already recorded 0001 and 0003. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { sha256 } from "../src/a2a.ts";
import { d1On } from "./d1.ts";

const DIR = new URL("../migrations/", import.meta.url);
const FILES = fs.readdirSync(DIR).filter((n) => n.endsWith(".sql"));
const sql = (f: string) => fs.readFileSync(new URL(f, DIR), "utf8");
const num = (f: string) => parseInt(f.split("_")[0], 10);
const byNumber = (a: string, b: string) => num(a) - num(b) || (a < b ? -1 : a > b ? 1 : 0);

/** What `cf d1 migrations apply` does: create the tracking table, then apply and record each file whose name isn't
 *  recorded yet, in numeric order. Returns the names it applied. */
function applyMigrations(db: DatabaseSync, files = FILES): string[] {
	db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
	const done = new Set(db.prepare("SELECT name FROM d1_migrations").all().map((r: any) => r.name));
	const todo = [...files].sort(byNumber).filter((f) => !done.has(f));
	for (const f of todo) {
		db.exec(sql(f));
		db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
	}
	return todo;
}

/** A database whose migrations table already lists `recorded`, built from the given schema files. */
function existingDb(schema: string[], recorded: string[]): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
	for (const s of schema) db.exec(s);
	for (const name of recorded) db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
	return db;
}

const tables = (db: DatabaseSync) =>
	db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name").all().map((r: any) => r.name);
const columns = (db: DatabaseSync, t: string) => db.prepare(`PRAGMA table_info(${t})`).all().map((r: any) => r.name);
const recorded = (db: DatabaseSync) => db.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((r: any) => r.name);

// The current 0001 without its wake_budget table: the shape of an older build's 0001_init.sql (e.g. the s2a2a prototype).
const OLD_0001 = sql("0001_init.sql").replace(/CREATE TABLE IF NOT EXISTS wake_budget \([^;]*\);\n?/, "");

test("migration files: NNNN_name.sql, unique numbers, no gaps, 0002_wake_budget between 0001 and 0003", () => {
	for (const f of FILES) assert.match(f, /^\d{4}_[a-z0-9_]+\.sql$/, f);
	assert.equal(new Set(FILES.map(num)).size, FILES.length, "two migrations share a number");
	assert.deepEqual([...FILES].sort(byNumber).map(num), FILES.map((_, i) => i + 1), "numbered 0001, 0002, ... without gaps");
	assert.deepEqual([...FILES].sort(byNumber).slice(0, 4), ["0001_init.sql", "0002_wake_budget.sql", "0003_device_pairing.sql", "0004_pairing_replace.sql"]);
	assert.deepEqual([...FILES].sort(byNumber), [...FILES].sort(), "numeric and lexical order agree (test/d1.ts sorts lexically)");
});

test("fresh database: every migration applies in order; a second run applies nothing", () => {
	const db = new DatabaseSync(":memory:");
	assert.deepEqual(applyMigrations(db), [...FILES].sort(byNumber));
	for (const t of ["peers", "tasks", "wakes", "wake_budget", "device_requests", "pairing_rate", "settings", "facade_owners", "oauth_clients", "oauth_codes", "mcp_grants", "outbound_peers", "oauth_client_metadata", "oidc_txns", "oidc_confirmations", "conversation_owners", "reply_deliveries", "wake_routing", "wake_dedup", "message_claims", "outbound_pairings"]) assert.ok(tables(db).includes(t), t);
	assert.ok(columns(db, "peers").includes("source"));
	assert.ok(columns(db, "peers").includes("identity_key"));
	assert.ok(columns(db, "peers").includes("card_url"));
	assert.ok(columns(db, "peers").includes("token_enc"));
	assert.ok(columns(db, "wakes").includes("busy_until_ms"));
	assert.ok(columns(db, "device_requests").includes("identity_key"));
	assert.ok(columns(db, "device_requests").includes("replaces_label"));
	assert.ok(columns(db, "device_requests").includes("replaces_hash"));
	assert.deepEqual(applyMigrations(db), []);
});

test("database from the 0002 fix (0001-0003 recorded): only 0004 and later apply; pending requests keep working", () => {
	const db = existingDb([sql("0001_init.sql"), sql("0002_wake_budget.sql"), sql("0003_device_pairing.sql")], ["0001_init.sql", "0002_wake_budget.sql", "0003_device_pairing.sql"]);
	db.prepare("INSERT INTO device_requests (device_hash, user_code, status, created_ms, expires_ms, interval_s) VALUES ('h', 'WDJB4827', 'pending', 1, 2, 5)").run();
	assert.deepEqual(applyMigrations(db), ["0004_pairing_replace.sql", "0005_facade_owners.sql", "0006_mcp.sql", "0007_cimd.sql", "0008_oidc_txns.sql", "0009_outbound_seen.sql", "0010_conversation_peer.sql", "0011_conversation_owner.sql", "0012_conversation_peer_owner.sql", "0013_reply_delivery.sql", "0014_peer_address.sql", "0015_outbound_source.sql", "0016_wake_busy.sql", "0017_wake_routing.sql", "0018_sealed_pairing.sql", "0019_claimed_callback.sql", "0020_wake_receipts.sql", "0021_outbound_pairing.sql", "0022_message_events.sql", "0023_peer_wake_batch.sql", "0024_mcp_tasks.sql", "0025_mcp_observations.sql", "0026_pairing_trust.sql", "0027_sealed_task_reply.sql", "0028_task_reply_events.sql", "0029_oidc_binding.sql", "0030_mcp_visitors.sql", "0031_visitor_accounts.sql", "0032_visitor_events.sql", "0033_client_keys.sql", "0034_poppy_conversations.sql"]);
	assert.equal((db.prepare("SELECT replaces_label FROM device_requests WHERE device_hash = 'h'").get() as any).replaces_label, null);
});

test("database from v0.2.0 (0001 and 0003 recorded): 0002 applies as a no-op and keeps the data", () => {
	const db = existingDb([sql("0001_init.sql"), sql("0003_device_pairing.sql")], ["0001_init.sql", "0003_device_pairing.sql"]);
	db.prepare("INSERT INTO wake_budget (hour, count) VALUES (1, 7)").run();
	assert.deepEqual(applyMigrations(db), ["0002_wake_budget.sql", "0004_pairing_replace.sql", "0005_facade_owners.sql", "0006_mcp.sql", "0007_cimd.sql", "0008_oidc_txns.sql", "0009_outbound_seen.sql", "0010_conversation_peer.sql", "0011_conversation_owner.sql", "0012_conversation_peer_owner.sql", "0013_reply_delivery.sql", "0014_peer_address.sql", "0015_outbound_source.sql", "0016_wake_busy.sql", "0017_wake_routing.sql", "0018_sealed_pairing.sql", "0019_claimed_callback.sql", "0020_wake_receipts.sql", "0021_outbound_pairing.sql", "0022_message_events.sql", "0023_peer_wake_batch.sql", "0024_mcp_tasks.sql", "0025_mcp_observations.sql", "0026_pairing_trust.sql", "0027_sealed_task_reply.sql", "0028_task_reply_events.sql", "0029_oidc_binding.sql", "0030_mcp_visitors.sql", "0031_visitor_accounts.sql", "0032_visitor_events.sql", "0033_client_keys.sql", "0034_poppy_conversations.sql"]);
	assert.deepEqual(recorded(db), ["0001_init.sql", "0003_device_pairing.sql", "0002_wake_budget.sql", "0004_pairing_replace.sql", "0005_facade_owners.sql", "0006_mcp.sql", "0007_cimd.sql", "0008_oidc_txns.sql", "0009_outbound_seen.sql", "0010_conversation_peer.sql", "0011_conversation_owner.sql", "0012_conversation_peer_owner.sql", "0013_reply_delivery.sql", "0014_peer_address.sql", "0015_outbound_source.sql", "0016_wake_busy.sql", "0017_wake_routing.sql", "0018_sealed_pairing.sql", "0019_claimed_callback.sql", "0020_wake_receipts.sql", "0021_outbound_pairing.sql", "0022_message_events.sql", "0023_peer_wake_batch.sql", "0024_mcp_tasks.sql", "0025_mcp_observations.sql", "0026_pairing_trust.sql", "0027_sealed_task_reply.sql", "0028_task_reply_events.sql", "0029_oidc_binding.sql", "0030_mcp_visitors.sql", "0031_visitor_accounts.sql", "0032_visitor_events.sql", "0033_client_keys.sql", "0034_poppy_conversations.sql"]);
	assert.equal((db.prepare("SELECT count FROM wake_budget WHERE hour = 1").get() as any).count, 7);
});

test("database from an earlier build without wake_budget (0001 and 0003 recorded): 0002 creates it, old tokens and wakes work", async () => {
	const db = existingDb([OLD_0001, sql("0003_device_pairing.sql")], ["0001_init.sql", "0003_device_pairing.sql"]);
	assert.ok(!tables(db).includes("wake_budget"));
	// a peer token from the earlier build: another prefix, stored as its SHA-256 like every token
	const oldToken = "s2a_" + "x".repeat(43);
	db.prepare("INSERT INTO peers (label, token_hash, created_at) VALUES (?, ?, ?)").run("old-peer", await sha256(oldToken), "2026-01-01T00:00:00.000Z");

	const wakes: any[] = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (url: any, init: any) => { wakes.push({ url: String(url), body: JSON.parse(init.body) }); return new Response("ok"); }) as any;
	const env: any = { DB: d1On(db), PUBLIC_URL: "https://agent.example.com", OWNER_TOKEN: "owner-secret", AGENT_NAME: "Adopted Inbox",
		WAKE_PRESET: "grok-bot", WAKE_WEBHOOK_URL: "https://hook.example.net/wake", WAKE_WEBHOOK_KEY: "hook-key", WAKE_MAX_PER_HOUR: "10" };
	/** The old peer sends a message (its own conversation each time, so no debounce applies). */
	const send = async (messageId: string) => {
		const pending: Promise<unknown>[] = [];
		const body = { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", messageId, parts: [{ text: "hello again" }] } } };
		const res = await worker.fetch(new Request("https://agent.example.com/", { method: "POST", body: JSON.stringify(body),
			headers: { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${oldToken}` } }) as any,
			env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		return { status: res.status, data: (await res.json()) as any };
	};
	try {
		// before 0002: the wake's hourly cap has no table, so the peer gets an internal error and no wake goes out
		const before = await send("m1");
		assert.equal(before.data.error?.code, -32603, JSON.stringify(before.data));
		assert.equal(wakes.length, 0);

		assert.deepEqual(applyMigrations(db), ["0002_wake_budget.sql", "0004_pairing_replace.sql", "0005_facade_owners.sql", "0006_mcp.sql", "0007_cimd.sql", "0008_oidc_txns.sql", "0009_outbound_seen.sql", "0010_conversation_peer.sql", "0011_conversation_owner.sql", "0012_conversation_peer_owner.sql", "0013_reply_delivery.sql", "0014_peer_address.sql", "0015_outbound_source.sql", "0016_wake_busy.sql", "0017_wake_routing.sql", "0018_sealed_pairing.sql", "0019_claimed_callback.sql", "0020_wake_receipts.sql", "0021_outbound_pairing.sql", "0022_message_events.sql", "0023_peer_wake_batch.sql", "0024_mcp_tasks.sql", "0025_mcp_observations.sql", "0026_pairing_trust.sql", "0027_sealed_task_reply.sql", "0028_task_reply_events.sql", "0029_oidc_binding.sql", "0030_mcp_visitors.sql", "0031_visitor_accounts.sql", "0032_visitor_events.sql", "0033_client_keys.sql", "0034_poppy_conversations.sql"]);
		assert.deepEqual(columns(db, "wake_budget"), ["hour", "count"]);
		assert.deepEqual(applyMigrations(db), []);

		// after: the same peer token works and the wake is sent and counted
		const after = await send("m2");
		assert.equal(after.status, 200);
		assert.ok(after.data.result, JSON.stringify(after.data));
		assert.equal(wakes.length, 1);
		assert.equal(wakes[0].body.from, "old-peer");
		assert.equal((db.prepare("SELECT SUM(count) AS n FROM wake_budget").get() as any).n, 1);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("0010 keys an existing wake by the peer in its payload and allows a second peer", () => {
	const prior = [...FILES].sort(byNumber).filter((f) => f !== "0010_conversation_peer.sql");
	const db = existingDb(prior.map(sql), prior);
	db.prepare(`INSERT INTO tasks (id, context_id, peer, state, protocol, created_at, updated_at, status_json, artifacts_json, push_configs_json)
		VALUES ('t1', 'ctx-y', 'ada', 'submitted', '0.3', 't', 't', '{}', '[]', '[]')`).run();
	const pending = JSON.stringify({ contextId: "ctx-y", from: "ada", taskId: "t1", taskIds: ["t1"], kind: "inbound", preview: "hi" });
	db.prepare("INSERT INTO wakes (context_id, last_sent_ms, pending_json, pending_since_ms) VALUES ('ctx-y', 5, ?, 5)").run(pending);
	assert.deepEqual(applyMigrations(db), ["0010_conversation_peer.sql"]);
	const row = db.prepare("SELECT peer, pending_json, last_sent_ms FROM wakes WHERE context_id = 'ctx-y'").get() as { peer: string; pending_json: string; last_sent_ms: number };
	assert.equal(row.peer, "ada");
	assert.equal(row.last_sent_ms, 5);
	assert.equal(JSON.parse(row.pending_json).preview, "hi");
	db.prepare("INSERT INTO wakes (context_id, peer, last_sent_ms) VALUES ('ctx-y', 'bob', 6)").run();
	assert.equal((db.prepare("SELECT COUNT(*) AS n FROM wakes WHERE context_id = 'ctx-y'").get() as { n: number }).n, 2);
	assert.equal((db.prepare("SELECT pending_json FROM wakes WHERE context_id = 'ctx-y' AND peer = 'ada'").get() as { pending_json: string }).pending_json, pending);
});

test("0011 keeps one owner per context from the earliest task, then history, then outbound", () => {
	const prior = [...FILES].sort(byNumber).filter((f) => f !== "0011_conversation_owner.sql" && f !== "0012_conversation_peer_owner.sql");
	const db = existingDb(prior.map(sql), prior);
	const task = `INSERT INTO tasks (id, context_id, peer, state, protocol, created_at, updated_at, status_json, artifacts_json, push_configs_json)
		VALUES (?, ?, ?, 'submitted', '0.3', ?, ?, '{}', '[]', '[]')`;
	db.prepare(task).run("t-bob", "ctx-y", "bob", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z");
	db.prepare(task).run("t-ada", "ctx-y", "ada", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
	db.prepare("INSERT INTO history (context_id, ts, dir, peer, text) VALUES ('ctx-h', '2026-01-01T00:00:00.000Z', 'local', 'ada', 'note')").run();
	db.prepare("INSERT INTO outbound (task_id, context_id, peer, sent_at) VALUES ('o1', 'ctx-o', 'alias', '2026-01-01T00:00:00.000Z')").run();
	assert.deepEqual(applyMigrations(db, ["0011_conversation_owner.sql"]), ["0011_conversation_owner.sql"]);
	const owner = (id: string) => (db.prepare("SELECT peer FROM conversation_owners WHERE context_id = ?").get(id) as { peer: string }).peer;
	assert.equal(owner("ctx-y"), "ada");
	assert.equal((db.prepare("SELECT COUNT(*) AS n FROM conversation_owners WHERE context_id = 'ctx-y'").get() as { n: number }).n, 1);
	assert.equal(owner("ctx-h"), "ada");
	assert.equal(owner("ctx-o"), "alias");
	assert.throws(() => db.prepare("INSERT INTO conversation_owners (context_id, peer, created_at) VALUES ('ctx-y', 'bob', 'later')").run());
});

test("0012 lets each peer own the same context id and keeps the first row", () => {
	const prior = [...FILES].sort(byNumber).filter((f) => f !== "0012_conversation_peer_owner.sql");
	const db = existingDb(prior.map(sql), prior);
	db.prepare("INSERT INTO conversation_owners (context_id, peer, created_at) VALUES ('ctx-y', 'ada', '2026-01-01T00:00:00.000Z')").run();
	assert.throws(() => db.prepare("INSERT INTO conversation_owners (context_id, peer, created_at) VALUES ('ctx-y', 'bob', 'later')").run());
	assert.deepEqual(applyMigrations(db), ["0012_conversation_peer_owner.sql"]);
	assert.equal((db.prepare("SELECT created_at FROM conversation_owners WHERE context_id = 'ctx-y' AND peer = 'ada'").get() as { created_at: string }).created_at, "2026-01-01T00:00:00.000Z");
	db.prepare("INSERT INTO conversation_owners (context_id, peer, created_at) VALUES ('ctx-y', 'bob', 'later')").run();
	const peers = db.prepare("SELECT peer FROM conversation_owners WHERE context_id = 'ctx-y' ORDER BY peer").all() as { peer: string }[];
	assert.deepEqual(peers.map((r) => r.peer), ["ada", "bob"]);
});

test("0016 adds the wake busy column and keeps an existing wake", () => {
	const prior = [...FILES].sort(byNumber).filter((f) => f !== "0016_wake_busy.sql");
	const db = existingDb(prior.map(sql), prior);
	const pending = JSON.stringify({ contextId: "ctx-y", from: "ada", taskId: "t1", taskIds: ["t1"], kind: "inbound", preview: "hi" });
	db.prepare("INSERT INTO wakes (context_id, peer, last_sent_ms, pending_json, pending_since_ms) VALUES ('ctx-y', 'ada', 5, ?, 5)").run(pending);
	assert.deepEqual(applyMigrations(db), ["0016_wake_busy.sql"]);
	const row = db.prepare("SELECT pending_json, last_sent_ms, busy_until_ms FROM wakes WHERE context_id = 'ctx-y'").get() as {
		pending_json: string; last_sent_ms: number; busy_until_ms: number | null;
	};
	assert.equal(row.pending_json, pending);
	assert.equal(row.last_sent_ms, 5);
	assert.equal(row.busy_until_ms, null);
	assert.ok(columns(db, "wakes").includes("busy_until_ms"));
});

test("0014 adds address columns and keeps an existing peer token", () => {
	const prior = [...FILES].sort(byNumber).filter((f) => f !== "0014_peer_address.sql");
	const db = existingDb(prior.map(sql), prior);
	db.prepare("INSERT INTO peers (label, token_hash, created_at, source, user_code, client_name) VALUES ('ada', 'hash', '2026-01-01T00:00:00.000Z', 'pairing', 'WDJB4827', 'Ada')").run();
	assert.deepEqual(applyMigrations(db), ["0014_peer_address.sql"]);
	const row = db.prepare("SELECT token_hash, identity_key, card_url, token_enc FROM peers WHERE label = 'ada'").get() as { token_hash: string; identity_key: string | null; card_url: string | null; token_enc: string | null };
	assert.equal(row.token_hash, "hash");
	assert.equal(row.identity_key, null);
	assert.equal(row.card_url, null);
	assert.equal(row.token_enc, null);
	assert.ok(columns(db, "device_requests").includes("identity_key"));
});

test("pairing trust migration keeps existing peers and pending approvals without assigning trust", () => {
 const db = new DatabaseSync(":memory:");
 const earlier = FILES.filter(file => num(file) < 26);
 applyMigrations(db, earlier);
 db.prepare("INSERT INTO peers(label, token_hash, created_at, source) VALUES ('legacy', 'dummy-hash', '2026-01-01', 'pairing')").run();
 db.prepare("INSERT INTO device_requests(device_hash, user_code, status, created_ms, expires_ms, interval_s) VALUES ('dummy-device', 'BCDF2345', 'approved', 1, 2, 5)").run();
 assert.deepEqual(applyMigrations(db), ["0026_pairing_trust.sql", "0027_sealed_task_reply.sql", "0028_task_reply_events.sql", "0029_oidc_binding.sql", "0030_mcp_visitors.sql", "0031_visitor_accounts.sql", "0032_visitor_events.sql", "0033_client_keys.sql", "0034_poppy_conversations.sql"]);
 const peer = db.prepare("SELECT token_hash, peer_incarnation, peer_trust FROM peers WHERE label='legacy'").get()!;
 assert.deepEqual(Object.values(peer), ["dummy-hash", null, null]);
 const pending = db.prepare("SELECT status, peer_trust FROM device_requests WHERE device_hash='dummy-device'").get()!;
 assert.deepEqual(Object.values(pending), ["approved", null]);
 assert.deepEqual(applyMigrations(db), []);
});

test("the Poppy migration keeps existing MCP connections, and marks them as older than the two tokens", () => {
 const db = new DatabaseSync(":memory:");
 applyMigrations(db, FILES.filter(file => num(file) < 34));
 db.prepare("INSERT INTO mcp_grants (label, client_id, redirect_host, scope, access_hash, access_expires_ms, refresh_hash, refresh_expires_ms, created_at) VALUES ('mcp-agent', 'https://personal.example.org/agent.json', 'personal.example.org', 'chat', 'access', 1, 'refresh', 2, '2026-01-01')").run();
 assert.deepEqual(applyMigrations(db), ["0034_poppy_conversations.sql"]);
 const grant = db.prepare("SELECT access_hash, refresh_hash, service_hash, resource FROM mcp_grants WHERE label = 'mcp-agent'").get()!;
 assert.deepEqual(Object.values(grant), ["access", "refresh", null, null]);
});
