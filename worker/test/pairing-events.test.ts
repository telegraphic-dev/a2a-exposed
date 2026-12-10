// Pairing events: signature, retry, payload, and the hosted tenant path.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { dispatch } from "../src/index.ts";
import { hostedTenantContext, type WorkerBindings } from "../src/tenancy.ts";
import { postPairingEvent, type PairingEvent } from "../src/pairing-events.ts";
import { wakeNet } from "../src/wake-target.ts";
import { openWakeSecrets, sealWakeSecrets, WAKE_SECRET_KEYS } from "../src/wake-secrets.ts";
import { EVENT_REPLAY_WINDOW_S, verifyEventSignature } from "../../control/src/tenants/events.ts";
import { d1 } from "./d1.ts";
import { dohAnswer } from "./doh.ts";

const BASE = "https://agent.example.com";
const EVENT_URL = "https://example.com/api/agent-events";
const SECRET = "event-secret";

function sample(over: Partial<PairingEvent> = {}): PairingEvent {
	return {
		type: "pairing_requested", agent: "agent.example.com", requestId: "abc", code: "WDJB-4827",
		name: "Barry Bot", alias: "barry", ip: "198.51.100.7", country: "DE",
		createdAt: "2026-10-16T14:00:00.000Z", expiresAt: "2026-10-16T15:00:00.000Z", pending: 1, ...over,
	};
}

test("verifyEventSignature accepts the posted bytes and rejects a replay, a tampered body, and a wrong secret", async () => {
	const now = Date.UTC(2026, 9, 16, 14, 0, 0);
	const seen: { body: string; headers: Headers }[] = [];
	await postPairingEvent({ url: EVENT_URL, secret: SECRET }, sample(), {
		now,
		fetchImpl: (async (url: string, init: RequestInit) => {
			seen.push({ body: String(init.body), headers: new Headers(init.headers) });
			assert.equal(url, EVENT_URL);
			assert.equal(init.redirect, "manual");
			return new Response("ok");
		}) as typeof fetch,
	});
	assert.equal(seen.length, 1);
	const { body, headers } = seen[0];
	const parsed = JSON.parse(body);
	assert.equal(parsed.type, "pairing_requested");
	assert.equal(parsed.pending, 1);
	assert.equal("decision" in parsed, false);
	assert.equal(await verifyEventSignature(body, headers, SECRET, now), true);
	assert.equal(await verifyEventSignature(body, headers, SECRET, now + EVENT_REPLAY_WINDOW_S * 1000), true);
	assert.equal(await verifyEventSignature(body, headers, SECRET, now + (EVENT_REPLAY_WINDOW_S + 1) * 1000), false);
	assert.equal(await verifyEventSignature(body + " ", headers, SECRET, now), false);
	assert.equal(await verifyEventSignature(body, headers, "other-secret", now), false);
	const shifted = new Headers(headers);
	shifted.set("x-a2a-timestamp", String(Math.floor(now / 1000) + 1));
	assert.equal(await verifyEventSignature(body, shifted, SECRET, now), false);

	const decided = sample({ type: "pairing_decided", decision: "approved", pending: 0 });
	let decidedBody = "";
	await postPairingEvent({ url: EVENT_URL, secret: SECRET }, decided, {
		now,
		fetchImpl: (async (_url: string, init: RequestInit) => {
			decidedBody = String(init.body);
			return new Response("ok");
		}) as typeof fetch,
	});
	assert.equal(JSON.parse(decidedBody).decision, "approved");
});

