// The agent's machine is asleep or off: the wake stays pending and is sent once the machine is back. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { nextCronAt } from "../src/index.ts";
import { nextOffline, outageOfError, outageOfResponse, OFFLINE_RETRY_MS } from "../src/wake-offline.ts";
import { fetchCheckedWake, wakeConnection } from "../src/wake-target.ts";
import { EgressRelayError } from "../src/egress-relay.ts";
import { resolveTenant } from "../src/tenancy.ts";
import { d1 } from "./d1.ts";

const BASE = "https://agent.example.com";
const realNow = Date.now;
const MIN = 60_000;

type Answer = () => Response;
const down: Answer = () => new Response("error code: 1033", { status: 530 });
const up: Answer = () => new Response("{}", { status: 200 });
const timeout: Answer = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };

function setup(t: any, extra: Record<string, string> = {}) {
	let offset = 0;
	Date.now = () => realNow() + offset;
	const orig = globalThis.fetch;
	const state = { answer: down, sent: [] as any[] };
	globalThis.fetch = (async (_u: any, init: any) => { state.sent.push(JSON.parse(init.body)); return state.answer(); }) as any;
	t.after(() => { Date.now = realNow; globalThis.fetch = orig; });
	const env: any = { DB: d1(new URL("../migrations/", import.meta.url)), PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", WAKE_PRESET: "generic",
		WAKE_WEBHOOK_URL: "https://example.com/hook", WAKE_WEBHOOK_KEY: "k", WAKE_DEBOUNCE_SECONDS: "0", WAKE_BUSY_SECONDS: "0", ...extra };
	const call = async (method: string, path: string, body?: any, auth = "Bearer owner-secret") => {
		const pending: Promise<unknown>[] = [];
		const res = await worker.fetch(new Request(BASE + path, { method, headers: { "content-type": "application/json", authorization: auth }, body: body ? JSON.stringify(body) : undefined }) as any,
			env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, 400))]);
		return res.json().catch(() => null) as any;
	};
	const pair = async (label: string) => {
		const { token } = await call("POST", "/owner/peers", { label });
		return (contextId: string) => call("POST", "/", { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text: "private words" }] } } }, `Bearer ${token}`);
	};
	const row = async (contextId: string) => {
		const r: any = await env.DB.prepare("SELECT * FROM wakes WHERE context_id = ?").bind(contextId).first();
		return r && { ...r, pending: r.pending_json ? JSON.parse(r.pending_json) : null };
	};
	return { env, call, pair, row, state, tick: () => call("GET", "/health"), pass: (ms: number) => { offset += ms; } };
}

test("a wake for a sleeping machine is sent again when the machine is back", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	await send("c1");
	assert.equal(s.state.sent.length, 1);
	const at = await nextCronAt(resolveTenant(s.env), Date.now());
	assert.ok(at! > Date.now() + 55_000 && at! < Date.now() + 65_000, "the alarm is the first retry");
	assert.equal((await s.call("GET", "/owner/wake/status")).pending[0].reason, "offline");
	const [limit] = (await s.call("GET", "/owner/summary")).limits;
	assert.equal(limit.code, "wake_receiver_offline");
	assert.equal(limit.waiting, 1);
	await s.tick();
	assert.equal(s.state.sent.length, 1, "not before the retry is due");
	s.pass(8 * 3600_000);
	await s.tick();
	assert.equal(s.state.sent.length, 2);
	s.state.answer = up;
	s.pass(14 * MIN);
	await s.tick();
	assert.equal(s.state.sent.length, 2, "a long outage is probed every 15 minutes");
	s.pass(MIN + 1000);
	await s.tick();
	assert.equal(s.state.sent.length, 3);
	assert.deepEqual(s.state.sent[2].taskIds, s.state.sent[0].taskIds);
	assert.equal(JSON.stringify(s.state.sent[2]).includes("offline"), false, "retry state stays out of the request");
	assert.equal((await s.row("c1")).pending, null);
	assert.deepEqual((await s.call("GET", "/owner/summary")).limits, []);
	s.pass(3600_000);
	await s.tick();
	assert.equal(s.state.sent.length, 3, "one wake, once");
});

test("the wait is dropped after a day, and a new message starts over", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	await send("c1");
	s.pass(OFFLINE_RETRY_MS + 1000);
	await s.tick();
	assert.equal(s.state.sent.length, 2);
	assert.equal((await s.row("c1")).pending, null);
	s.state.answer = up;
	await send("c1");
	assert.equal(s.state.sent.length, 3);
});

test("a new message tries the machine at once and carries the waiting task", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	const first = (await send("c1")).result.id;
	s.pass(3600_000);
	await s.tick();
	s.pass(MIN);
	s.state.answer = up;
	const second = (await send("c1")).result.id;
	assert.equal(s.state.sent.length, 3);
	assert.deepEqual(s.state.sent[2].taskIds, [first, second]);
	assert.equal((await s.row("c1")).pending, null);
});

