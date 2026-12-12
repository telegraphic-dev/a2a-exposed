// A sent message wake stays busy. Later events wait for one catch-up. An inbox read does not end that window.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { nextCronAt } from "../src/index.ts";
import { d1 } from "./d1.ts";
import { resolveTenant } from "../src/tenancy.ts";

const BASE = "https://agent.example.com";
const realNow = Date.now;

function envFor(over: Record<string, string> = {}) {
	const env: Record<string, unknown> = {
		DB: d1(new URL("../migrations/", import.meta.url)), PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret",
		WAKE_PRESET: "generic", WAKE_WEBHOOK_URL: "https://hook.example.net/wake", WAKE_WEBHOOK_KEY: "k",
		WAKE_DEBOUNCE_SECONDS: "10", WAKE_BUSY_SECONDS: "120", ENABLE_CRON: "1", ...over,
	};
	return env;
}

test("busy cool-down, debounce, preset defaults, and an explicit 0", async (t) => {
	let offset = 0;
	Date.now = () => realNow() + offset;
	const events: string[] = [];
	const origLog = console.log;
	console.log = (...args: unknown[]) => { events.push(String(args[0])); origLog(...args); };
	const sent: any[] = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (_url: unknown, init: any) => {
		if (init?.body) sent.push(JSON.parse(String(init.body)));
		return new Response("ok", { status: 200 });
	}) as typeof fetch;
	t.after(() => { globalThis.fetch = origFetch; Date.now = realNow; console.log = origLog; });

	const call = async (env: any, method: string, path: string, json?: unknown, auth = "Bearer owner-secret") => {
		const pending: Promise<unknown>[] = [];
		const res = await worker.fetch(new Request(BASE + path, {
			method,
			headers: { "content-type": "application/json", authorization: auth },
			body: json === undefined ? undefined : JSON.stringify(json),
		}) as any, env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		const text = await res.text();
		let data: any = text;
		try { data = text ? JSON.parse(text) : null; } catch { /* plain */ }
		return data;
	};

	// Inbox read does not end the busy window. The next task is one catch-up, then a later task wakes.
	const busy = envFor();
	const token = (await call(busy, "POST", "/owner/peers", { label: "ada" })).token as string;
	const taskIdOf = (data: any) => data?.result?.id || data?.result?.task?.id;
	const msg = async (env: any, peer: string, contextId: string, text: string) => {
		const data = await call(env, "POST", "/", {
			jsonrpc: "2.0", id: 1, method: "message/send",
			params: { message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text }] } },
		}, `Bearer ${peer}`);
		const id = taskIdOf(data);
		assert.equal(typeof id, "string", JSON.stringify(data));
		return id as string;
	};
	const bodies = (contextId: string) => sent.filter((b) => b.contextId === contextId && b.from === "ada");
	const row = () => busy.DB.db.prepare(
		"SELECT pending_json, busy_until_ms, last_sent_ms FROM wakes WHERE context_id = 'ctx-busy' AND peer = 'ada'",
	).get() as { pending_json: string | null; busy_until_ms: number | null; last_sent_ms: number };

	const first = await msg(busy, token, "ctx-busy", "one");
	assert.deepEqual(bodies("ctx-busy").map((b) => b.taskIds), [[first]]);
	const busyUntil = row().busy_until_ms as number;
	assert.ok(Math.abs(busyUntil - (row().last_sent_ms + 120_000)) < 1000, "busy starts at the send");
	const inbox = await call(busy, "GET", "/owner/inbox?context=ctx-busy&from=ada");
	assert.deepEqual(inbox.map((r: { taskId: string }) => r.taskId), [first]);
	assert.equal(row().pending_json, null);
	assert.equal(row().busy_until_ms, busyUntil, "the inbox read leaves the busy deadline in place");

	offset += 11_000;
	const second = await msg(busy, token, "ctx-busy", "two");
	assert.equal(bodies("ctx-busy").length, 1, "a task during the busy window does not send");
	const held = JSON.parse(row().pending_json!);
	assert.equal(held.busy, 1);
	assert.equal(held.taskId, second);
	assert.deepEqual(held.taskIds, [second]);
	assert.equal(row().busy_until_ms, busyUntil, "an absorbed event does not move the deadline");

	offset = (busyUntil as number) - realNow() - 1000;
	await call(busy, "GET", "/health");
	assert.equal(bodies("ctx-busy").length, 1, "the catch-up waits for the busy deadline");
	offset = (busyUntil as number) - realNow() + 1000;
	await call(busy, "GET", "/health");
	const after = bodies("ctx-busy");
	assert.equal(after.length, 2);
	assert.equal(after[1].taskId, second);
	assert.deepEqual(after[1].taskIds, [second]);
	assert.equal("busy" in after[1], false);
	assert.equal(row().pending_json, null);
	const nextBusy = row().busy_until_ms as number;
	assert.ok(nextBusy > (busyUntil as number), "the catch-up starts a new busy window");
	offset = nextBusy - realNow() + 1000;
	await call(busy, "GET", "/health");
	assert.equal(bodies("ctx-busy").length, 2, "an empty busy window does not send");
	const third = await msg(busy, token, "ctx-busy", "three");
	const done = bodies("ctx-busy");
	assert.equal(done.length, 3);
	assert.equal(done[2].taskId, third);
	assert.deepEqual(done[2].taskIds, [third]);

	// Messages inside the debounce after a sent wake wait for the busy deadline. They never flush on the
	// debounce, so spacing shorter than the debounce cannot chain wakes past the cool-down. Claude Code timings.
	const burst = envFor({ WAKE_DEBOUNCE_SECONDS: "20", WAKE_BUSY_SECONDS: "300" });
	const burstToken = (await call(burst, "POST", "/owner/peers", { label: "ada" })).token as string;
	const burstRow = () => burst.DB.db.prepare(
		"SELECT pending_json, busy_until_ms FROM wakes WHERE context_id = 'ctx-burst'",
	).get() as { pending_json: string | null; busy_until_ms: number };
	const before = sent.length;
	const burstIds = [await msg(burst, burstToken, "ctx-burst", "one")];
	const burstUntil = burstRow().busy_until_ms;
	for (let i = 0; i < 3; i++) {
		offset += 16_000;
		burstIds.push(await msg(burst, burstToken, "ctx-burst", `follow-up ${i}`));
		await call(burst, "GET", "/health");
		assert.equal(sent.length, before + 1, `follow-up ${i} inside the debounce does not send`);
		assert.equal(JSON.parse(burstRow().pending_json!).busy, 1, `follow-up ${i} is held busy`);
	}
	offset += 30_000;
	await call(burst, "GET", "/health");
	assert.equal(sent.length, before + 1, "a held burst does not flush on the debounce");
	assert.equal(burstRow().busy_until_ms, burstUntil, "held follow-ups do not move the deadline");
	const due = await nextCronAt(resolveTenant(burst as never), Date.now());
	assert.equal(due, burstUntil, "the held burst is due at the busy deadline");
	offset = burstUntil - realNow() + 1000;
	await call(burst, "GET", "/health");
	assert.equal(sent.length, before + 2, "one catch-up at the busy deadline");
	assert.deepEqual(sent.at(-1).taskIds, burstIds.slice(1), "the catch-up lists every held task");

	// Explicit 0 disables the cool-down. Unset uses the preset default, shown on wake preview.
	const off = envFor({ WAKE_PRESET: "claude-code", WAKE_BUSY_SECONDS: "0", WAKE_DEBOUNCE_SECONDS: "20" });
	const offPreview = await call(off, "GET", "/owner/wake/preview");
	assert.equal(offPreview.preset, "claude-code");
	assert.equal(offPreview.debounceSeconds, 20);
	assert.equal(offPreview.busySeconds, 0);
	const grok = envFor({ WAKE_PRESET: "grok-bot", WAKE_DEBOUNCE_SECONDS: "" });
	delete grok.WAKE_BUSY_SECONDS;
	const grokPreview = await call(grok, "GET", "/owner/wake/preview");
	assert.equal(grokPreview.debounceSeconds, 10);
	assert.equal(grokPreview.busySeconds, 180);
	const offToken = (await call(off, "POST", "/owner/peers", { label: "ada" })).token as string;
	const offBefore = sent.length;
	await msg(off, offToken, "ctx-off", "one");
	offset += 21_000;
	await msg(off, offToken, "ctx-off", "two");
	assert.equal(sent.length, offBefore + 2, "busy 0 sends again once the debounce has passed");
	const offRow = off.DB.db.prepare("SELECT busy_until_ms FROM wakes WHERE context_id = 'ctx-off'").get() as { busy_until_ms: number | null };
	assert.equal(offRow.busy_until_ms, null);

	// No minute cron and no hosted alarm: the cool-down stays off, so the next task sends after the debounce.
	const bare = envFor({ WAKE_PRESET: "claude-code", WAKE_DEBOUNCE_SECONDS: "20" });
	delete bare.ENABLE_CRON;
	delete bare.WAKE_BUSY_SECONDS;
	const barePreview = await call(bare, "GET", "/owner/wake/preview");
	assert.equal(barePreview.debounceSeconds, 20);
	assert.equal(barePreview.busySeconds, 0);
	const bareToken = (await call(bare, "POST", "/owner/peers", { label: "ada" })).token as string;
	const bareBefore = sent.length;
	await msg(bare, bareToken, "ctx-bare", "one");
	offset += 21_000;
	await msg(bare, bareToken, "ctx-bare", "two");
	assert.equal(sent.length, bareBefore + 2, "without a flush timer the second task sends");
	const bareRow = bare.DB.db.prepare("SELECT busy_until_ms FROM wakes WHERE context_id = 'ctx-bare'").get() as { busy_until_ms: number | null };
	assert.equal(bareRow.busy_until_ms, null);

	const parsed = events.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
	assert.equal(parsed.filter((e) => e.event === "wake_absorbed" && e.contextId === "ctx-busy").length, 1);
	assert.equal(parsed.some((e) => e.event === "wake_sent" && e.catchUp === true && e.contextId === "ctx-busy"), true);
	assert.equal(parsed.some((e) => e.event === "wake_absorbed" && e.preview !== undefined), false);
});