test("a timeout is retried once and a failed post stays inside the function", async () => {
	let calls = 0;
	await postPairingEvent({ url: EVENT_URL, secret: SECRET }, sample(), {
		timeoutMs: 30,
		fetchImpl: (async (_url: string, init: RequestInit) => {
			calls++;
			if (calls === 1) {
				await new Promise((_resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("the attempt was not aborted")), 1000);
					init.signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
					});
				});
			}
			return new Response("ok");
		}) as typeof fetch,
	});
	assert.equal(calls, 2);

	let failed = 0;
	await postPairingEvent({ url: EVENT_URL, secret: SECRET }, sample(), {
		timeoutMs: 30,
		fetchImpl: (async () => {
			failed++;
			return new Response("no", { status: 503 });
		}) as typeof fetch,
	});
	assert.equal(failed, 2);

	await assert.doesNotReject(postPairingEvent({ url: EVENT_URL, secret: SECRET }, sample(), {
		timeoutMs: 30,
		fetchImpl: (async () => { throw new Error("network down"); }) as typeof fetch,
	}));
});

function env(over: Record<string, string> = {}) {
	const DB = d1(new URL("../migrations/", import.meta.url));
	return { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", AGENT_NAME: "Test Inbox", ...over };
}

async function start(bindings: Record<string, string>, fetchImpl: typeof fetch) {
	const pending: Promise<unknown>[] = [];
	const bindingsEnv = env(bindings);
	// Durable Object storage applies migrations on the first query. Run that query before the timed request
	// so the race covers the pairing response.
	await bindingsEnv.DB.prepare("SELECT 1").first();
	const previous = globalThis.fetch;
	globalThis.fetch = fetchImpl;
	const req = new Request(BASE + "/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.7" },
		body: new URLSearchParams({ client_name: "Barry Bot", client_id: "barry", agent_card_url: "https://barry.example.org/card" }).toString(),
	});
	(req as { cf?: unknown }).cf = { country: "DE" };
	const response = worker.fetch(req, bindingsEnv as WorkerBindings, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as ExecutionContext);
	return {
		response, pending, restore: () => { globalThis.fetch = previous; },
	};
}

test("the response returns before the event post, and the payload carries the open count", async (t) => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let body = "";
	let headers = new Headers();
	let started = false;
	const run = await start({ EVENT_URL, EVENT_SECRET: SECRET }, (async (url: string, init: RequestInit) => {
		if (String(url) !== EVENT_URL) return new Response("ok");
		started = true;
		body = String(init?.body);
		headers = new Headers(init?.headers);
		await gate;
		return new Response("ok");
	}) as typeof fetch);
	t.after(async () => {
		release();
		await run.response.catch(() => {});
		await Promise.allSettled(run.pending);
		run.restore();
	});
	const res = await Promise.race([
		run.response,
		new Promise<Response>((_resolve, reject) => setTimeout(() => reject(new Error("the pairing response waited for the event post")), 500)),
	]);
	assert.equal(started, false);
	assert.equal(res.status, 200);
	const data = await res.json() as { user_code: string };
	const deadline = Date.now() + 2000;
	while (!started && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(started, true);
	release();
	await Promise.all(run.pending);
	const event = JSON.parse(body);
	assert.equal(event.type, "pairing_requested");
	assert.equal(event.agent, "agent.example.com");
	assert.equal(event.code, data.user_code);
	assert.equal(event.name, "Barry Bot");
	assert.equal(event.alias, "barry");
	assert.equal(event.ip, "198.51.100.7");
	assert.equal(event.country, "DE");
	assert.equal(event.pending, 1);
	assert.match(event.requestId, /^[0-9a-f]{64}$/);
	assert.equal(await verifyEventSignature(body, headers, SECRET), true);

	const quiet: string[] = [];
	const off = await start({}, (async (url: string) => {
		quiet.push(String(url));
		return new Response("ok");
	}) as typeof fetch);
	assert.equal((await off.response).status, 200);
	await Promise.all(off.pending);
	off.restore();
	assert.equal(quiet.some((url) => url === EVENT_URL), false);
});

