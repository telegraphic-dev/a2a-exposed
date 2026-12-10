import { test } from "node:test";
import assert from "node:assert/strict";
import { createTenant, saveWakeSettings, openWakeSecrets, sealWakeSecrets, tenantForAccount, flushOutbox, type DataPlane, type TenantPush, type WakeSaveInput } from "../src/core/index.ts";
import { openWakeSecrets as openWorker } from "../../worker/src/wake-secrets.ts";
import { openDb } from "./sql.ts";

test("relay settings preserve application authentication without a URL and use the same config CAS", async () => {
	const s = await setup();
	const version = (await s.row())!.config_version;
	const edit = { transport: "relay" as const, connectorId: "default", generation: 3, url: "", expectedVersion: version };
	assert.deepEqual(await s.save(edit), { ok: true });
	const saved = (await s.row())!;
	assert.equal(JSON.parse(saved.config_json).WAKE_TRANSPORT, "relay");
	assert.equal(JSON.parse(saved.config_json).WAKE_CONNECTOR_GENERATION, "3");
	assert.equal((await s.secrets())?.WAKE_HMAC_SECRET, input.hmacSecret);
	assert.equal(s.pushes.at(-1)?.config.WAKE_TRANSPORT, "relay");
	assert.deepEqual(await s.save(edit), { ok: false, error: "conflict" });
});

const platform = "dummy-platform-secret";
const input: WakeSaveInput = { accountId: "owner", name: "northwind", url: "https://hooks.example.com/wake", preset: "openbot", keyHeader: "", key: "", hmacSecret: "dummy-signing-secret" };
async function setup() {
	const db = openDb();
	const pushes: TenantPush[] = [];
	const plane: DataPlane = { async putDirectory() {}, async pushConfig(body) { pushes.push(body); return { version: body.version, applied: true }; } };
	const created = await createTenant(db, plane, { clientIp: "198.51.100.7", accountId: "owner", name: "northwind" });
	assert.equal(created.ok, true);
	const row = () => tenantForAccount(db, "owner", "northwind");
	const secrets = async () => { const r = (await row())!; return openWakeSecrets(platform, r.id, r.secrets_enc); };
	const save = (edit: Partial<WakeSaveInput> = {}, key = platform) => saveWakeSettings(db, plane, key, { ...input, ...edit });
	return { db, plane, pushes, row, secrets, save };
}

test("explicit signing secret is sealed and pushed; old Worker reader opens the same v1 blob", async () => {
	const s = await setup();
	assert.deepEqual(await s.save(), { ok: true });
	const row = (await s.row())!;
	assert.equal(row.config_json.includes(input.hmacSecret!), false);
	assert.equal(row.secrets_enc?.includes(input.hmacSecret!), false);
	assert.match(row.secrets_enc!, /^v1\./);
	assert.deepEqual(await openWorker(platform, row.id, row.secrets_enc), { WAKE_HMAC_SECRET: input.hmacSecret });
	assert.equal(s.pushes.at(-1)?.secretsEnc, row.secrets_enc);
	assert.equal(s.pushes.at(-1)?.config.WAKE_HMAC_SECRET, undefined);
	assert.deepEqual(await s.save({ hmacSecret: "" }), { ok: true });
	assert.equal((await s.row())?.secrets_enc, row.secrets_enc, "blank same-mode edit keeps ciphertext");
	assert.deepEqual(await s.save({ hmacSecret: "replacement" }), { ok: true });
	assert.equal((await s.secrets())?.WAKE_HMAC_SECRET, "replacement");
});

test("OpenBot fails closed without a signing secret or on destination/authentication changes", async () => {
	const s = await setup();
	const before = await s.row();
	assert.deepEqual(await s.save({ hmacSecret: "" }), { ok: false, error: "key" });
	assert.deepEqual(await s.row(), before);
	await s.save();
	const saved = await s.row();
	assert.deepEqual(await s.save({ hmacSecret: "", url: "https://other.example.com/wake" }), { ok: false, error: "key" });
	assert.deepEqual(await s.row(), saved);
	assert.deepEqual(await s.save({ key: "unused" }), { ok: false, error: "key" });
	assert.deepEqual(await s.save({ keyHeader: "Authorization" }), { ok: false, error: "header" });
	await s.save({ preset: "generic", hmacSecret: "", key: "webhook-key" });
	assert.deepEqual(await s.secrets(), { WAKE_WEBHOOK_KEY: "webhook-key" });
	assert.deepEqual(await s.save({ hmacSecret: "" }), { ok: false, error: "key" });
});