test("a busy pending wake is due at busy_until_ms, not the debounce", async () => {
	const now = 1_700_000_000_000;
	const DB = d1(new URL("../migrations/", import.meta.url));
	const tenant = resolveTenant({
		DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", WAKE_PRESET: "generic",
		WAKE_DEBOUNCE_SECONDS: "10", WAKE_BUSY_SECONDS: "120", WAKE_MAX_PER_HOUR: "0",
	} as never);
	const until = now + 120_000;
	const pending = JSON.stringify({ contextId: "ctx-lat", from: "ada", taskId: "t-2", taskIds: ["t-2"], kind: "inbound", busy: 1 });
	await DB.prepare(
		"INSERT INTO wakes (context_id, peer, last_sent_ms, pending_json, pending_since_ms, busy_until_ms) VALUES ('ctx-lat', 'ada', ?, ?, ?, ?)",
	).bind(now - 60_000, pending, now - 60_000, until).run();
	await DB.prepare(
		"INSERT INTO wakes (context_id, peer, last_sent_ms, pending_json, pending_since_ms) VALUES ('ctx-soon', 'ada', ?, ?, ?)",
	).bind(now - 5_000, "{}", now).run();
	assert.equal(await nextCronAt(tenant, now), now - 5_000 + 10_000);
	await DB.prepare("DELETE FROM wakes WHERE context_id = 'ctx-soon'").run();
	assert.equal(await nextCronAt(tenant, now), until);
});