test("waiting conversations share one probe, and one that gets through releases the rest", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	await send("c1"); await send("c2"); await send("c3");
	assert.equal(s.state.sent.length, 3);
	s.pass(MIN + 1000);
	await s.tick();
	assert.equal(s.state.sent.length, 4, "one request for three waiting conversations");
	s.state.answer = up;
	await send("c4");
	await s.tick();
	assert.equal(s.state.sent.length, 8);
	assert.deepEqual(new Set(s.state.sent.slice(4).map((b) => b.contextId)), new Set(["c1", "c2", "c3", "c4"]));
});

test("an agent that reads its inbox after waking by itself gets no late wake", async (t) => {
	const s = setup(t);
	await (await s.pair("ada"))("c1");
	await s.call("GET", "/owner/inbox");
	s.state.answer = up;
	s.pass(3600_000);
	await s.tick();
	assert.equal(s.state.sent.length, 1);
});

test("an unconfirmed wake is repeated three times at most, and never for a task already taken", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	s.state.answer = timeout;
	await send("c1");
	for (let i = 0; i < 6; i++) { s.pass(20 * MIN); await s.tick(); }
	assert.equal(s.state.sent.length, 4);
	assert.equal((await s.row("c1")).pending, null);
	let id = "";
	s.state.answer = () => { s.env.DB.db?.prepare("UPDATE tasks SET state = 'completed' WHERE context_id = 'c2'").run(); return timeout(); };
	if (s.env.DB.db) {
		id = (await send("c2")).result.id;
		assert.ok(id);
		assert.equal((await s.row("c2")).pending, null, "the agent answered although the webhook did not");
	}
});

test("a receiver that times out and answers 503 in turns uses up both counts", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	let n = 0;
	s.state.answer = () => (n++ % 2 ? new Response("", { status: 503 }) : timeout());
	await send("c1");
	for (let i = 0; i < 12; i++) { s.pass(61 * MIN); await s.tick(); }
	assert.equal(s.state.sent.length, 7);
	assert.equal(s.state.sent.some((b) => "carried" in b || "chargedHour" in b), false);
	assert.equal((await s.row("c1")).pending, null);
	// Outages between the timeouts do not allow more of them.
	n = 0;
	s.state.sent.length = 0;
	s.state.answer = () => (n++ % 2 ? down() : timeout());
	await send("c2");
	for (let i = 0; i < 12; i++) { s.pass(20 * MIN); await s.tick(); }
	assert.equal(s.state.sent.length, 7);
});