test("key-based presets and Hermes refuse to save without the receiver's credential", async () => {
	const s = await setup();
	for (const preset of ["grok-bot", "claude-code", "openclaw-wake", "openclaw-agent", "mausbot"]) {
		const before = await s.row();
		assert.deepEqual(await s.save({ preset, hmacSecret: "", key: "" }), { ok: false, error: "key" }, preset);
		assert.deepEqual(await s.save({ preset, hmacSecret: "cannot-replace-key", key: "" }), { ok: false, error: "key" }, preset);
		assert.deepEqual(await s.row(), before, `${preset} refusal makes no write`);
	}
	assert.deepEqual(await s.save({ preset: "hermes", hmacSecret: "", key: "cannot-replace-signing" }), { ok: false, error: "key" });
	assert.deepEqual(await s.save({ preset: "claude-code", hmacSecret: "", key: "dummy-key" }), { ok: true });
	assert.deepEqual(await s.secrets(), { WAKE_WEBHOOK_KEY: "dummy-key" });
	assert.deepEqual(await s.save({ preset: "claude-code", hmacSecret: "", key: "" }), { ok: true }, "an unchanged edit keeps the saved key");
	assert.deepEqual(await s.save({ preset: "grok-bot", hmacSecret: "", key: "" }), { ok: false, error: "key" }, "a preset change does not carry the key");
	assert.deepEqual(await s.save({ preset: "hermes", hmacSecret: "dummy-signing", key: "" }), { ok: true });
	assert.deepEqual(await s.save({ preset: "generic", hmacSecret: "", key: "" }), { ok: true }, "generic keeps optional auth");
	assert.deepEqual(await s.save({ preset: "claude-code", url: "", hmacSecret: "", key: "" }), { ok: true }, "disabling a wake needs no key");
	// Without a platform secret key the save fails closed instead of saving an unauthenticated preset.
	assert.deepEqual(await s.save({ preset: "claude-code", hmacSecret: "", key: "" }, ""), { ok: false, error: "unavailable" });
});

test("webhook key reuse requires identical URL, preset and key header; disable clears both wake credentials", async () => {
	const s = await setup();
	const edit = { preset: "generic", hmacSecret: "", key: "first", keyHeader: "X-Key" };
	await s.save(edit);
	await s.save({ ...edit, key: "" });
	assert.equal((await s.secrets())?.WAKE_WEBHOOK_KEY, "first");
	for (const changed of [{ url: "https://other.example.com/wake" }, { keyHeader: "X-Other" }]) {
		await s.save(edit);
		await s.save({ ...edit, key: "", ...changed });
		assert.equal((await s.secrets())?.WAKE_WEBHOOK_KEY, undefined);
	}
	// A key-based preset does not inherit the previous preset's key, so the change is refused with no write.
	await s.save(edit);
	const keyed = await s.row();
	assert.deepEqual(await s.save({ ...edit, key: "", keyHeader: "", preset: "grok-bot" }), { ok: false, error: "key" });
	assert.deepEqual(await s.row(), keyed);
	await s.save();
	await s.save({ url: "", hmacSecret: "ignored", key: "ignored", keyHeader: "X-Key" });
	assert.deepEqual(await s.secrets(), {});
	const config = JSON.parse((await s.row())!.config_json);
	assert.equal(config.WAKE_WEBHOOK_URL, undefined);
	assert.equal(config.WAKE_KEY_HEADER, undefined);
});