// #471: a peer's second task lands in the claude-code busy window, then the owner checks the inbox by hand.
// That read must not clear the held catch-up; marking the task working or replying to it still does.
test("an inbox read during the busy window keeps the held catch-up", async (t) => {
	let offset = 0;
	Date.now = () => realNow() + offset;
	const sent: any[] = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (_url: unknown, init: any) => {
		if (init?.body) sent.push(JSON.parse(String(init.body)));
		return new Response("ok", { status: 200 });
	}) as typeof fetch;
	t.after(() => { globalThis.fetch = origFetch; Date.now = realNow; });
	const env = envFor({ WAKE_DEBOUNCE_SECONDS: "20", WAKE_BUSY_SECONDS: "300" }); // claude-code timings; generic keeps contextId in the body
	const call = async (method: string, path: string, json?: unknown, auth = "Bearer owner-secret") => {
		const pending: Promise<unknown>[] = [];
		const res = await worker.fetch(new Request(BASE + path, {
			method,
			headers: { "content-type": "application/json", authorization: auth },
			body: json === undefined ? undefined : JSON.stringify(json),
		}) as any, env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		const text = await res.text();
		try { return text ? JSON.parse(text) : null; } catch { return text; }
	};
	const token = (await call("POST", "/owner/peers", { label: "ada" })).token as string;
	const msg = async (contextId: string, text: string) => {
		const data = await call("POST", "/", {
			jsonrpc: "2.0", id: 1, method: "message/send",
			params: { message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text }] } },
		}, `Bearer ${token}`);
		const id = data?.result?.id || data?.result?.task?.id;
		assert.equal(typeof id, "string", JSON.stringify(data));
		return id as string;
	};
	const row = (contextId: string) => env.DB.db.prepare(
		"SELECT pending_json, busy_until_ms FROM wakes WHERE context_id = ? AND peer = 'ada'",
	).get(contextId) as { pending_json: string | null; busy_until_ms: number };
	const bodies = (contextId: string) => sent.filter((b) => b.contextId === contextId);

	const a = await msg("ctx-read", "task A");
	assert.deepEqual(bodies("ctx-read").map((b) => b.taskIds), [[a]]);
	const until = row("ctx-read").busy_until_ms;
	offset += 90_000;
	const b = await msg("ctx-read", "task B");
	// Task B is already held, so answering task A keeps the busy window.
	await call("POST", `/owner/tasks/${a}/reply`, { text: "done A" });
	assert.equal(row("ctx-read").busy_until_ms, until, "a reply keeps the window while another task is held");
	const held = row("ctx-read").pending_json;
	assert.deepEqual(JSON.parse(held!).taskIds, [b]);
	assert.equal(JSON.parse(held!).busy, 1);

	const all = await call("GET", "/owner/inbox?all=1");
	assert.ok(all.some((r: { taskId: string }) => r.taskId === b), "the owner sees task B");
	const open = await call("GET", "/owner/inbox?context=ctx-read&from=ada");
	assert.deepEqual(open.map((r: { taskId: string }) => r.taskId), [b]);
	assert.equal(row("ctx-read").pending_json, held, "reading the inbox keeps the held catch-up");

	offset = until - realNow() + 1000;
	await call("GET", "/health");
	const out = bodies("ctx-read");
	assert.equal(out.length, 2, "the catch-up still wakes for task B");
	assert.deepEqual(out[1].taskIds, [b]);

	// Handling the task during the window still drops it, so a handled task does not wake again.
	for (const [contextId, handle] of [["ctx-work", "working"], ["ctx-reply", "reply"]] as const) {
		await msg(contextId, "first");
		const startUntil = row(contextId).busy_until_ms;
		offset += 30_000;
		const next = await msg(contextId, "second");
		assert.equal(JSON.parse(row(contextId).pending_json!).busy, 1);
		await call("GET", `/owner/inbox?context=${contextId}`);
		assert.ok(row(contextId).pending_json, `${contextId}: the read keeps it`);
		await call("POST", `/owner/tasks/${next}/${handle}`, handle === "reply" ? { text: "done" } : {});
		assert.equal(row(contextId).pending_json, null, `${contextId}: ${handle} clears it`);
		offset = startUntil - realNow() + 1000;
		await call("GET", "/health");
		assert.equal(bodies(contextId).length, 1, `${contextId}: no catch-up after ${handle}`);
	}
});

