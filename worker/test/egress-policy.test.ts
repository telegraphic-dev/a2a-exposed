// Outbound egress for tenant-supplied URLs. Hosted tenants always go through the public-https check (pinned DNS,
// private and metadata answers refused) for UPSTREAM_URL, UPSTREAM_CARD_URL, EVENT_URL and WAKE_WEBHOOK_URL,
// whatever WAKE_TARGET_POLICY says. Self-hosted façade traffic keeps the platform fetch. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { dispatch } from "../src/index.ts";
import { hostedTenantContext, type WorkerBindings } from "../src/tenancy.ts";
import { wakeNet, type WakeConnect } from "../src/wake-target.ts";
import { d1 } from "./d1.ts";

const REFUSAL = "proxy request failed, cannot connect to the specified address";
const OWNER = "a2aot_egress_policy_owner";
const ownerHash = async () => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(OWNER)))].map((b) => b.toString(16).padStart(2, "0")).join("");

const ANSWERS: Record<string, string> = {
	"private-target.example.net": "127.0.0.1",
	"metadata-target.example.net": "169.254.169.254",
	"cf-upstream.example.net": "104.21.0.10",
};

/** DNS-over-HTTPS answers from ANSWERS; every other fetch is recorded as a direct (unchecked) call. */
function network(t: { mock: { method: Function }; after: (fn: () => void) => void }, direct: (url: string, init: RequestInit) => Response | Promise<Response>) {
	const directCalls: string[] = [];
	const dials: string[] = [];
	const edgeCalls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
			const u = new URL(url);
			const ip = ANSWERS[u.searchParams.get("name") || ""];
			if (u.searchParams.get("type") === "AAAA" || !ip) return Response.json({ Status: ip ? 0 : 3, Answer: [] });
			return Response.json({ Status: 0, Answer: [{ type: 1, data: ip }] });
		}
		directCalls.push(url);
		return direct(url, init);
	});
	const prev = { connect: wakeNet.connect, edge: wakeNet.edge, deliver: wakeNet.deliver };
	const connect: WakeConnect = (address) => { dials.push(address.hostname); throw new Error(REFUSAL); };
	wakeNet.connect = connect;
	wakeNet.deliver = null;
	t.after(() => Object.assign(wakeNet, prev));
	return { directCalls, dials, edgeCalls, setEdge(fn: (url: string, init: RequestInit) => Response | Promise<Response>) { wakeNet.edge = async (url, init) => { edgeCalls.push(url); return fn(url, init); }; } };
}

const ectxWith = (pending: Promise<unknown>[]) => ({ waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} }) as unknown as ExecutionContext;

test("hosted: private UPSTREAM_URL, EVENT_URL and WAKE_WEBHOOK_URL are refused without WAKE_TARGET_POLICY", async (t) => {
	const net = network(t, () => new Response("{}", { status: 200 }));
	const DB = d1(new URL("../migrations/", import.meta.url));
	const ctx = hostedTenantContext({ DB, TENANCY: "host" } as WorkerBindings, {
		id: "ten_egress_private", db: DB, publicUrl: "https://egress.example.com", ownerTokenHash: await ownerHash(),
		config: {
			UPSTREAM_URL: "https://private-target.example.net/a2a",
			EVENT_URL: "https://metadata-target.example.net/hook",
			EVENT_SECRET: "event-secret-0123456789abcdef0123456789",
			WAKE_WEBHOOK_URL: "https://private-target.example.net/wake",
		},
	});
	const pending: Promise<unknown>[] = [];
	const ectx = ectxWith(pending);
	const verify = await dispatch(new Request("https://egress.example.com/owner/facade/verify", { method: "POST", headers: { authorization: `Bearer ${OWNER}` } }), ctx, ectx);
	assert.equal(verify.status, 200);
	assert.equal((await verify.json() as { ok: boolean }).ok, false);
	const paired = await dispatch(new Request("https://egress.example.com/oauth/device_authorization", {
		method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.40" },
		body: new URLSearchParams({ client_name: "Peer", client_id: "peer" }),
	}), ctx, ectx);
	assert.equal(paired.status, 200);
	const wake = await dispatch(new Request("https://egress.example.com/owner/wake/test", { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: "{}" }), ctx, ectx);
	assert.match(String((await wake.json() as { info?: string }).info), /refused/);
	await Promise.allSettled(pending.splice(0));
	assert.deepEqual(net.directCalls, [], "no tenant URL is fetched without the address check");
	assert.deepEqual(net.dials, [], "a private answer is refused before any socket opens");
});