test("legacy plaintext migrates, ciphertext wins, unrelated sealed event credentials survive; tunnel credentials clear on removal", async () => {
	const s = await setup();
	const row = (await s.row())!;
	const config = { ...JSON.parse(row.config_json), WAKE_WEBHOOK_URL: input.url, WAKE_PRESET: "openbot", WAKE_HMAC_SECRET: "legacy", EVENT_SECRET: "event", WAKE_ACCESS_CLIENT_ID: "access-id", WAKE_ACCESS_CLIENT_SECRET: "access-secret" };
	await s.db.prepare("UPDATE tenants SET config_json = ? WHERE id = ?").bind(JSON.stringify(config), row.id).run();
	assert.deepEqual(await s.save({ hmacSecret: "" }), { ok: true });
	assert.equal((await s.secrets())?.WAKE_HMAC_SECRET, "legacy");
	const sealed = await sealWakeSecrets(platform, row.id, { WAKE_HMAC_SECRET: "sealed", EVENT_SECRET: "sealed-event", WAKE_ACCESS_CLIENT_ID: "id", WAKE_ACCESS_CLIENT_SECRET: "secret" });
	await s.db.prepare("UPDATE tenants SET config_json = ?, secrets_enc = ? WHERE id = ?").bind(JSON.stringify(config), sealed, row.id).run();
	await s.save({ hmacSecret: "" });
	assert.equal((await s.secrets())?.WAKE_HMAC_SECRET, "sealed");
	await s.save({ url: "", hmacSecret: "" });
	assert.deepEqual(await s.secrets(), { EVENT_SECRET: "sealed-event" });
	const raw = JSON.parse((await s.row())!.config_json);
	for (const name of ["WAKE_HMAC_SECRET", "EVENT_SECRET", "WAKE_ACCESS_CLIENT_ID", "WAKE_ACCESS_CLIENT_SECRET"]) assert.equal(raw[name], undefined);
});

test("unreadable/missing encryption, invalid input, other accounts and stale tested versions make no write", async () => {
	const s = await setup();
	await s.save();
	const before = await s.row();
	for (const [edit, expected, key] of [
		[{ expectedVersion: -1 }, "conflict", platform],
		[{ accountId: "other" }, "conflict", platform],
		[{ name: "missing" }, "conflict", platform],
		[{ hmacSecret: "x".repeat(4097) }, "key", platform],
		[{ hmacSecret: "bad\nvalue" }, "key", platform],
		[{ url: "http://hooks.example.com/wake" }, "url", platform],
		[{}, "unreadable", "wrong"],
		[{}, "unavailable", ""],
	] as const) {
		assert.deepEqual(await s.save(edit, key), { ok: false, error: expected });
		assert.deepEqual(await s.row(), before);
	}
	await s.db.prepare("UPDATE tenants SET secrets_enc = ? WHERE name = ?").bind("v1.broken.blob", "northwind").run();
	assert.deepEqual(await s.save(), { ok: false, error: "unreadable" });
});

test("optimistic version check permits one of two concurrent tested saves", async () => {
	const s = await setup();
	const expectedVersion = (await s.row())!.config_version;
	const results = await Promise.all([s.save({ expectedVersion }), s.save({ expectedVersion, hmacSecret: "second" })]);
	assert.equal(results.filter((r) => r.ok).length, 1);
	assert.equal(results.filter((r) => !r.ok && r.error === "conflict").length, 1);
	assert.equal((await s.row())!.config_version, expectedVersion + 1);
});

test("failed push preserves encrypted outbox for retry and does not log provider text", async (t) => {
	const s = await setup();
	const logs: string[] = [];
	t.mock.method(console, "log", (text: string) => logs.push(text));
	s.plane.pushConfig = async () => { throw new Error("dummy-provider-private-value"); };
	assert.deepEqual(await s.save(), { ok: true });
	assert.equal(logs.join("").includes("dummy-provider-private-value"), false);
	assert.equal(logs.join("").includes(input.hmacSecret!), false);
	assert.equal((await s.db.prepare("SELECT COUNT(*) AS n FROM config_outbox").first<{ n: number }>())?.n, 1);
	assert.deepEqual(await flushOutbox(s.db, s.plane), { delivered: 0, pending: 1 });
	assert.equal(logs.join("").includes("dummy-provider-private-value"), false, "retry logs are sanitized too");
	s.plane.pushConfig = async (body) => ({ version: body.version, applied: true });
	assert.deepEqual(await flushOutbox(s.db, s.plane), { delivered: 1, pending: 0 });
});

