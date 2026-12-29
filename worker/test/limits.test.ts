// Reached limits in GET /owner/summary (docs/owner-inspection.md). Run: npm test (also with STORAGE_BACKEND=d1 and do)
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { planLimits, reachedLimits } from "../src/limits.ts";
import { messageLimits } from "../src/mcp-visitor.ts";
import { d1 } from "./d1.ts";

const BASE = "https://agent.example.com";
const realNow = Date.now;
/** Ten minutes past a full hour, so a test never crosses a window. */
const NOW = Date.UTC(2026, 0, 5, 10, 10, 5);

function setup(t: any, extra: Record<string, string> = {}) {
	Date.now = () => NOW;
	const orig = globalThis.fetch;
	const state = { answer: 200, sent: 0 };
	globalThis.fetch = (async () => { state.sent += 1; return new Response("{}", { status: state.answer, headers: { "retry-after": "120" } }); }) as any;
	t.after(() => { Date.now = realNow; globalThis.fetch = orig; });
	const env: any = { DB: d1(new URL("../migrations/", import.meta.url)), PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", WAKE_PRESET: "generic",
		WAKE_WEBHOOK_URL: "https://example.com/hook", WAKE_WEBHOOK_KEY: "k", WAKE_DEBOUNCE_SECONDS: "0", WAKE_BUSY_SECONDS: "0", ...extra };
	const call = async (method: string, path: string, body?: any, auth = "Bearer owner-secret") => {
		const pending: Promise<unknown>[] = [];
		const res = await worker.fetch(new Request(BASE + path, { method, headers: { "content-type": "application/json", authorization: auth, "cf-connecting-ip": "198.51.100.7" }, body: body ? JSON.stringify(body) : undefined }) as any,
			env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, 300))]);
		return { status: res.status, data: await res.json().catch(() => null) as any };
	};
	const pair = async (label: string) => {
		const { token } = (await call("POST", "/owner/peers", { label })).data;
		return (contextId: string) => call("POST", "/", { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text: "private words" }] } } }, `Bearer ${token}`);
	};
	const limits = async () => (await call("GET", "/owner/summary")).data.limits;
	return { env, call, pair, limits, state };
}

test("nothing reached is an empty list", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	await send("c1");
	assert.deepEqual(await s.limits(), []);
});

test("the hourly wake cap names the held wakes and the next full hour, and clears then", async (t) => {
	const s = setup(t, { WAKE_MAX_PER_HOUR: "2" });
	const send = await s.pair("ada");
	await send("c1");
	assert.deepEqual(await s.limits(), [], "one wake of two");
	await send("c2");
	assert.equal(s.state.sent, 2);
	assert.deepEqual(await s.limits(), [{ code: "wakes_per_hour", max: 2, resetsAt: "2026-01-05T11:00:00.000Z", waiting: 0 }]);
	s.env.DB.db.prepare("INSERT INTO wakes (context_id, peer, last_sent_ms, pending_json, pending_since_ms) VALUES ('c3', 'ada', ?, ?, ?)")
		.run(NOW - 60_000, JSON.stringify({ contextId: "c3", taskId: "t3", taskIds: ["t3"], from: "ada", preview: "private words", kind: "inbound" }), NOW - 60_000);
	const reached = await s.limits();
	assert.equal(reached[0].waiting, 1);
	assert.equal(s.state.sent, 2, "the held wake stays held");
	assert.equal(JSON.stringify(reached).includes("private words"), false);
	Date.now = () => Date.UTC(2026, 0, 5, 11, 0, 1);
	assert.deepEqual(await s.limits(), []);
});

test("no cap is reported without a wake", async (t) => {
	const s = setup(t, { WAKE_MAX_PER_HOUR: "1", WAKE_WEBHOOK_URL: "" });
	s.env.DB.db.prepare("INSERT INTO wake_budget (hour, count) VALUES (?, 9)").run(Math.floor(NOW / 3600000));
	assert.deepEqual(await s.limits(), []);
});

test("a receiver that answers 429 is listed until its Retry-After, also when the debounce is longer", async (t) => {
	for (const debounce of ["0", "600"]) {
		const s = setup(t, { WAKE_DEBOUNCE_SECONDS: debounce });
		s.state.answer = 429;
		await (await s.pair("ada"))("c1");
		assert.deepEqual(await s.limits(), [{ code: "wake_receiver_busy", max: null, resetsAt: new Date(NOW + 120_000).toISOString(), waiting: 1 }]);
	}
});

test("refused requests name the peer or the client and stay listed for five minutes", async (t) => {
	const s = setup(t, { RATE_PER_MIN: "2", WAKE_WEBHOOK_URL: "" });
	const send = await s.pair("ada");
	await send("c1");
	await send("c1");
	assert.deepEqual(await s.limits(), [], "at the limit, nothing was refused");
	assert.equal((await send("c1")).status, 429);
	s.env.DB.db.prepare("INSERT INTO rate (peer, minute, count) VALUES ('mcp:desk', ?, 7)").run(Math.floor(NOW / 60000) - 1);
	assert.deepEqual(await s.limits(), [
		{ code: "requests_per_minute", max: 2, resetsAt: "2026-01-05T10:11:00.000Z", peer: "ada" },
		{ code: "requests_per_minute", max: 2, resetsAt: "2026-01-05T10:10:00.000Z", client: "desk" },
	]);
	Date.now = () => NOW + 5 * 60_000;
	assert.deepEqual(await s.limits(), []);
});