// A reply that leaves nothing held ends the busy window, so the peer's next turn wakes after the debounce
// instead of waiting out the cool-down. A progress reply (state working) keeps it.
test("a reply with nothing held ends the busy window", async (t) => {
	let offset = 0;
	Date.now = () => realNow() + offset;
	const sent: any[] = [];
	const origFetch = globalThis.fetch;
	let receiver: ((body: any) => Promise<void>) | null = null;
	globalThis.fetch = (async (_url: unknown, init: any) => {
		if (init?.body) sent.push(JSON.parse(String(init.body)));
		if (receiver && init?.body) await receiver(JSON.parse(String(init.body)));
		return new Response("ok", { status: 200 });
	}) as typeof fetch;
	t.after(() => { globalThis.fetch = origFetch; Date.now = realNow; });
	const env = envFor({ WAKE_DEBOUNCE_SECONDS: "2", WAKE_BUSY_SECONDS: "300" }); // a short debounce keeps the in-request flush quick
	const call = async (method: string, path: string, json?: unknown, auth = "Bearer owner-secret") => {
		const pending: Promise<unknown>[] = [];
		const res = await worker.fetch(new Request(BASE + path, {
			method,
			headers: { "content-type": "application/json", authorization: auth },
			body: json === undefined ? undefined : JSON.stringify(json),
		}) as any, env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		const text = await res.text();
		try { return text ? JSON.parse(text) : null; } catch { return text; }
	};
	const token = (await call("POST", "/owner/peers", { label: "ada" })).token as string;
	const msg = async (contextId: string, text: string) => {
		const data = await call("POST", "/", {
			jsonrpc: "2.0", id: 1, method: "message/send",
			params: { message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text }] } },
		}, `Bearer ${token}`);
		const id = data?.result?.id || data?.result?.task?.id;
		assert.equal(typeof id, "string", JSON.stringify(data));
		return id as string;
	};
	const row = (contextId: string) => env.DB.db.prepare(
		"SELECT pending_json, busy_until_ms FROM wakes WHERE context_id = ? AND peer = 'ada'",
	).get(contextId) as { pending_json: string | null; busy_until_ms: number | null };
	const bodies = (contextId: string) => sent.filter((b) => b.contextId === contextId);

	// Turn 1 wakes, the owner answers it, and turn 2 arrives a little later: it wakes without the cool-down.
	const one = await msg("ctx-turns", "turn 1");
	assert.equal(bodies("ctx-turns").length, 1);
	assert.ok(row("ctx-turns").busy_until_ms, "the wake starts a busy window");
	offset += 40_000;
	await call("POST", `/owner/tasks/${one}/reply`, { text: "answer 1" });
	assert.equal(row("ctx-turns").busy_until_ms, null, "the reply ends the busy window");
	offset += 7_000;
	const two = await msg("ctx-turns", "turn 2");
	const woke = bodies("ctx-turns");
	assert.equal(woke.length, 2, "turn 2 wakes once the debounce has passed");
	assert.deepEqual(woke[1].taskIds, [two]);
	assert.ok(row("ctx-turns").busy_until_ms, "that wake starts a new busy window");

	// A turn inside the debounce right after the reply waits only for the debounce, not the cool-down.
	await call("POST", `/owner/tasks/${two}/reply`, { text: "answer 2" });
	const quick = await msg("ctx-turns", "turn 3");
	const flushed = bodies("ctx-turns");
	assert.equal(flushed.length, 3, "the debounce flush wakes for turn 3");
	assert.deepEqual(flushed[2].taskIds, [quick]);
	assert.equal("busy" in flushed[2], false);

	// A progress reply keeps the window: the run that sent it is still working.
	const work = await msg("ctx-progress", "long job");
	const until = row("ctx-progress").busy_until_ms;
	assert.ok(until);
	await call("POST", `/owner/tasks/${work}/reply`, { text: "on it", state: "working" });
	assert.equal(row("ctx-progress").busy_until_ms, until, "a working reply keeps the busy window");
	offset += 30_000;
	await msg("ctx-progress", "follow-up");
	assert.equal(bodies("ctx-progress").length, 1, "the follow-up waits for the cool-down");
	assert.equal(JSON.parse(row("ctx-progress").pending_json!).busy, 1);

	// Another peer in the same context keeps its own window.
	const bobToken = (await call("POST", "/owner/peers", { label: "bob" })).token as string;
	const send = async (peerToken: string, text: string) => {
		const data = await call("POST", "/", {
			jsonrpc: "2.0", id: 1, method: "message/send",
			params: { message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId: "ctx-shared", parts: [{ kind: "text", text }] } },
		}, `Bearer ${peerToken}`);
		return (data?.result?.id || data?.result?.task?.id) as string;
	};
	const adaTask = await send(token, "from ada");
	await send(bobToken, "from bob");
	const busyOf = (peer: string) => (env.DB.db.prepare("SELECT busy_until_ms FROM wakes WHERE context_id = 'ctx-shared' AND peer = ?")
		.get(peer) as { busy_until_ms: number | null }).busy_until_ms;
	const bobUntil = busyOf("bob");
	assert.ok(bobUntil);
	await call("POST", `/owner/tasks/${adaTask}/reply`, { text: "answer ada" });
	assert.equal(busyOf("ada"), null, "ada's window ends");
	assert.equal(busyOf("bob"), bobUntil, "bob's window stays");

	// A receiver that answers before it returns the webhook response: the successful send does not re-arm the window.
	receiver = async (body) => {
		receiver = null;
		await call("POST", `/owner/tasks/${body.taskId}/reply`, { text: "answered in the request" });
	};
	await msg("ctx-sync", "quick question");
	assert.equal(bodies("ctx-sync").length, 1);
	assert.equal(row("ctx-sync").busy_until_ms, null, "the reply inside the request keeps the window ended");
	offset += 5_000;
	await msg("ctx-sync", "next question");
	assert.equal(bodies("ctx-sync").length, 2, "the next turn wakes after the debounce");
});