test("a hosted tenant posts with the control plane's EVENT_URL and EVENT_SECRET", async (t) => {
	const DB = d1(new URL("../migrations/", import.meta.url));
	await DB.prepare("SELECT 1").first();
	const sealed = await sealWakeSecrets("platform-secret", "ten_north", { EVENT_SECRET: SECRET });
	assert.ok(sealed);
	assert.equal(sealed.includes(SECRET), false);
	const opened = await openWakeSecrets("platform-secret", "ten_north", sealed);
	const config: Record<string, string> = { EVENT_URL, EVENT_SECRET: "plaintext-copy" };
	for (const name of WAKE_SECRET_KEYS) {
		const value = opened?.[name];
		if (value) config[name] = value;
		else delete config[name];
	}
	let bindingCalls = 0;
	const ctx = hostedTenantContext({
		DB,
		TENANCY: "host",
		FEEDBACK_URL: "https://example.com",
		CONTROL_SERVICE: { async fetch() { bindingCalls++; return new Response(null, { status: 204 }); } },
		EVENT_URL: "https://platform.example/other",
		EVENT_SECRET: "platform",
	} as WorkerBindings, {
		id: "ten_north", db: DB, publicUrl: "https://northwind.example.com",
		config,
	});
	assert.equal(ctx.mode, "host");
	assert.equal(ctx.EVENT_URL, EVENT_URL);
	assert.equal(ctx.EVENT_SECRET, SECRET);
	// Hosted EVENT_URL egress is address-checked: DNS answers a public address, then the pinned transport posts.
	const posts: { body: string; headers: Headers }[] = [];
	const directCalls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const dns = dohAnswer(request, { "example.com": "93.184.216.34" });
		if (dns) return dns;
		directCalls.push(request.url);
		return new Response("ok");
	});
	const prevDeliver = wakeNet.deliver;
	wakeNet.deliver = async (url, init) => {
		if (url === EVENT_URL) posts.push({ body: String(init.body), headers: new Headers(init.headers) });
		return new Response("ok");
	};
	t.after(() => { wakeNet.deliver = prevDeliver; });
	const pending: Promise<unknown>[] = [];
	const req = new Request("https://northwind.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9" },
		body: new URLSearchParams({ client_name: "Claude", client_id: "claude" }).toString(),
	});
	(req as { cf?: unknown }).cf = { country: "US" };
	const res = await dispatch(req, ctx, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as ExecutionContext);
	await Promise.all(pending);
	assert.equal(res.status, 200);
	assert.equal(bindingCalls, 0, "other paths must stay on the configured webhook");
	assert.deepEqual(directCalls, [], "a hosted EVENT_URL is never fetched without the address check");
	assert.equal(posts.length, 1);
	const event = JSON.parse(posts[0].body);
	assert.equal(event.agent, "northwind.example.com");
	assert.equal(event.name, "Claude");
	assert.equal(event.alias, "claude");
	assert.equal(event.country, "US");
	assert.equal(event.pending, 1);
	assert.equal(await verifyEventSignature(posts[0].body, posts[0].headers, SECRET), true);

	const plain = hostedTenantContext({ DB, TENANCY: "host", EVENT_URL, EVENT_SECRET: SECRET } as WorkerBindings, {
		id: "ten_plain", db: DB, publicUrl: "https://plain.example.com",
	});
	assert.equal(plain.EVENT_URL, undefined);
	assert.equal(plain.EVENT_SECRET, undefined);
});