test("a task read while its wake was in flight is not sent again, and an unread one is", async (t) => {
	const s = setup(t);
	const send = await s.pair("ada");
	let release = () => {};
	const hold = () => { let end = () => {}; const gate = new Promise<void>((r) => { end = r; }); release = end; return gate; };
	const orig = globalThis.fetch;
	const slow = (gate: Promise<void>) => { globalThis.fetch = (async (_u: any, init: any) => { s.state.sent.push(JSON.parse(init.body)); await gate; return timeout(); }) as any; };
	slow(hold());
	const first = (await send("c1")).result.id;
	await s.call("GET", "/owner/inbox");
	release();
	await new Promise((r) => setTimeout(r, 50));
	assert.equal((await s.row("c1")).pending, null);
	globalThis.fetch = orig;
	// A message that arrives after the read keeps its own wake, without the task already read.
	s.pass(2 * MIN);
	slow(hold());
	await send("c1");
	await s.call("GET", "/owner/inbox");
	const third = (await send("c1")).result.id;
	release();
	await new Promise((r) => setTimeout(r, 300));
	globalThis.fetch = orig;
	const waiting = (await s.row("c1")).pending;
	assert.deepEqual(waiting?.taskIds ?? s.state.sent.at(-1).taskIds, [third]);
	assert.notEqual(first, third);
	// An earlier read says nothing about a later request.
	s.pass(5 * MIN);
	s.state.answer = timeout;
	const fourth = (await send("c2")).result.id;
	assert.deepEqual((await s.row("c2")).pending.taskIds, [fourth]);
	assert.equal(((await s.env.DB.prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'wake_seen:*'").first()) as any).n <= 1, true);
});

/** Two requests that run this SELECT both have their rows before either goes on. */
function meet(env: any, sql: RegExp) {
	const db = env.DB;
	let waiting: (() => void)[] = [], met = 0;
	const together = async (rows: unknown) => {
		await new Promise<void>((go) => {
			waiting.push(go);
			if (waiting.length === 2) { met++; for (const w of waiting) w(); waiting = []; } else setTimeout(go, 150);
		});
		return rows;
	};
	const held = (st: any): any => ({ bind: (...args: unknown[]) => held(st.bind(...args)), first: async () => together(await st.first()), all: async () => together(await st.all()), run: () => st.run() });
	env.DB = new Proxy(db, { get: (o, k) => (k === "prepare" ? (q: string) => (sql.test(q) ? held(o.prepare(q)) : o.prepare(q)) : typeof o[k] === "function" ? o[k].bind(o) : o[k]) });
	return { met: () => met, end: () => { env.DB = db; } };
}

test("reads at the same moment each keep the wake from coming back", async (t) => {
	const s = setup(t, { WAKE_DEBOUNCE_SECONDS: "1" });
	const send = await s.pair("ada");
	// Three tasks wait for the machine in one wake.
	const ids: string[] = [];
	for (let i = 0; i < 3; i++) ids.push((await send("c1")).result.id);
	s.pass(2 * MIN); await s.tick();
	const mark = (id: string) => s.call("POST", `/owner/tasks/${id}/working`, {});
	assert.deepEqual((await s.row("c1")).pending.taskIds, ids);
	const acks = meet(s.env, /^SELECT peer, pending_json/);
	await Promise.all(ids.slice(0, 2).map(mark));
	acks.end();
	assert.ok(acks.met() > 0, "both saw the same pending wake");
	assert.deepEqual((await s.row("c1")).pending.taskIds, [ids[2]], "no read undoes another one's");
	// The same while a request with all of them is under way.
	const more: string[] = [];
	for (let i = 0; i < 3; i++) more.push((await send("c2")).result.id);
	let release = () => {};
	const gate = new Promise<void>((r) => { release = r; });
	const orig = globalThis.fetch;
	globalThis.fetch = (async (_u: any, init: any) => { const body = JSON.parse(init.body); s.state.sent.push(body); if (body.contextId === "c2") await gate; return timeout(); }) as any;
	s.pass(20 * MIN);
	const flight = s.tick();
	for (let i = 0; i < 100 && !s.state.sent.some((b) => b.contextId === "c2" && b.taskIds.length === 3); i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal((await s.row("c2")).pending, null, "in flight");
	const notes = meet(s.env, /^SELECT value FROM settings WHERE key = \?$|^SELECT 1 AS n FROM wakes/);
	await Promise.all(more.slice(0, 2).map(mark));
	notes.end();
	assert.ok(notes.met() > 0);
	release(); await flight;
	await new Promise((r) => setTimeout(r, 200));
	globalThis.fetch = orig;
	assert.deepEqual((await s.row("c2")).pending.taskIds, [more[2]]);
});

test("a failed wake gives back the hour that it used", async (t) => {
	const s = setup(t, { WAKE_MAX_PER_HOUR: "5" });
	const send = await s.pair("ada");
	const hour = () => Math.floor(Date.now() / 3600_000);
	const start = hour();
	s.state.answer = () => { s.pass(3600_000); s.env.DB.db?.prepare("INSERT INTO wake_budget (hour, count) VALUES (?, 1)").run(hour()); return down(); };
	await send("c1");
	if (!s.env.DB.db) return t.skip("needs direct SQLite access");
	const rows = (await s.env.DB.prepare("SELECT hour, count FROM wake_budget ORDER BY hour").all()).results.map((r: any) => ({ ...r }));
	assert.deepEqual(rows, [{ hour: start, count: 0 }, { hour: start + 1, count: 1 }]);
});

test("a wake that never arrived does not use up the hourly cap", async (t) => {
	const s = setup(t, { WAKE_MAX_PER_HOUR: "2" });
	const send = await s.pair("ada");
	await send("c1"); await send("c2"); await send("c3");
	assert.equal(s.state.sent.length, 3);
	assert.equal(((await s.env.DB.prepare("SELECT SUM(count) AS n FROM wake_budget").first()) as any).n, 0);
});

test("cloud presets, permanent answers and the wake test are not retried", async (t) => {
	for (const [extra, answer] of [[{ WAKE_PRESET: "claude-code" }, down], [{}, () => new Response("no", { status: 404 })], [{}, () => new Response("no", { status: 401 })], [{}, () => new Response("no", { status: 500 })]] as [Record<string, string>, Answer][]) {
		const s = setup(t, extra);
		s.state.answer = answer;
		await (await s.pair("ada"))("c1");
		assert.equal((await s.row("c1")).pending, null);
	}
	const s = setup(t);
	await s.call("POST", "/owner/wake/test");
	assert.equal(((await s.env.DB.prepare("SELECT COUNT(*) AS n FROM wakes").first()) as any).n, 0);
});

test("outages are told apart from refusals", () => {
	const at = (status: number, headers = {}) => outageOfResponse("openclaw-wake", new Response("", { status, headers }));
	for (const status of [502, 521, 522, 523, 530]) assert.equal(at(status), "offline");
	for (const status of [504, 524]) assert.equal(at(status), "unsure");
	for (const status of [200, 400, 401, 403, 404, 410, 500]) assert.equal(at(status), null);
	assert.equal(at(404, { "ngrok-error-code": "ERR_NGROK_3200" }), "offline");
	assert.equal(at(404, { "ngrok-error-code": "ERR_NGROK_3208" }), null);
	const slow = new DOMException("x", "TimeoutError");
	assert.equal(outageOfError("generic", slow, false), "offline");
	assert.equal(outageOfError("generic", slow, true), "unsure");
	assert.equal(outageOfError("generic", slow, null), "unsure");
	assert.equal(outageOfError("generic", new TypeError("fetch failed"), null), "unsure", "the answer may be what was lost");
	assert.equal(outageOfError("generic", new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }), null), "offline");
	assert.equal(outageOfError("generic", new EgressRelayError("unreachable"), null), "unsure");
	assert.equal(outageOfError("grok-bot", slow, false), null);
});

test("the wait grows from one minute to fifteen", () => {
	let state, now = 0; const waits: number[] = [];
	for (;;) {
		const next = nextOffline(state, "offline", now);
		if (!next) break;
		state = next.state; waits.push(next.waitMs / MIN); now += next.waitMs;
	}
	assert.deepEqual(waits.slice(0, 7), [1, 1, 2, 4, 8, 15, 15]);
	assert.ok(now >= OFFLINE_RETRY_MS && now < OFFLINE_RETRY_MS + 15 * MIN);
});

test("the pinned socket says whether the receiver was reached", async (t) => {
	const alive = setInterval(() => {}, 1000); // the library's timers do not hold the event loop
	t.after(() => clearInterval(alive));
	const lookup = async () => ["93.184.216.34"];
	const attempt = async (opened: Promise<unknown>) => {
		const socket = { opened, closed: new Promise(() => {}), readable: new ReadableStream(), writable: new WritableStream(), close: async () => {} };
		opened.catch(() => {});
		return fetchCheckedWake("https://hook.example.com/w", { method: "POST", body: "{}" }, { lookup, connect: (() => socket) as any, timeoutMs: 150 }).then(() => assert.fail("must fail"), (e) => wakeConnection(e));
	};
	assert.equal(await attempt(new Promise(() => {})), false, "no TCP connection");
	assert.equal(await attempt(Promise.reject(new Error("connect ECONNREFUSED"))), false);
	assert.equal(wakeConnection(new Error("other")), null);
});

test("a relay agent whose connector is offline is listed only while a wake failed and its work waits", async (t) => {
	const relay = { connected: false, enrolled: true, asked: 0, delivered: 0 };
	const namespace = { idFromName: (name: string) => name, get: () => ({ fetch: async (req: Request) => {
		if (new URL(req.url).pathname === "/status") { relay.asked++; return Response.json({ enabled: true, enrolled: relay.enrolled, connected: relay.connected }); }
		if (!relay.connected) return Response.json({ error: "connector_offline" }, { status: 503 });
		relay.delivered++;
		return Response.json({ status: 200 });
	} }) };
	const s = setup(t, { WAKE_TRANSPORT: "relay", WAKE_RELAY_ENABLED: "1", WAKE_RELAY: namespace as any });
	const limits = async () => (await s.call("GET", "/owner/summary")).limits;
	const send = await s.pair("ada");
	assert.deepEqual(await limits(), []);
	assert.equal(relay.asked, 0, "an agent with no failed wake does not ask the connector");

	const { result: task } = await send("c1");
	assert.deepEqual(await limits(), [{ code: "wake_receiver_offline", max: null, resetsAt: null }]);
	relay.enrolled = false;
	assert.deepEqual(await limits(), [], "a revoked connector cannot come back by itself");
	relay.enrolled = true;
	await s.call("GET", "/owner/inbox");
	assert.equal((await limits()).length, 1, "a task that was only read still gets the catch-up wake");
	await s.call("POST", `/owner/tasks/${task.id}/reply`, { text: "done", state: "completed" });
	assert.deepEqual(await limits(), [], "nothing waits");

	await send("c2");
	assert.equal((await limits()).length, 1);
	relay.connected = true;
	assert.deepEqual(await limits(), [], "gone as soon as the connector is back");
	await send("c3");
	relay.connected = false;
	const asked = relay.asked;
	assert.deepEqual(await limits(), [], "offline after a wake that arrived: nothing is held back");
	assert.equal(relay.asked, asked);
	assert.equal(relay.delivered, 1);
	assert.equal(s.state.sent.length, 0);
});