test("hosted: a 4 MiB façade response passes the checked transport", async (t) => {
	const net = network(t, () => new Response("unchecked", { status: 599 }));
	const big = "x".repeat(4 * 1048576);
	net.setEdge(async (url, init) => {
		if (url.endsWith("/.well-known/agent-card.json")) return Response.json({ name: "Up", supportedInterfaces: [{ url: "https://cf-upstream.example.net/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] });
		const rq = JSON.parse(String(init.body));
		return Response.json({ jsonrpc: "2.0", id: rq.id, result: { task: { id: "up-task-big", contextId: "up-ctx-big", status: { state: "TASK_STATE_COMPLETED" }, metadata: { pad: big } } } });
	});
	const DB = d1(new URL("../migrations/", import.meta.url));
	const ctx = hostedTenantContext({ DB, TENANCY: "host", EGRESS_CLOUDFLARE_EDGE: "1" } as WorkerBindings, {
		id: "ten_egress_big", db: DB, publicUrl: "https://bigegress.example.com", ownerTokenHash: await ownerHash(),
		config: { UPSTREAM_URL: "https://cf-upstream.example.net/a2a", PAIRING_APPROVAL: "human" },
	});
	const ectx = ectxWith([]);
	const issued = await dispatch(new Request("https://bigegress.example.com/owner/peers", { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify({ label: "big" }) }), ctx, ectx);
	const token = (await issued.json() as { token: string }).token;
	const res = await dispatch(new Request("https://bigegress.example.com/", {
		method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "a2a-version": "1.0", "cf-connecting-ip": "198.51.100.41" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m-big", role: "ROLE_USER", parts: [{ text: "hi" }] } } }),
	}), ctx, ectx);
	const text = await res.text();
	assert.equal(res.status, 200, text.slice(0, 300));
	assert.equal(JSON.parse(text).result.task.metadata.pad.length, big.length);
	assert.deepEqual(net.directCalls, []);
	assert.ok(net.dials.length >= 1 && net.edgeCalls.some((u) => u.endsWith("/a2a")), "pinned socket first, then the checked edge retry");
});

test("self-hosted: the façade keeps the platform fetch, even with WAKE_TARGET_POLICY=public-https and a Cloudflare address", async (t) => {
	const net = network(t, (url) => url.endsWith(".json")
		? Response.json({ name: "Up", supportedInterfaces: [{ url: "https://cf-upstream.example.net/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] })
		: Response.json({ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "method not found" } }));
	const DB = d1(new URL("../migrations/", import.meta.url));
	const env = { DB, PUBLIC_URL: "https://self.example.com", OWNER_TOKEN: OWNER, WAKE_TARGET_POLICY: "public-https", UPSTREAM_URL: "https://cf-upstream.example.net/a2a" };
	const res = await worker.fetch(new Request("https://self.example.com/owner/facade/verify", { method: "POST", headers: { authorization: `Bearer ${OWNER}` } }) as never, env as never, ectxWith([]) as never);
	assert.equal(res.status, 200);
	assert.equal((await res.json() as { ok: boolean }).ok, true);
	assert.ok(net.directCalls.includes("https://cf-upstream.example.net/a2a"), net.directCalls.join("\n"));
	assert.deepEqual(net.dials, []);
});