test("hosted pairing sends the signed event through the platform binding and retries there", async (t) => {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const platform = "https://example.com";
	const target = platform + "/api/pairing-events";
	const posts: Request[] = [];
	const outside: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
		outside.push(String(url));
		return new Response(null, { status: 503 });
	});
	const ctx = hostedTenantContext({
		DB,
		TENANCY: "host",
		FEEDBACK_URL: platform,
		CONTROL_SERVICE: {
			async fetch(url, init) {
				posts.push(new Request(url, init));
				return new Response(null, { status: posts.length === 1 ? 503 : 204 });
			},
		},
	}, {
		id: "ten_north", db: DB, publicUrl: BASE, config: { EVENT_URL: target, EVENT_SECRET: SECRET },
	});
	const pending: Promise<unknown>[] = [];
	const res = await dispatch(new Request(BASE + "/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ client_name: "Test client", client_id: "test-client" }),
	}), ctx, { waitUntil: (promise) => pending.push(promise), passThroughOnException() {} });
	assert.equal(res.status, 200);
	await Promise.all(pending);
	assert.equal(posts.length, 2);
	assert.deepEqual(outside, []);
	for (const post of posts) {
		assert.equal(post.url, target);
		assert.equal(post.method, "POST");
		assert.equal(post.redirect, "manual");
		const body = await post.text();
		assert.equal(JSON.parse(body).pending, 1);
		assert.equal(await verifyEventSignature(body, post.headers, SECRET), true);
	}
});

test("approve posts pairing_decided with the remaining open count", async () => {
	const bindings = env({ EVENT_URL, EVENT_SECRET: SECRET });
	const posts: { body: string }[] = [];
	const previous = globalThis.fetch;
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		if (String(url) === EVENT_URL) posts.push({ body: String(init.body) });
		return new Response("ok");
	}) as typeof fetch;
	const pending: Promise<unknown>[] = [];
	const ectx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as ExecutionContext;
	const call = async (method: string, path: string, body?: string, headers: Record<string, string> = {}) => {
		const res = await worker.fetch(new Request(BASE + path, { method, headers, body }), bindings as WorkerBindings, ectx);
		await Promise.all(pending.splice(0));
		return res;
	};
	const started = await call("POST", "/oauth/device_authorization", new URLSearchParams({ client_name: "Barry Bot", client_id: "barry" }).toString(), {
		"content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.7",
	});
	const first = await started.json() as { user_code: string };
	const secondRes = await call("POST", "/oauth/device_authorization", new URLSearchParams({ client_name: "Other", client_id: "other" }).toString(), {
		"content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.8",
	});
	assert.equal(secondRes.status, 200);
	const denied = await call("POST", `/owner/pairing/${first.user_code}/deny`, "{}", { authorization: "Bearer owner-secret", "content-type": "application/json" });
	globalThis.fetch = previous;
	assert.equal(denied.status, 200);
	const decided = posts.map((post) => JSON.parse(post.body)).filter((event) => event.type === "pairing_decided");
	assert.equal(decided.length, 1);
	assert.equal(decided[0].decision, "denied");
	assert.equal(decided[0].code, first.user_code);
	assert.equal(decided[0].pending, 1);
	assert.equal(decided[0].name, "Barry Bot");
});