test("pairing, password and visitor limits", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open", WAKE_WEBHOOK_URL: "" });
	const db = s.env.DB.db, hour = Math.floor(NOW / 3600000), ends = (hour + 1) * 3600000, resetsAt = new Date(ends).toISOString();
	const rate = db.prepare("INSERT INTO pairing_rate (key, window_start, count, expires_ms) VALUES (?, ?, ?, ?)");
	for (const [key, count] of [["dev:global", 29], ["pw:global", 49], ["vis:global", 29], ["vis:msg", 59], ["vis:msg:visitor-eve", 9], ["dev:ip:198.51.100.7", 99]] as const) rate.run(key, hour, count, ends);
	assert.deepEqual(await s.limits(), [], "one below each limit, and an address on its own is not the agent's limit");
	db.prepare("UPDATE pairing_rate SET count = count + 1").run();
	rate.run("vis:requests", hour, 30, ends);
	const ask = db.prepare("INSERT INTO device_requests (device_hash, user_code, client_name, status, created_ms, expires_ms, interval_s, visitor_grant) VALUES (?, ?, 'x', 'pending', ?, ?, 5, ?)");
	for (let i = 0; i < 10; i++) { ask.run(`h${i}`, `AAAA000${i}`, NOW, NOW + 60_000, null); ask.run(`v${i}`, `BBBB000${i}`, NOW, NOW + 60_000, `g${i}`); }
	const got = await s.limits();
	assert.deepEqual([...got].sort((a: any, b: any) => (a.code + (a.peer || "")).localeCompare(b.code + (b.peer || ""))), [
		{ code: "approval_passwords_per_hour", max: 50, resetsAt },
		{ code: "pairing_requests_per_hour", max: 30, resetsAt },
		{ code: "pairing_requests_waiting", max: 10, resetsAt: null },
		{ code: "visitor_messages_per_hour", max: 60, resetsAt },
		{ code: "visitor_messages_per_hour", max: 10, resetsAt, peer: "visitor-eve" },
		{ code: "visitor_requests_waiting", max: 10, resetsAt: null },
		{ code: "visitors_per_hour", max: 30, resetsAt },
	]);
	assert.equal(JSON.stringify(got).includes("198.51.100.7"), false);
});

test("a plan's limits are whole numbers in range, or the defaults", () => {
	assert.deepEqual(planLimits({ scale: 5, wakesPerHour: 30, retentionDays: 90 }), { scale: 5, wakesPerHour: 30 });
	for (const bad of [undefined, null, {}, { scale: "5", wakesPerHour: "30" }, { scale: 0, wakesPerHour: 0 }, { scale: -1, wakesPerHour: 1.5 }, { scale: 1e9, wakesPerHour: Infinity }]) {
		assert.deepEqual(planLimits(bad as any), { scale: 1, wakesPerHour: null });
	}
});

test("a plan's scale raises pairing and visitor limits, not the password lockout or unanswered messages", async (t) => {
	const s = setup(t);
	const db = s.env.DB.db, hour = Math.floor(NOW / 3600000), ends = (hour + 1) * 3600000;
	const rate = db.prepare("INSERT INTO pairing_rate (key, window_start, count, expires_ms) VALUES (?, ?, ?, ?)");
	for (const [key, count] of [["dev:global", 149], ["pw:global", 50], ["vis:global", 149], ["vis:msg", 299], ["vis:msg:visitor-eve", 49]] as const) rate.run(key, hour, count, ends);
	const read = () => reachedLimits(s.env.DB, { now: NOW, wakes: false, debounceMs: 0, wakesPerHour: 0, requestsPerMinute: 300, visitors: "open", scale: 5 });
	assert.deepEqual((await read()).map((l) => l.code), ["approval_passwords_per_hour"]);
	db.prepare("UPDATE pairing_rate SET count = count + 1").run();
	assert.deepEqual((await read()).map((l) => [l.code, l.max]).sort(), [["approval_passwords_per_hour", 50], ["pairing_requests_per_hour", 150],
		["visitor_messages_per_hour", 300], ["visitor_messages_per_hour", 50], ["visitors_per_hour", 150]]);
	assert.equal(messageLimits("open", 5).unanswered, messageLimits("open").unanswered);
});

test("busy visitors below their limit never hide a lockout, and a full visitor list is reported", async (t) => {
	const s = setup(t, { MCP_VISITORS: "ask", WAKE_WEBHOOK_URL: "" });
	const db = s.env.DB.db, hour = Math.floor(NOW / 3600000), ends = (hour + 1) * 3600000, resetsAt = new Date(ends).toISOString();
	const rate = db.prepare("INSERT INTO pairing_rate (key, window_start, count, expires_ms) VALUES (?, ?, ?, ?)");
	for (let i = 0; i < 250; i++) rate.run(`vis:msg:visitor-${i}`, hour, 51, ends);
	rate.run("pw:global", hour, 50, ends);
	const read = () => reachedLimits(s.env.DB, { now: NOW, wakes: false, debounceMs: 0, wakesPerHour: 0, requestsPerMinute: 60, visitors: "ask", scale: 3 });
	assert.deepEqual(await read(), [{ code: "approval_passwords_per_hour", max: 50, resetsAt }]);
	db.prepare("DELETE FROM pairing_rate").run();
	const peer = db.prepare("INSERT INTO peers (label, token_hash, created_at, source) VALUES (?, ?, '2026-01-01T00:00:00Z', 'visitor')");
	for (let i = 0; i < 99; i++) peer.run(`visitor-${i}`, `hash-${i}`);
	assert.deepEqual(await s.limits(), []);
	peer.run("visitor-99", "hash-99");
	assert.deepEqual(await s.limits(), [{ code: "visitors_full", max: 100, resetsAt: null }]);
	assert.deepEqual(await read(), [], "a plan's scale leaves room for more");
	db.prepare("UPDATE peers SET revoked_at = '2026-01-02T00:00:00Z' WHERE label = 'visitor-5'").run();
	assert.deepEqual(await s.limits(), []);
});