test("tunnel Access credentials are sealed, replaced as a pair, and never follow a changed URL", async () => {
	const s = await setup();
	const access = { accessClientId: "dummy-access-client", accessClientSecret: "dummy-access-secret" };
	assert.deepEqual(await s.save(access), { ok: true });
	const first = (await s.row())!;
	assert.equal(first.config_json.includes(access.accessClientId), false);
	assert.equal(first.config_json.includes(access.accessClientSecret), false);
	assert.equal(s.pushes.at(-1)?.config.WAKE_ACCESS_CLIENT_ID, undefined);
	assert.equal(s.pushes.at(-1)?.config.WAKE_ACCESS_CLIENT_SECRET, undefined);
	assert.deepEqual(await openWorker(platform, first.id, first.secrets_enc), {
		WAKE_HMAC_SECRET: input.hmacSecret,
		WAKE_ACCESS_CLIENT_ID: access.accessClientId,
		WAKE_ACCESS_CLIENT_SECRET: access.accessClientSecret,
	});
	await s.save({ hmacSecret: "" });
	assert.equal((await s.row())?.secrets_enc, first.secrets_enc);
	await s.save({ accessClientId: "replacement-id", accessClientSecret: "replacement-secret" });
	assert.equal((await s.secrets())?.WAKE_ACCESS_CLIENT_ID, "replacement-id");
	await s.save({ url: "https://other.example.com/wake" });
	assert.equal((await s.secrets())?.WAKE_ACCESS_CLIENT_ID, undefined);
	assert.equal((await s.secrets())?.WAKE_ACCESS_CLIENT_SECRET, undefined);
	await s.save(access);
	await s.save({ url: "", ...access });
	assert.deepEqual(await s.secrets(), {});
});

test("invalid tunnel credentials fail before storage or push", async () => {
	const s = await setup();
	await s.save();
	const before = await s.row();
	const pushes = s.pushes.length;
	for (const edit of [
		{ accessClientId: "only-id" },
		{ accessClientSecret: "only-secret" },
		{ accessClientId: "bad\nvalue", accessClientSecret: "secret" },
		{ accessClientId: "id", accessClientSecret: "x".repeat(4097) },
	]) {
		assert.deepEqual(await s.save(edit), { ok: false, error: "key" });
		assert.deepEqual(await s.row(), before);
		assert.equal(s.pushes.length, pushes);
	}
	assert.deepEqual(await s.save({ accountId: "other", accessClientId: "id", accessClientSecret: "secret" }), { ok: false, error: "conflict" });
	assert.deepEqual(await s.row(), before);
});


test("wake edits migrate upstream secrets and preserve them across tunnel removal and failed encryption", async () => {
	const s = await setup();
	const row = (await s.row())!;
	const upstream = { UPSTREAM_TOKEN: "dummy-bearer", UPSTREAM_ACCESS_CLIENT_ID: "dummy-id", UPSTREAM_ACCESS_CLIENT_SECRET: "dummy-secret" };
	await s.db.prepare("UPDATE tenants SET config_json = ? WHERE id = ?")
		.bind(JSON.stringify({ ...JSON.parse(row.config_json), ...upstream }), row.id).run();
	const access = { accessClientId: "dummy-wake-id", accessClientSecret: "dummy-wake-secret" };
	assert.deepEqual(await s.save(access), { ok: true });
	const saved = (await s.row())!;
	for (const value of Object.values(upstream)) assert.equal(saved.config_json.includes(value), false);
	const beforePushes = s.pushes.length;
	for (const [key, error] of [["", "unavailable"], ["wrong-key", "unreadable"]] as const) {
		assert.deepEqual(await s.save({ ...access, accessClientSecret: "replacement" }, key), { ok: false, error });
		assert.deepEqual(await s.row(), saved);
		assert.equal(s.pushes.length, beforePushes);
	}
	assert.deepEqual(await s.save({ url: "", hmacSecret: "" }), { ok: true });
	assert.deepEqual(await s.secrets(), upstream);
	assert.deepEqual(await openWorker(platform, row.id, (await s.row())!.secrets_enc), upstream);
	for (const key of Object.keys(upstream)) assert.equal(s.pushes.at(-1)?.config[key], undefined);
});

test("Access transport authentication survives a preset change on the same destination", async () => {
	const s = await setup();
	await s.save({ accessClientId: "dummy-id", accessClientSecret: "dummy-secret" });
	assert.deepEqual(await s.save({ preset: "generic", hmacSecret: "" }), { ok: true });
	assert.deepEqual(await s.secrets(), { WAKE_ACCESS_CLIENT_ID: "dummy-id", WAKE_ACCESS_CLIENT_SECRET: "dummy-secret" });
});