test("WAKE_TARGET_POLICY=public-https pins hosted UPSTREAM_URL and non-binding EVENT_URL and blocks private DNS answers", async (t) => {
	const DB = d1(new URL("../migrations/", import.meta.url));
	await DB.prepare("SELECT 1").first();
	const directCalls: string[] = [];
	const pinnedCalls: { url: string; ip: string }[] = [];
	const prevDeliver = wakeNet.deliver;
	wakeNet.deliver = async (url, _init, target) => {
		pinnedCalls.push({ url, ip: target.ip });
		if (url.endsWith("/.well-known/agent-card.json")) return new Response(JSON.stringify({ name: "Public Upstream", supportedInterfaces: [{ url: "https://public-target.example.net/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] }), { status: 200, headers: { "content-type": "application/json" } });
		if (url.endsWith("/a2a")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", error: { code: -32601, message: "method not found" } }), { status: 200, headers: { "content-type": "application/json" } });
		return new Response("ok", { status: 200 });
	};
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
			const u = new URL(url);
			const name = u.searchParams.get("name") || "";
			const type = u.searchParams.get("type") || "A";
			if (type === "AAAA") return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200, headers: { "content-type": "application/dns-json" } });
			if (name === "private-target.example.net") return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1" }] }), { status: 200, headers: { "content-type": "application/dns-json" } });
			if (name === "public-target.example.net") return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), { status: 200, headers: { "content-type": "application/dns-json" } });
			return new Response(JSON.stringify({ Status: 3, Answer: [] }), { status: 200, headers: { "content-type": "application/dns-json" } });
		}
		directCalls.push(url);
		return new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result: {} }), { status: 200, headers: { "content-type": "application/json" } });
	});
	t.after(() => { wakeNet.deliver = prevDeliver; });

	const ownerHash = "0".repeat(64);
	// Use a real hash for owner token so /owner/facade/verify authorizes.
	const ownerToken = "a2aot_policy_test_owner";
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ownerToken));
	const realHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	void ownerHash;

	const privateCtx = hostedTenantContext({
		DB, TENANCY: "host", WAKE_TARGET_POLICY: "public-https",
	} as WorkerBindings, {
		id: "ten_ssrf", db: DB, publicUrl: "https://ssrf.example.com", ownerTokenHash: realHash,
		config: {
			UPSTREAM_URL: "https://private-target.example.net/a2a",
			EVENT_URL: "https://private-target.example.net/hook",
			EVENT_SECRET: SECRET,
		},
	});
	const pending: Promise<unknown>[] = [];
	const ectx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as ExecutionContext;

	// Pairing event to DNS-rebinding private IP must be refused, never fetched directly.
	const pairRes = await dispatch(new Request("https://ssrf.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.11" },
		body: new URLSearchParams({ client_name: "Peer", client_id: "peer" }),
	}), privateCtx, ectx);
	assert.equal(pairRes.status, 200);
	await Promise.all(pending.splice(0));
	assert.deepEqual(directCalls, [], "EVENT_URL must not bypass WAKE_TARGET_POLICY=public-https via direct fetch");
	assert.deepEqual(pinnedCalls, [], "EVENT_URL resolving to 127.0.0.1 must be refused before delivery");

	// Upstream verify / card fetch to DNS-rebinding private IP must be refused, never fetched directly.
	const verifyRes = await dispatch(new Request("https://ssrf.example.com/owner/facade/verify", {
		method: "POST",
		headers: { authorization: `Bearer ${ownerToken}` },
	}), privateCtx, ectx);
	assert.equal(verifyRes.status, 200);
	const verifyBody = await verifyRes.json() as { ok: boolean; detail?: string };
	assert.equal(verifyBody.ok, false);
	assert.deepEqual(directCalls, [], "UPSTREAM_URL must not bypass WAKE_TARGET_POLICY=public-https via direct fetch");
	assert.deepEqual(pinnedCalls, [], "UPSTREAM_URL resolving to 127.0.0.1 must be refused before delivery");

	// Public-IP targets succeed through the pinned transport without falling back to direct fetch.
	const publicCtx = hostedTenantContext({
		DB, TENANCY: "host", WAKE_TARGET_POLICY: "public-https",
	} as WorkerBindings, {
		id: "ten_pub", db: DB, publicUrl: "https://pub.example.com", ownerTokenHash: realHash,
		config: {
			UPSTREAM_URL: "https://public-target.example.net/a2a",
			EVENT_URL: "https://public-target.example.net/hook",
			EVENT_SECRET: SECRET,
		},
	});
	const okVerify = await dispatch(new Request("https://pub.example.com/owner/facade/verify", {
		method: "POST",
		headers: { authorization: `Bearer ${ownerToken}` },
	}), publicCtx, ectx);
	assert.equal(okVerify.status, 200);
	const okBody = await okVerify.json() as { ok: boolean };
	assert.equal(okBody.ok, true);
	assert.deepEqual(directCalls, []);
	assert.ok(pinnedCalls.some((c) => c.url === "https://public-target.example.net/a2a" && c.ip === "93.184.216.34"));
});
