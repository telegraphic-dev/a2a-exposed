import { sqlStatements } from "./sql-statements.ts";
// Hosted router and TenantStore, in workerd via Miniflare. Self-host behaviour is the node suite (and the
// gates-unset case below). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { VERSION } from "../src/version.ts";
import worker, { dispatch } from "../src/index.ts";
import { hostedTenantContext } from "../src/tenancy.ts";
import { sha256 } from "../src/a2a.ts";
import { pairingOwnershipProof } from "../src/pairing-ownership.ts";
import { sealWakeSecrets } from "../src/wake-secrets.ts";
import { d1 } from "./d1.ts";
import { dohAnswer } from "./doh.ts";

const require = createRequire(new URL("../package.json", import.meta.url));
const MIGRATIONS = new URL("../migrations/", import.meta.url);
const ectx = { waitUntil(_p: Promise<unknown>) {}, passThroughOnException() {} };

function bundleHosted(entry = "../src/hosted.ts"): Promise<string> {
	const { build } = require("esbuild") as typeof import("esbuild");
	return build({
		entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
		bundle: true,
		format: "esm",
		write: false,
		platform: "neutral", conditions: ["workerd", "worker", "browser"],
		external: ["cloudflare:*"],
		target: "es2022",
		logLevel: "silent",
		plugins: [{
			name: "sql-raw",
			setup(b) {
				b.onResolve({ filter: /\.sql\?raw$/ }, (args) => ({
					path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, "")),
					namespace: "sql-raw",
				}));
				b.onLoad({ filter: /.*/, namespace: "sql-raw" }, (args) => ({
					contents: `export default ${JSON.stringify(fs.readFileSync(args.path, "utf8"))};`,
					loader: "js",
				}));
			},
		}],
	}).then((built) => {
		const file = built.outputFiles?.[0];
		if (!file) throw new Error("hosted bundle was empty");
		return file.text;
	});
}

const SCRIPT = bundleHosted();
const CHECKED_EGRESS_SCRIPT = bundleHosted("./hosted-checked-egress-entry.ts");

async function start(opts: Record<string, unknown>, script: Promise<string> = SCRIPT) {
	const mf = new Miniflare(convertV4MiniflareOptions({
		name: "a2a",
		modules: true,
		script: await script,
		compatibilityDate: "2026-10-06",
		d1Databases: { DB: `db-${Math.random().toString(36).slice(2)}` },
		...opts,
	} as never));
	return mf;
}



async function migrateD1(mf: Miniflare) {
	const db = await mf.getD1Database("DB");
	for (const name of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) {
		const stmts = sqlStatements(fs.readFileSync(new URL(name, MIGRATIONS), "utf8"));
		if (stmts.length) await db.batch(stmts.map((q) => db.prepare(q)));
	}
}

async function text(res: Response): Promise<string> {
	return await res.text();
}

test("gates unset: the hosted entry matches the self-host handler, including TENANCY=host without TENANT_DO", async (t) => {
	const base = "https://agent.example.com";
	const nodeEnv = { DB: d1(MIGRATIONS), PUBLIC_URL: base, OWNER_TOKEN: "owner-secret" };
	const nodeHealth = await text(await worker.fetch(new Request(base + "/health"), nodeEnv as never, ectx as never));
	assert.deepEqual(JSON.parse(nodeHealth), { ok: true, version: VERSION, publicUrl: base, mode: "inbox", mcp: true });
	const nodeDenied = await text(await worker.fetch(new Request(base + "/", {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: {} }),
	}), nodeEnv as never, ectx as never));

	const plain = await start({ bindings: { PUBLIC_URL: base, OWNER_TOKEN: "owner-secret" }, durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } } });
	t.after(() => plain.dispose());
	await plain.ready;
	await migrateD1(plain);
	assert.equal(await text(await plain.dispatchFetch(base + "/health")), nodeHealth);
	assert.equal(await text(await plain.dispatchFetch(base + "/", {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: {} }),
	})), nodeDenied);
	const issued = await (await plain.dispatchFetch(base + "/owner/peers", {
		method: "POST", headers: { authorization: "Bearer owner-secret", "content-type": "application/json" },
		body: JSON.stringify({ label: "ada" }),
	})).json() as { token: string };
	assert.match(issued.token, /^a2aow_/);
	const peers = await (await plain.getD1Database("DB")).prepare("SELECT label FROM peers").all();
	assert.deepEqual(peers.results?.map((r) => (r as { label: string }).label), ["ada"]);
	assert.deepEqual(await plain.listDurableObjectIds("TenantStore"), [], "the flag is off, so the object is never addressed");

	// TENANCY=host but no TENANT_DO binding: still the self-host path. The class is registered unbound so the
	// script can load; the router only switches when the binding is present.
	const hostOnly = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-secret", PUBLIC_URL: base, OWNER_TOKEN: "owner-secret" },
		additionalUnboundDurableObjects: [{ className: "TenantStore", useSQLite: true }],
	});
	t.after(() => hostOnly.dispose());
	await hostOnly.ready;
	await migrateD1(hostOnly);
	assert.equal(await text(await hostOnly.dispatchFetch(base + "/health")), nodeHealth);
	const again = await (await hostOnly.dispatchFetch(base + "/owner/peers", {
		method: "POST", headers: { authorization: "Bearer owner-secret", "content-type": "application/json" },
		body: JSON.stringify({ label: "ada" }),
	})).json() as { token?: string; error?: string };
	assert.equal(again.error, undefined);
	assert.match(again.token ?? "", /^a2aow_/);
});

test("the hosted production context answers browser pairing and links the playground", async () => {
	const publicUrl = "https://agent.example.com";
	const ctx = hostedTenantContext({ TENANCY: "host", SITE_ENV: "production" } as never, {
		id: "production-fixture", db: d1(MIGRATIONS), publicUrl,
		config: { DISCOVERY_DOCS_ORIGIN: "https://playground.example.net" },
	});
	const headers = { origin: "https://playground.example.net", "access-control-request-method": "POST", "access-control-request-headers": "content-type,a2a-version" };
	const preflight = await dispatch(new Request(publicUrl + "/oauth/device_authorization", { method: "OPTIONS", headers }), ctx, ectx as never);
	assert.equal(preflight.status, 204);
	assert.ok(preflight.headers.get("access-control-allow-origin"));
	const landing = await dispatch(new Request(publicUrl, { headers: { accept: "text/html" } }), ctx, ectx as never);
	assert.equal(landing.status, 200);
	assert.match(await landing.text(), /https:\/\/playground\.example\.net\/playground\?to=https%3A%2F%2Fagent\.example\.com/);
	// The production docs origin is the default one; its agents link the playground there too.
	const defaultDocs = hostedTenantContext({ TENANCY: "host", SITE_ENV: "production" } as never, { id: "production-default-docs", db: d1(MIGRATIONS), publicUrl });
	const page = await (await dispatch(new Request(publicUrl, { headers: { accept: "text/html" } }), defaultDocs, ectx as never)).text();
	assert.match(page, /id="try-playground"[^\n]*href="https:\/\/a2a\.exposed\/playground\?to=https%3A%2F%2Fagent\.example\.com"/);
});

test("a hosted context without SITE_ENV keeps browser pairing and RPC same-origin", async () => {
	const publicUrl = "https://agent.example.com";
	for (const SITE_ENV of [undefined, "", "preview", "Production"]) {
		const ctx = hostedTenantContext({ TENANCY: "host", SITE_ENV } as never, {
			id: "unset-fixture", db: d1(MIGRATIONS), publicUrl,
			config: { DISCOVERY_DOCS_ORIGIN: "https://playground.example.net" },
		});
		const headers = { origin: "https://playground.example.net" };
		const preflight = await dispatch(new Request(publicUrl + "/oauth/device_authorization", { method: "OPTIONS", headers }), ctx, ectx as never);
		assert.notEqual(preflight.status, 204, String(SITE_ENV));
		assert.equal(preflight.headers.get("access-control-allow-origin"), null);
		const landing = await dispatch(new Request(publicUrl, { headers: { accept: "text/html" } }), ctx, ectx as never);
		assert.doesNotMatch(await landing.text(), /try-playground/);
	}
});

test("per-tenant SQLite: directory, config push, and isolation", async (t) => {
	const mf = await start({
		bindings: {
			TENANCY: "host",
			TENANT_DOMAIN: "example.com",
			TENANT_SECRETS_KEY: "platform-secret",
			OWNER_TOKEN: "platform-owner",
			DATA_REGION: "",
			SITE_ENV: "staging",
			DISCOVERY_DOCS_ORIGIN: "https://playground.example.net",
		},
		kvNamespaces: { TENANT_DIRECTORY: "tenants" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO") as DurableObjectNamespace & {
		jurisdiction(loc: string): DurableObjectNamespace;
	};
	const tokenA = "owner-alice";
	const tokenB = "owner-bobby";
	const hashA = await sha256(tokenA);
	const hashB = await sha256(tokenB);

	const before = await mf.listDurableObjectIds("TenantStore");
	assert.equal((await mf.dispatchFetch("https://nope.example.com/health")).status, 404);
	assert.equal((await mf.dispatchFetch("https://example.com/health")).status, 404);
	assert.equal((await mf.dispatchFetch("https://a.b.example.com/health")).status, 404);
	assert.deepEqual(await mf.listDurableObjectIds("TenantStore"), before, "unknown names do not create an object");

	await kv.put("tenant:paused", JSON.stringify({ id: "id-paused", status: "suspended", region: "", version: 1 }));
	assert.equal((await mf.dispatchFetch("https://paused.example.com/health")).status, 403);
	assert.deepEqual(await mf.listDurableObjectIds("TenantStore"), before, "suspended is answered from the directory");
	// A browser client on another origin reads the early status instead of a CORS error; other paths stay same-origin.
	const browser = { origin: "https://playground.example.net" };
	const pausedRpc = await mf.dispatchFetch("https://paused.example.com/", { method: "POST", headers: { ...browser, "content-type": "application/json" }, body: "{}" });
	assert.equal(pausedRpc.status, 403);
	assert.equal(pausedRpc.headers.get("access-control-allow-origin"), "*");
	const pausedPre = await mf.dispatchFetch("https://paused.example.com/oauth/token", { method: "OPTIONS", headers: { ...browser, "access-control-request-method": "POST" } });
	assert.equal(pausedPre.status, 204);
	assert.equal(pausedPre.headers.get("access-control-allow-methods"), "POST");
	assert.equal((await mf.dispatchFetch("https://nope.example.com/a2a", { method: "POST", headers: browser, body: "{}" })).headers.get("access-control-allow-origin"), "*");
	assert.equal((await mf.dispatchFetch("https://paused.example.com/health", { headers: browser })).headers.get("access-control-allow-origin"), null);

	await kv.put("tenant:dave", JSON.stringify({ id: "id-dave", status: "active", region: "", version: 1 }));
	assert.equal((await mf.dispatchFetch("https://dave.example.com/health")).status, 404);
	assert.equal((await kv.get("tenant:dave", "json") as { region: string }).region, "default", "an empty region is pinned before the object is addressed");
	const dave = ns.get(ns.idFromName("id-dave")) as unknown as { storageStatus(): Promise<{ configured: boolean; tables: string[] }> };
	const daveStatus = await dave.storageStatus();
	assert.equal(daveStatus.configured, false);
	assert.deepEqual(daveStatus.tables, [], "a fetch before pushConfig writes no tables");

	type Push = { version: number; applied: boolean };
	const push = async (id: string, body: Record<string, unknown>, target: DurableObjectNamespace = ns) => {
		const stub = target.get(target.idFromName(id)) as unknown as { pushConfig(b: Record<string, unknown>): Promise<Push>; fetch(r: Request): Promise<Response> };
		return { stub, result: await stub.pushConfig(body) };
	};

	const alice = await push("id-alice", { version: 1, tenantId: "id-alice", name: "alice", status: "active", ownerTokenHash: hashA, config: { AGENT_NAME: "Alice" } });
	assert.equal(alice.result.applied, true, JSON.stringify(alice.result));
	const stale = await alice.stub.pushConfig({ version: 1, tenantId: "id-alice", name: "alice", status: "active", ownerTokenHash: hashA, config: { AGENT_NAME: "Stale" } });
	assert.equal(stale.version, 1);
	assert.equal(stale.applied, false);
	await kv.put("tenant:alice", JSON.stringify({ id: "id-alice", status: "active", region: "", version: 1 }));

	const bobPush = await push("id-bobby", { version: 1, tenantId: "id-bobby", name: "bobby", status: "active", ownerTokenHash: hashB, config: { AGENT_NAME: "Bob" } });
	assert.equal(bobPush.result.applied, true, JSON.stringify(bobPush.result));
	await kv.put("tenant:bobby", JSON.stringify({ id: "id-bobby", status: "active", region: "", version: 1 }));

	assert.deepEqual(await (await mf.dispatchFetch("https://alice.example.com/health")).json(),
		{ ok: true, version: VERSION, publicUrl: "https://alice.example.com", mode: "inbox", mcp: true });
	const aliceLanding = await mf.dispatchFetch("https://alice.example.com/", { headers: { accept: "text/html" } });
	assert.match(await aliceLanding.text(), /https:\/\/playground\.example\.net\/playground\?to=https%3A%2F%2Falice\.example\.com/);
	const alicePreflight = await mf.dispatchFetch("https://alice.example.com/a2a", { method: "OPTIONS", headers: browser });
	assert.equal(alicePreflight.status, 204);
	assert.equal(alicePreflight.headers.get("access-control-allow-origin"), "*");

	const card = async (name: string, headers?: HeadersInit) => (await mf.dispatchFetch(`https://${name}.example.com/.well-known/agent-card.json`, { headers })).json() as Promise<{ name: string }>;
	const aliceCard = await mf.dispatchFetch("https://alice.example.com/.well-known/agent-card.json");
	assert.equal(aliceCard.headers.get("cache-control"), "no-store");
	assert.equal((await aliceCard.json() as { name: string }).name, "Alice");
	const aliceHead = await mf.dispatchFetch("https://alice.example.com/.well-known/agent-card.json", { method: "HEAD" });
	assert.equal(aliceHead.status, 200);
	assert.equal(await aliceHead.text(), "");
	assert.equal(aliceHead.headers.get("content-type"), "application/json");
	assert.equal(aliceHead.headers.get("cache-control"), "no-store");
	const aliceLegacy = await mf.dispatchFetch("https://alice.example.com/.well-known/agent.json", { method: "HEAD" });
	assert.equal(aliceLegacy.status, 200);
	assert.equal(await aliceLegacy.text(), "");
	assert.equal((await card("alice")).name, "Alice");
	assert.equal((await card("bobby")).name, "Bob");
	assert.equal((await card("alice", { "x-a2a-tenant": JSON.stringify({ name: "bob", config: { AGENT_NAME: "Bob" } }) })).name, "Alice");

	const bumped = await alice.stub.pushConfig({ version: 3, tenantId: "id-alice", name: "alice", status: "active", ownerTokenHash: hashA, config: { AGENT_NAME: "Alice 3" } });
	assert.equal(bumped.version, 3);
	assert.equal(bumped.applied, true);
	const rolled = await alice.stub.pushConfig({ version: 2, tenantId: "id-alice", name: "alice", status: "active", ownerTokenHash: hashA, config: { AGENT_NAME: "Rolled" } });
	assert.equal(rolled.version, 3);
	assert.equal(rolled.applied, false);
	assert.equal((await card("alice")).name, "Alice 3");

	const call = (url: string, method: string, auth: string, json?: unknown) => mf.dispatchFetch(url, {
		method, headers: { authorization: auth, "content-type": "application/json" }, body: json === undefined ? undefined : JSON.stringify(json),
	});
	assert.equal((await call("https://alice.example.com/owner/peers", "GET", "Bearer platform-owner")).status, 401, "the platform OWNER_TOKEN is not a tenant owner");
	const issued = await (await call("https://alice.example.com/owner/peers", "POST", `Bearer ${tokenA}`, { label: "ada" })).json() as { token: string };
	assert.match(issued.token, /^a2aow_/);
	const sent = await call("https://alice.example.com/", "POST", `Bearer ${issued.token}`, {
		jsonrpc: "2.0", id: 1, method: "message/send",
		params: { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "hello alice" }] } },
	});
	assert.equal(sent.status, 200, await sent.clone().text());
	assert.equal((await call("https://bobby.example.com/", "POST", `Bearer ${issued.token}`, {
		jsonrpc: "2.0", id: 1, method: "message/send",
		params: { message: { kind: "message", role: "user", messageId: "m2", parts: [{ kind: "text", text: "for bob?" }] } },
	})).status, 401);
	assert.equal((await call("https://bobby.example.com/owner/peers", "GET", `Bearer ${tokenA}`)).status, 401);
	const bobInbox = await (await call("https://bobby.example.com/owner/inbox", "GET", `Bearer ${tokenB}`)).json() as unknown[];
	assert.deepEqual(bobInbox, []);
	const aliceInbox = await (await call("https://alice.example.com/owner/inbox?all=1", "GET", `Bearer ${tokenA}`)).json() as { text: string }[];
	assert.equal(aliceInbox.length, 1);
	assert.match(aliceInbox[0]!.text, /hello alice/);
	const aliceSummary = await (await call("https://alice.example.com/owner/summary", "GET", `Bearer ${tokenA}`)).json() as { tasks: { submitted: number }; pairingPending: number };
	assert.equal(aliceSummary.tasks.submitted, 1);
	assert.equal(aliceSummary.pairingPending, 0);
	assert.equal(JSON.stringify(aliceSummary).includes("hello alice"), false);

	// workerd's local runtime throws "Jurisdiction restrictions are not implemented" on namespace.jurisdiction().
	// namespaceForRegion() is covered in tenancy.test.ts; production Durable Objects do honour eu / fedramp.
	const tokenA2 = "owner-alice-2";
	const hashA2 = await sha256(tokenA2);
	const rotated = await alice.stub.pushConfig({ version: 4, tenantId: "id-alice", name: "alice", status: "active", ownerTokenHash: hashA2, config: { AGENT_NAME: "Alice 3" } });
	assert.equal(rotated.applied, true);
	assert.equal((await call("https://alice.example.com/owner/summary", "GET", `Bearer ${tokenA}`)).status, 401, "the previous owner token stops working");
	assert.equal((await call("https://alice.example.com/owner/summary", "GET", `Bearer ${tokenA2}`)).status, 200);
	assert.equal((await call("https://alice.example.com/owner/summary", "GET", "Bearer platform-owner")).status, 401, "self-host OWNER_TOKEN still does not unlock a tenant");
	await alice.stub.pushConfig({ version: 5, tenantId: "id-alice", name: "alice", status: "suspended", ownerTokenHash: hashA2, config: { AGENT_NAME: "Alice 3" } });
	assert.equal((await mf.dispatchFetch("https://alice.example.com/health")).status, 403, "the object enforces a newer status than the directory cache");
});

test("two tenant domains: the same name on each domain is a different agent with its own public URL", async (t) => {
	const mf = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_DOMAINS: "example.net, bad_domain, example.com", TENANT_SECRETS_KEY: "platform-secret", DATA_REGION: "", HTTP_RELAY_ENABLED: "1", MCP: "off" },
		kvNamespaces: { TENANT_DIRECTORY: "tenants" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true }, HTTP_RELAY: { className: "HttpRelay", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	type Store = { pushConfig(b: Record<string, unknown>): Promise<{ applied: boolean }> };
	const push = (id: string, name: string, extra: Record<string, unknown> = {}, version = 1) => (ns.get(ns.idFromName(id)) as unknown as Store)
		.pushConfig({ version, tenantId: id, name, status: "active", ownerTokenHash: "a".repeat(64), config: { AGENT_NAME: `${name} ${id}` }, ...extra });
	await push("id-old", "alice");
	await push("id-new", "alice", { domain: "example.net" });
	await push("id-gone", "bobby", { domain: "example.org" });
	await kv.put("tenant:alice", JSON.stringify({ id: "id-old", status: "active", region: "", version: 1 }));
	await kv.put("tenant:alice.example.net", JSON.stringify({ id: "id-new", status: "active", region: "default", version: 1 }));
	await kv.put("tenant:bobby.example.org", JSON.stringify({ id: "id-gone", status: "active", region: "", version: 1 }));
	const health = async (url: string) => {
		const res = await mf.dispatchFetch(url);
		return res.status === 200 ? (await res.json() as { publicUrl: string }).publicUrl : res.status;
	};
	const cardName = async (url: string) => (await (await mf.dispatchFetch(url + "/.well-known/agent-card.json")).json() as { name: string }).name;
	assert.equal(await health("https://alice.example.com/health"), "https://alice.example.com");
	assert.equal(await health("https://alice.example.net/health"), "https://alice.example.net");
	assert.equal(await cardName("https://alice.example.com"), "alice id-old");
	assert.equal(await cardName("https://alice.example.net"), "alice id-new");
	assert.equal(await health("https://bobby.example.org/health"), 404, "a domain the deployment does not list is not served");
	assert.equal(await health("https://alice.bad_domain/health"), 404);
	await assert.rejects(push("id-new", "alice", {}, 2), /tenant identity is immutable/, "the domain cannot be dropped");
	await assert.rejects(push("id-old", "alice", { domain: "example.net" }, 2), /tenant identity is immutable/, "nor added later");
	await assert.rejects(push("id-bad", "carol", { domain: "Not A Domain" }), /domain is invalid/);
	// The relay placement is read from the directory under the host label, so relay setup works on another domain.
	type Owner = { owner(input: Record<string, unknown>): Promise<{ status: number }> };
	const enrolled = await (ns.get(ns.idFromName("id-new")) as unknown as Owner).owner({ accountId: "acct", method: "POST", path: "/owner/relay/http/a2a", body: { credentialHash: "b".repeat(64), ingressHash: "c".repeat(64), headers: ["content-type"] } });
	assert.equal(enrolled.status, 200, "an HTTP relay enrolls for alice.example.net");
});

test("hosted approval reaches a same-zone issuer through CONTROL_SERVICE", async (t) => {
	const issuer = "https://control.example.com";
	const tenant = "https://northwind.example.com";
	const bindingUrls: string[] = [];
	const publicHosts: string[] = [];
	const mf = await start({
		bindings: {
			TENANCY: "host",
			TENANT_DOMAIN: "example.com",
			TENANT_SECRETS_KEY: "platform-secret",
		},
		kvNamespaces: { TENANT_DIRECTORY: "tenants-oidc" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
		serviceBindings: {
			CONTROL_SERVICE: async (request: Request) => {
				const url = new URL(request.url);
				bindingUrls.push(`${url.origin}${url.pathname}`);
				if (url.origin === issuer && url.pathname === "/.well-known/openid-configuration") {
					return Response.json({
						issuer,
						authorization_endpoint: `${issuer}/api/oidc/authorize`,
						token_endpoint: `${issuer}/api/oidc/token`,
						jwks_uri: `${issuer}/api/auth/jwks`,
					});
				}
				return new Response("missing", { status: 404 });
			},
		},
		// A public fetch of another host on this zone does not reach the issuer. If it is attempted, answer 522.
		outboundService: async (request: Request) => {
			publicHosts.push(new URL(request.url).hostname);
			return new Response("origin is unreachable", { status: 522 });
		},
	});
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	const hash = await sha256("owner-north");
	const stub = ns.get(ns.idFromName("id-north")) as unknown as { pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }> };
	const pushed = await stub.pushConfig({
		version: 1, tenantId: "id-north", name: "northwind", status: "active", ownerTokenHash: hash,
		approval: {
			issuer, clientId: "client-1", clientSecret: "tenant-secret-value",
			allowedSubjects: ["owner-1"], label: "Example",
		},
	});
	assert.equal(pushed.applied, true, JSON.stringify(pushed));
	await kv.put("tenant:northwind", JSON.stringify({ id: "id-north", status: "active", region: "default", version: 1 }));

	const started = await mf.dispatchFetch(`${tenant}/oauth/device_authorization`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.8" },
		body: "client_name=Barry+Bot&client_id=barry",
	});
	const device = await started.json() as { user_code?: string };
	assert.equal(started.status, 200, JSON.stringify(device));
	assert.ok(device.user_code);
	const page = await mf.dispatchFetch(`${tenant}/device?user_code=${device.user_code}`, {
		headers: { "cf-connecting-ip": "198.51.100.8" },
	});
	const html = await page.text();
	assert.match(html, /Approve with Example/);
	const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
	const cookie = (page.headers.get("set-cookie") || "").split(";")[0];
	const post = await mf.dispatchFetch(`${tenant}/device`, {
		method: "POST",
		redirect: "manual",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			origin: tenant,
			cookie,
			"cf-connecting-ip": "198.51.100.8",
		},
		body: new URLSearchParams({ csrf, user_code: device.user_code, decision: "oidc" }).toString(),
	});
	assert.equal(post.status, 302, await post.text());
	assert.equal(new URL(post.headers.get("location") || "").origin + new URL(post.headers.get("location") || "").pathname, `${issuer}/api/oidc/authorize`);
	assert.deepEqual(bindingUrls, [`${issuer}/.well-known/openid-configuration`]);
	assert.equal(publicHosts.includes("control.example.com"), false, `public fetch hit ${publicHosts.join(",")}`);

	const missed = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-secret" },
		kvNamespaces: { TENANT_DIRECTORY: "tenants-oidc-miss" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
		outboundService: async () => new Response("origin is unreachable", { status: 522 }),
	});
	t.after(() => missed.dispose());
	await missed.ready;
	const missedKv = await missed.getKVNamespace("TENANT_DIRECTORY");
	const missedNs = await missed.getDurableObjectNamespace("TENANT_DO");
	const missedStub = missedNs.get(missedNs.idFromName("id-north")) as unknown as { pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }> };
	await missedStub.pushConfig({
		version: 1, tenantId: "id-north", name: "northwind", status: "active", ownerTokenHash: hash,
		approval: { issuer, clientId: "client-1", clientSecret: "tenant-secret-value", allowedSubjects: ["owner-1"], label: "Example" },
	});
	await missedKv.put("tenant:northwind", JSON.stringify({ id: "id-north", status: "active", region: "default", version: 1 }));
	const missedStart = await missed.dispatchFetch(`${tenant}/oauth/device_authorization`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.9" },
		body: "client_name=Barry+Bot&client_id=barry",
	});
	const missedDevice = await missedStart.json() as { user_code: string };
	const missedPage = await missed.dispatchFetch(`${tenant}/device?user_code=${missedDevice.user_code}`, {
		headers: { "cf-connecting-ip": "198.51.100.9" },
	});
	const missedHtml = await missedPage.text();
	const missedCsrf = /name="csrf" value="([^"]+)"/.exec(missedHtml)?.[1] ?? "";
	const missedCookie = (missedPage.headers.get("set-cookie") || "").split(";")[0];
	const missedPost = await missed.dispatchFetch(`${tenant}/device`, {
		method: "POST",
		redirect: "manual",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			origin: tenant,
			cookie: missedCookie,
			"cf-connecting-ip": "198.51.100.9",
		},
		body: new URLSearchParams({ csrf: missedCsrf, user_code: missedDevice.user_code, decision: "oidc" }).toString(),
	});
	assert.equal(missedPost.status, 502);
	assert.match(await missedPost.text(), /The identity provider could not be reached/);
});

test("an apex issuer is fetched with that Host, and a binding that does not answer still returns", async (t) => {
	const issuer = "https://example.com";
	const tenant = "https://northwind.example.com";
	const control = `
		export default {
			fetch(request) {
				const url = new URL(request.url);
				const host = request.headers.get("host");
				if (url.origin !== ${JSON.stringify(issuer)} || host !== "example.com") return new Promise(() => {});
				if (url.pathname !== "/.well-known/openid-configuration") return new Response("missing", { status: 404 });
				return Response.json({
					issuer: ${JSON.stringify(issuer)},
					authorization_endpoint: ${JSON.stringify(issuer + "/api/oidc/authorize")},
					token_endpoint: ${JSON.stringify(issuer + "/api/oidc/token")},
					jwks_uri: ${JSON.stringify(issuer + "/api/auth/jwks")},
				});
			},
		}
	`;
	const mf = new Miniflare(convertV4MiniflareOptions({
		workers: [
			{
				name: "inbox",
				modules: true,
				script: await SCRIPT,
				compatibilityDate: "2026-10-06",
				routes: ["*://*.example.com/*"],
				d1Databases: { DB: "inbox-apex" },
				kvNamespaces: { TENANT_DIRECTORY: "tenants-apex" },
				durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
				bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-secret" },
				serviceBindings: { CONTROL_SERVICE: "control" },
			},
			{
				name: "control",
				modules: true,
				script: control,
				compatibilityDate: "2026-10-06",
				routes: ["*://example.com/*"],
			},
		],
	} as never));
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY", "inbox");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO", "inbox");
	const hash = await sha256("owner-apex");
	const stub = ns.get(ns.idFromName("id-apex")) as unknown as { pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }> };
	assert.equal((await stub.pushConfig({
		version: 1, tenantId: "id-apex", name: "northwind", status: "active", ownerTokenHash: hash,
		approval: { issuer, clientId: "client-1", clientSecret: "tenant-secret-value", allowedSubjects: ["owner-1"], label: "Example" },
	})).applied, true);
	await kv.put("tenant:northwind", JSON.stringify({ id: "id-apex", status: "active", region: "default", version: 1 }));
	const started = await mf.dispatchFetch(`${tenant}/oauth/device_authorization`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.20" },
		body: "client_name=Barry+Bot&client_id=barry",
	});
	const device = await started.json() as { user_code?: string };
	assert.equal(started.status, 200, JSON.stringify(device));
	const page = await mf.dispatchFetch(`${tenant}/device?user_code=${device.user_code}`, {
		headers: { "cf-connecting-ip": "198.51.100.20" },
	});
	const html = await page.text();
	assert.match(html, /Alias \(claimed\)/);
	assert.match(html, />barry</);
	assert.equal(html.includes("Client id"), false);
	const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
	const cookie = (page.headers.get("set-cookie") || "").split(";")[0];
	const t0 = Date.now();
	const post = await mf.dispatchFetch(`${tenant}/device`, {
		method: "POST",
		redirect: "manual",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			origin: tenant,
			cookie,
			"cf-connecting-ip": "198.51.100.20",
		},
		body: new URLSearchParams({ csrf, user_code: device.user_code || "", decision: "oidc" }).toString(),
	});
	assert.ok(Date.now() - t0 < 3000, "a matching Host must not wait out the deadline");
	assert.equal(post.status, 302, await post.text());
	assert.equal(new URL(post.headers.get("location") || "").origin, issuer);

	const stalled = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-secret" },
		kvNamespaces: { TENANT_DIRECTORY: "tenants-apex-stall" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
		serviceBindings: {
			CONTROL_SERVICE: async () => {
				await new Promise((resolve) => setTimeout(resolve, 8000));
				return Response.json({ issuer });
			},
		},
	});
	t.after(() => stalled.dispose());
	await stalled.ready;
	const stalledKv = await stalled.getKVNamespace("TENANT_DIRECTORY");
	const stalledNs = await stalled.getDurableObjectNamespace("TENANT_DO");
	const stalledStub = stalledNs.get(stalledNs.idFromName("id-apex")) as unknown as { pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }> };
	await stalledStub.pushConfig({
		version: 1, tenantId: "id-apex", name: "northwind", status: "active", ownerTokenHash: hash,
		approval: { issuer, clientId: "client-1", clientSecret: "tenant-secret-value", allowedSubjects: ["owner-1"], label: "Example" },
	});
	await stalledKv.put("tenant:northwind", JSON.stringify({ id: "id-apex", status: "active", region: "default", version: 1 }));
	const stalledStart = await stalled.dispatchFetch(`${tenant}/oauth/device_authorization`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.21" },
		body: "client_name=Barry+Bot&client_id=barry",
	});
	const stalledDevice = await stalledStart.json() as { user_code: string };
	const stalledPage = await stalled.dispatchFetch(`${tenant}/device?user_code=${stalledDevice.user_code}`, {
		headers: { "cf-connecting-ip": "198.51.100.21" },
	});
	const stalledHtml = await stalledPage.text();
	const stalledCsrf = /name="csrf" value="([^"]+)"/.exec(stalledHtml)?.[1] ?? "";
	const stalledCookie = (stalledPage.headers.get("set-cookie") || "").split(";")[0];
	const stallBegan = Date.now();
	const stalledPost = await Promise.race([
		stalled.dispatchFetch(`${tenant}/device`, {
			method: "POST",
			redirect: "manual",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				origin: tenant,
				cookie: stalledCookie,
				"cf-connecting-ip": "198.51.100.21",
			},
			body: new URLSearchParams({ csrf: stalledCsrf, user_code: stalledDevice.user_code, decision: "oidc" }).toString(),
		}),
		new Promise<Response>((_, reject) => setTimeout(() => reject(new Error("device post hung")), 7000)),
	]);
	assert.ok(Date.now() - stallBegan < 7000);
	assert.equal(stalledPost.status, 502);
	assert.match(await stalledPost.text(), /The identity provider could not be reached/);
});

test("TenantStore.owner runs an allowlisted owner call and does not return a peer token", async (t) => {
	const mf = await start({
		bindings: {
			TENANCY: "host",
   PAIRING_TRUST_ENABLED: "1",
			TENANT_DOMAIN: "example.com",
			TENANT_SECRETS_KEY: "platform-secret",
			OWNER_TOKEN: "platform-owner",
		},
		kvNamespaces: { TENANT_DIRECTORY: "tenants-owner-rpc" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	const hash = await sha256("owner-carol");
	type OwnerStub = {
		owner(input: { accountId: string; method: string; path: string; query?: Record<string, string>; body?: unknown; actor?: string }): Promise<{ status: number; body: unknown }>;
		storageStatus(): Promise<{ configured: boolean; tables: string[] }>;
		pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }>;
	};
	const lines: string[] = [];
	const orig = console.log;
	console.log = (...args: unknown[]) => {
		lines.push(args.map((a) => String(a)).join(" "));
		orig(...args);
	};
	t.after(() => { console.log = orig; });
	// Workerd delivers console.log on a later turn. A busy runner (the storage-backend jobs) can
	// return the RPC before that line is in this process.
	const saw = async (part: string) => {
		const start = Date.now();
		while (!lines.some((l) => l.includes(part))) {
			if (Date.now() - start > 2000) return false;
			await new Promise((r) => setTimeout(r, 20));
		}
		return true;
	};
	const sawAfter = async (from: number, part: string) => {
		const start = Date.now();
		while (!lines.slice(from).some((l) => l.includes(part))) {
			if (Date.now() - start > 2000) return false;
			await new Promise((r) => setTimeout(r, 20));
		}
		return true;
	};
	const empty = ns.get(ns.idFromName("id-empty")) as unknown as OwnerStub;
	const missing = await empty.owner({ accountId: "acct_carol", method: "GET", path: "/owner/peers" });
	assert.equal(missing.status, 404);
	const emptyStatus = await empty.storageStatus();
	assert.equal(emptyStatus.configured, false);
	assert.deepEqual(emptyStatus.tables, []);
	assert.equal(await saw('"reason":"absent"'), true);

	const stub = ns.get(ns.idFromName("id-carol")) as unknown as OwnerStub;
	await stub.pushConfig({
		version: 1, tenantId: "id-carol", name: "carol", status: "active", ownerTokenHash: hash,
		approval: { issuer: "https://idp.example", clientId: "client-1", clientSecret: "tenant-secret-value", allowedSubjects: ["acct_carol"] },
		config: { AGENT_NAME: "Carol" },
	});
	await kv.put("tenant:carol", JSON.stringify({ id: "id-carol", status: "active", region: "", version: 1 }));
	const http = (method: string, path: string, auth: string, json?: unknown) => mf.dispatchFetch(`https://carol.example.com${path}`, {
		method, headers: { authorization: auth, "content-type": "application/json" }, body: json === undefined ? undefined : JSON.stringify(json),
	});
	assert.equal((await http("POST", "/owner/peers", "Bearer platform-owner", { label: "nope" })).status, 401, "self-host owner token still does not unlock a tenant");
	const issued = await (await http("POST", "/owner/peers", "Bearer owner-carol", { label: "ada" })).json() as { token?: string };
	assert.match(issued.token ?? "", /^a2aow_/, "the owner HTTP API still returns the new token");
	const sentCarol = await http("POST", "/", `Bearer ${issued.token}`, {
		jsonrpc: "2.0", id: 1, method: "message/send",
		params: { message: { kind: "message", role: "user", messageId: "m-carol", parts: [{ kind: "text", text: "hello from carol peer" }] } },
	});
	assert.equal(sentCarol.status, 200, await sentCarol.clone().text());
	const summary = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/summary" });
	assert.equal(summary.status, 200);
	const summaryBody = summary.body as { tasks?: { submitted?: number }; pairingPending?: number };
	assert.equal(summaryBody.tasks?.submitted, 1);
	assert.equal(summaryBody.pairingPending, 0);
	assert.equal(JSON.stringify(summary.body).includes("hello from carol peer"), false);
	assert.equal(await saw('"route":"GET /owner/summary"'), true);

	const listed = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/peers" });
	assert.equal(listed.status, 200);
	const peers = listed.body as { label: string; token?: string }[];
	assert.deepEqual(peers.map((p) => p.label), ["ada"]);
	assert.equal(JSON.stringify(listed.body).includes("a2aow_"), false);
	assert.equal(await saw('"route":"GET /owner/peers"'), true);

 const wakePolicies = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/wake/peers" });
 assert.equal(wakePolicies.status, 200);
 const policyRows = wakePolicies.body as { defaults: Record<string,string>; peers: {peerId:string}[] };
 assert.equal(policyRows.peers.length, 1);
 const policyBody = { peerId: policyRows.peers[0].peerId, policy: {...policyRows.defaults, update: "batch"} };
 assert.equal((await stub.owner({accountId:"acct_carol",method:"PUT",path:"/owner/wake/peers",body:policyBody})).status,200);
 const policyReadBack = await stub.owner({accountId:"acct_carol",method:"GET",path:"/owner/wake/peers"});
 assert.equal((policyReadBack.body as {peers:{policy:{update:string}}[]}).peers[0].policy.update,"batch");
	const minted = await stub.owner({ accountId: "acct_carol", method: "POST", path: "/owner/peers", body: { label: "bob" } });
	assert.equal(minted.status, 404);
	assert.equal(JSON.stringify(minted.body).includes("a2aow_"), false);
	const withBody = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/peers", body: { label: "bob" } });
	assert.equal(withBody.status, 400);
	const again = await stub.owner({ accountId: "acct_carol", method: "POST", path: "/owner/peers" });
	assert.equal(again.status, 404);
	const still = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/peers" });
	assert.deepEqual((still.body as { label: string }[]).map((p) => p.label), ["ada"], "a refused call does not mint a token");

	const setup = await stub.owner({ accountId: "acct_carol", method: "POST", path: "/owner/pairing/password-link" });
	assert.equal(setup.status, 404);
	const pasted = "a2aow_" + "b".repeat(20);
	const sentPaste = await http("POST", "/", `Bearer ${issued.token}`, {
		jsonrpc: "2.0", id: 2, method: "message/send",
		params: { message: { kind: "message", role: "user", messageId: "m-paste", parts: [{ kind: "text", text: `note ${pasted} end` }] } },
	});
	assert.equal(sentPaste.status, 200, await sentPaste.clone().text());
	const httpExport = await (await http("GET", "/owner/export", "Bearer owner-carol")).json() as { tables?: { peers?: { token_hash?: string }[] } };
	assert.match(httpExport.tables?.peers?.[0]?.token_hash ?? "", /^[0-9a-f]{64}$/);
	assert.equal(JSON.stringify(httpExport).includes(pasted), true, "the owner HTTP export stays the full dump");
	const dumped = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/export" });
	assert.equal(dumped.status, 200);
	const dumpedText = JSON.stringify(dumped.body);
	assert.match(dumpedText, /"token_hash":"redacted:ada"/);
	assert.match(dumpedText, /note \[redacted\] end/);
	assert.equal(dumpedText.includes(pasted), false);
	assert.equal(dumpedText.includes(issued.token ?? ""), false);
	assert.equal(dumpedText.includes("tenant-secret-value"), false);
	assert.equal(dumpedText.includes(httpExport.tables?.peers?.[0]?.token_hash ?? "missing-hash"), false);
	const sqlDump = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/export", query: { format: "sql" } });
	assert.equal(sqlDump.status, 200);
	const sql = (sqlDump.body as { sql?: string }).sql ?? "";
	assert.match(sql, /note \[redacted\] end/);
	assert.match(sql, /redacted:ada/);
	assert.match(sql, /Redacted dashboard copy for reading/);
	assert.equal(sql.includes("not a backup"), false);
	assert.equal(sql.includes(pasted), false);
	assert.equal(sql.includes("oauth_codes"), false);
	assert.equal(sql.includes("oidc_txns"), false);
	assert.equal(sql.includes(issued.token ?? ""), false);
	const badFormat = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/export", query: { format: "json" } });
	assert.equal(badFormat.status, 400);
	const logged = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/log" });
	assert.equal(logged.status, 200);
	const loggedText = JSON.stringify(logged.body);
	assert.match(loggedText, /note \[redacted\] end/);
	assert.equal(loggedText.includes(pasted), false);
	assert.equal(loggedText.includes("data_json"), false);
	const oddQuery = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/inbox", query: { format: "sql" } });
	assert.equal(oddQuery.status, 400);
	const pairing = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/pairing" });
	assert.equal(pairing.status, 200);
	assert.equal(JSON.stringify(pairing.body).includes("tenant-secret-value"), false);
	const preview = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/wake/preview" });
	assert.equal(preview.status, 200);
	assert.equal(JSON.stringify(preview.body).includes("platform-secret"), false);
	assert.equal(JSON.stringify(preview.body).includes("tenant-secret-value"), false);

	const wakeKey = "z9Qx-secret-value-0199";
	const sealed = await sealWakeSecrets("platform-secret", "id-carol", { WAKE_WEBHOOK_KEY: wakeKey });
	assert.ok(sealed);
	assert.equal(sealed!.includes(wakeKey), false);
	await stub.pushConfig({
		version: 2, tenantId: "id-carol", name: "carol", status: "active", ownerTokenHash: hash,
		secretsEnc: sealed,
		config: {
			AGENT_NAME: "Carol",
			WAKE_WEBHOOK_URL: "https://hooks.example/wake",
			WAKE_PRESET: "generic",
			WAKE_KEY_HEADER: "X-Credential",
			WAKE_WEBHOOK_KEY: "plaintext-key-should-not-appear",
		},
	});
	const woken = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/wake/preview" });
	assert.equal(woken.status, 200);
	const wokenText = JSON.stringify(woken.body);
	assert.equal(wokenText.includes(wakeKey), false);
	assert.equal(wokenText.includes("plaintext-key-should-not-appear"), false);
	assert.equal(wokenText.includes("platform-secret"), false);
	const wokenBody = woken.body as { hasKey?: boolean; request?: { headers?: Record<string, string> } };
	assert.equal(wokenBody.hasKey, true);
	assert.equal(wokenBody.request?.headers?.["x-credential"], "Bearer ••••");
	assert.equal(wokenText.includes("z9Qx"), false);
	const httpPreview = await (await http("GET", "/owner/wake/preview", "Bearer owner-carol")).json() as { hasKey?: boolean };
	assert.equal(httpPreview.hasKey, true);
	assert.equal(JSON.stringify(httpPreview).includes(wakeKey), false);

	const started = await mf.dispatchFetch("https://carol.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.20" },
		body: "client_name=Barry+Bot&client_id=barry-alias&agent_card_url=https://barry.example/.well-known/agent-card.json",
	});
	const device = await started.json() as { user_code?: string };
	assert.equal(started.status, 200, JSON.stringify(device));
	const code = device.user_code ?? "";
	assert.match(code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[2-9]{4}$/);
	const shapedName = "a2aow_" + "a".repeat(20);
	const shapedCard = "https://card.example/card.json?t=" + "c".repeat(16);
	const shapedStart = await mf.dispatchFetch("https://carol.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.23" },
		body: `client_name=${encodeURIComponent(shapedName)}&client_id=shaped-alias&agent_card_url=${encodeURIComponent(shapedCard)}`,
	});
	assert.equal(shapedStart.status, 200);
	const shapedList = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/pairing" });
	assert.equal(shapedList.status, 200);
	const shapedText = JSON.stringify(shapedList.body);
	assert.equal(shapedText.includes(shapedName), false);
	assert.equal(shapedText.includes("t=" + "c".repeat(16)), false);
	assert.match(shapedText, /Barry Bot/);
	const pendingPairing = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/pairing" });
	const pending = (pendingPairing.body as { pending?: { userCode?: string; clientName?: string; clientId?: string; agentCardUrl?: string }[] }).pending ?? [];
	assert.equal(pending.some((row) => row.userCode === code && row.clientName === "Barry Bot" && row.clientId === "barry-alias" && row.agentCardUrl === "https://barry.example/.well-known/agent-card.json"), true);
	const refused = await stub.owner({ accountId: "acct_carol", method: "POST", path: `/owner/pairing/${code}/approve` });
	assert.equal(refused.status, 403);
	assert.match(String((refused.body as { error?: string }).error || ""), /this call cannot approve/);
	const httpNoAuth = await mf.dispatchFetch(`https://carol.example.com/owner/pairing/${code}/approve`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-a2a-dashboard-actor": "human" },
	});
	assert.equal(httpNoAuth.status, 401);
	const httpPeer = await mf.dispatchFetch(`https://carol.example.com/owner/pairing/${code}/approve`, {
		method: "POST",
		headers: { authorization: "Bearer a2aow_" + "b".repeat(43), "content-type": "application/json", "x-a2a-dashboard-actor": "human" },
	});
	assert.equal(httpPeer.status, 401);
	assert.deepEqual((pending.find(row => row.userCode === code) as { trustOptions?: string[] }).trustOptions, ["untrusted", "trusted"]);
 const invalidTrust = await stub.owner({ accountId: "acct_carol", method: "POST", path: `/owner/pairing/${code}/approve`, actor: "human", body: {peerTrust: "owned"} });
 assert.equal(invalidTrust.status, 422);
 const approved = await stub.owner({ accountId: "acct_carol", method: "POST", path: `/owner/pairing/${code}/approve`, actor: "human", body: {peerTrust: "trusted"} });
	assert.equal(approved.status, 200);
	assert.equal((approved.body as { decision?: string }).decision, "approved");
 assert.equal((approved.body as { peerTrust?: string }).peerTrust, "trusted");
	assert.equal(await saw('"event":"pairing_approved"'), true);
	assert.equal(lines.some((line) => line.includes('"event":"pairing_approved"') && line.includes('"by":"human"')), true);

	const ownerHttpStart = await mf.dispatchFetch("https://carol.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.24" },
		body: "client_name=Owner+Http&client_id=owner-http",
	});
	const ownerHttpDevice = await ownerHttpStart.json() as { user_code?: string; device_code?: string };
	assert.equal(ownerHttpStart.status, 200, JSON.stringify(ownerHttpDevice));
	const ownerHttpAt = lines.length;
	const ownerHttp = await mf.dispatchFetch(`https://carol.example.com/owner/pairing/${ownerHttpDevice.user_code}/approve`, {
		method: "POST",
		headers: { authorization: "Bearer owner-carol", "content-type": "application/json", "x-a2a-dashboard-actor": "human" },
	});
	const ownerHttpBody = await ownerHttp.json() as { decision?: string; error?: string };
	assert.equal(ownerHttp.status, 200, JSON.stringify(ownerHttpBody));
	assert.equal(ownerHttpBody.decision, "approved");
	const ownerHttpLine = lines.slice(ownerHttpAt).find((line) => line.includes('"event":"pairing_approved"')) ?? "";
	assert.match(ownerHttpLine, /"by":"owner"/);
	assert.equal(ownerHttpLine.includes('"by":"human"'), false);
	const ownerHttpPoll = await mf.dispatchFetch("https://carol.example.com/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.25" },
		body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:device_code")}&device_code=${encodeURIComponent(ownerHttpDevice.device_code || "")}`,
	});
	const ownerHttpToken = await ownerHttpPoll.json() as { access_token?: string; error?: string };
	assert.equal(ownerHttpPoll.status, 200, JSON.stringify(ownerHttpToken));
	assert.match(ownerHttpToken.access_token || "", /^a2aow_/);

	const deniedStart = await mf.dispatchFetch("https://carol.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.21" },
		body: "client_name=Deny+Bot&client_id=deny-alias",
	});
	const deniedDevice = await deniedStart.json() as { user_code?: string };
	assert.equal(deniedStart.status, 200);
	const ownerDenyAt = lines.length;
	const ownerDenied = await stub.owner({ accountId: "acct_carol", method: "POST", path: `/owner/pairing/${deniedDevice.user_code}/deny` });
	assert.equal(ownerDenied.status, 200);
	assert.equal(await saw('"event":"pairing_denied"'), true);
	const ownerDenyLine = lines.slice(ownerDenyAt).find((line) => line.includes('"event":"pairing_denied"')) ?? "";
	assert.match(ownerDenyLine, /"by":"owner"/);
	assert.equal(ownerDenyLine.includes('"by":"human"'), false);

	const humanDenyStart = await mf.dispatchFetch("https://carol.example.com/oauth/device_authorization", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.22" },
		body: "client_name=Human+Deny&client_id=human-deny",
	});
	const humanDenyDevice = await humanDenyStart.json() as { user_code?: string };
	assert.equal(humanDenyStart.status, 200);
	const humanDenyAt = lines.length;
	const humanDenied = await stub.owner({ accountId: "acct_carol", method: "POST", path: `/owner/pairing/${humanDenyDevice.user_code}/deny`, actor: "human" });
	assert.equal(humanDenied.status, 200);
	assert.equal(await sawAfter(humanDenyAt, '"by":"human"'), true);
	assert.equal(lines.slice(humanDenyAt).some((line) => line.includes('"event":"pairing_denied"') && line.includes('"by":"human"')), true);

	const flagged = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/peers", actor: "human" });
	assert.equal(flagged.status, 400);
	const badActor = await stub.owner({ accountId: "acct_carol", method: "POST", path: "/owner/pairing/WDJB-4827/approve", actor: "agent" });
	assert.equal(badActor.status, 400);
	assert.equal(await saw('"reason":"actor"'), true);

	await stub.pushConfig({ version: 3, tenantId: "id-carol", name: "carol", status: "suspended", ownerTokenHash: hash, config: { AGENT_NAME: "Carol" } });
	const suspended = await stub.owner({ accountId: "acct_carol", method: "GET", path: "/owner/peers" });
	assert.equal(suspended.status, 403);
	assert.equal(await saw('"reason":"status"'), true);
	const badAccount = await stub.owner({ accountId: "../acct", method: "GET", path: "/owner/peers" });
	assert.equal(badAccount.status, 400);
	assert.equal(await saw('"reason":"account"'), true);
	assert.equal(lines.some((l) => l.includes("../acct")), false);
});

test("owned trust requires private proof of the exact hosted device grant and current common ownership", async (t) => {
	let sameOwner = true;
	const mf = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "synthetic-platform-key", PAIRING_TRUST_ENABLED: "1" },
		kvNamespaces: { TENANT_DIRECTORY: "tenants-pairing-ownership" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
		serviceBindings: { CONTROL_SERVICE: async (req: Request) => {
			assert.equal(req.url, "https://control.internal/api/pairing/trust/same-owner");
			const { sourceTenant, destinationTenant } = await req.json() as Record<string, string>;
			return new Response(null, { status: sameOwner && sourceTenant === "id-alice" && destinationTenant === "id-bobby" ? 204 : 404 });
		} },
	});
	t.after(() => mf.dispose());
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	type FixtureOwner = {
		pushConfig(input: Record<string, unknown>): Promise<{ applied: boolean }>;
		owner(input: Record<string, unknown>): Promise<{ status: number; body: any }>;
	};
	const deploy = async (name: string) => {
		const id = `id-${name}`;
		const stub = ns.get(ns.idFromName(id)) as unknown as FixtureOwner;
		assert.equal((await stub.pushConfig({ version: 1, tenantId: id, name, status: "active", ownerTokenHash: await sha256(`owner-${name}`) })).applied, true);
		await kv.put(`tenant:${name}`, JSON.stringify({ id, status: "active", version: 1, region: "" }));
		return (method: string, path: string, body?: unknown, actor?: "human") => stub.owner({ accountId: "fixture-account", method, path, ...(body === undefined ? {} : { body }), ...(actor ? { actor } : {}) });
	};
	const alice = await deploy("alice"), bob = await deploy("bobby"), outsider = await deploy("outside");
	const origin = "https://bobby.example.com";
	const form = (path: string, values: Record<string, string>, ip: string) => mf.dispatchFetch(origin + path, {
		method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip }, body: new URLSearchParams(values),
	});
	const startPair = async (ip: string, card = "https://alice.example.com/.well-known/agent-card.json") => (await form("/oauth/device_authorization", {
		client_name: "Alice", agent_card_url: card,
	}, ip)).json() as Promise<{ user_code: string; device_code: string }>;
	const attestation = "/owner/pairing/ownership-attestation";
	const exact = await startPair("203.0.113.151"), lookalike = await startPair("203.0.113.152");
	const otherCard = await startPair("203.0.113.153", "https://outside.example.com/.well-known/agent-card.json");
	assert.ok(exact.device_code && lookalike.device_code);
	const ownedAvailable = async (code: string) => ((await bob("GET", "/owner/pairing")).body.pending as Array<{ userCode: string; trustOptions: string[] }>).find((row) => row.userCode === code)?.trustOptions.includes("owned");
	const proof = await pairingOwnershipProof(exact.device_code);
	assert.equal(await ownedAvailable(exact.user_code), false);
	const publicPost = await mf.dispatchFetch("https://alice.example.com" + attestation, { method: "POST", headers: { authorization: "Bearer owner-alice", "content-type": "application/json" }, body: JSON.stringify({ origin, proof }) });
	assert.ok(publicPost.status >= 400);
	assert.equal((await outsider("POST", attestation, { origin, proof })).body.attested, false);
	assert.equal((await alice("POST", attestation, { origin, proof: await sha256(exact.device_code) })).body.attested, false);
	assert.equal((await alice("POST", attestation, { origin, proof: await pairingOwnershipProof(otherCard.device_code) })).body.attested, false);
	assert.equal((await alice("POST", attestation, { origin, proof })).body.attested, true);
	assert.equal(await ownedAvailable(exact.user_code), true);
	assert.equal(await ownedAvailable(lookalike.user_code), false);
	const exported = await mf.dispatchFetch(origin + "/owner/export", { headers: { authorization: "Bearer owner-bobby" } });
	assert.equal(exported.status, 200);
	assert.doesNotMatch(await exported.text(), /peer_trust_(proof|source)/);
	const approve = `/owner/pairing/${exact.user_code}/approve`;
	assert.equal((await bob("POST", approve, { peerTrust: "owned" })).status, 403);
	sameOwner = false;
	assert.equal(await ownedAvailable(exact.user_code), false);
	assert.equal((await bob("POST", approve, { peerTrust: "owned" }, "human")).status, 422);
	sameOwner = true;
	assert.equal((await bob("POST", approve, { peerTrust: "owned" }, "human")).body.peerTrust, "owned");
	const redeemed = await form("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: exact.device_code }, "203.0.113.151");
	assert.equal(redeemed.status, 200);
	const token = (await redeemed.json() as { access_token: string }).access_token;
	const first = (await bob("GET", "/owner/peers")).body[0];
	assert.equal(first.peerTrust, "owned");
	assert.match(first.peerIncarnation, /^[a-f0-9]{32}$/);
	assert.doesNotMatch(JSON.stringify(first), /id-alice|peer_trust_source|deviceHash/);
	const send = (messageId: string, taskId?: string) => mf.dispatchFetch(origin, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", messageId, contextId: "owned-context", taskId, parts: [{ kind: "text", text: messageId }] } } }) });
	const firstTask = await send("owned-first");
	assert.equal(firstTask.status, 200);
	const firstPublicTask = (await firstTask.json() as { result: { id: string } }).result;
	assert.ok(firstPublicTask.id);
	assert.doesNotMatch(JSON.stringify(firstPublicTask), /peerTrust|peerIncarnation/);
	sameOwner = false;
	assert.equal((await send("owned-paused", firstPublicTask.id)).status, 200);
	assert.equal((await bob("GET", "/owner/peers")).body[0].peerTrust, "untrusted");
	sameOwner = true;
	const history = (await bob("GET", "/owner/history/owned-context")).body;
	assert.deepEqual(history.map((row: { peerTrust: string }) => row.peerTrust), ["owned", "untrusted"]);
	const ownerTask = (await bob("GET", `/owner/tasks/${firstPublicTask.id}`)).body;
	assert.equal(ownerTask.peerTrust, "untrusted");
	assert.deepEqual(ownerTask.history.map((row: { peerTrust: string }) => row.peerTrust), ["owned", "untrusted"]);
	const change = `/owner/peers/${first.label}/trust`;
	assert.deepEqual(first.trustOptions, ["untrusted", "trusted", "owned"]);
	assert.equal((await bob("PUT", change, { expectedTrust: "owned", peerTrust: "untrusted", peerIncarnation: first.peerIncarnation })).status, 403);
	assert.equal((await bob("PUT", change, { expectedTrust: "owned", peerTrust: "untrusted", peerIncarnation: first.peerIncarnation }, "human")).status, 200);
	assert.deepEqual((await bob("GET", "/owner/history/owned-context")).body.map((row: { peerTrust: string }) => row.peerTrust), ["untrusted", "untrusted"]);
	assert.equal((await bob("PUT", change, { expectedTrust: "owned", peerTrust: "trusted", peerIncarnation: first.peerIncarnation }, "human")).status, 409);
	const raised = await bob("PUT", change, { expectedTrust: "untrusted", peerTrust: "owned", peerIncarnation: first.peerIncarnation }, "human");
	assert.equal(raised.status, 200);
	assert.notEqual(raised.body.peerIncarnation, first.peerIncarnation);
	assert.equal((await bob("PUT", change, { expectedTrust: "owned", peerTrust: "untrusted", peerIncarnation: first.peerIncarnation }, "human")).status, 409);
	assert.equal((await send("owned-after-promotion")).status, 200);
	assert.deepEqual((await bob("GET", "/owner/history/owned-context")).body.map((row: { peerTrust: string }) => row.peerTrust), ["untrusted", "untrusted", "owned"]);
	assert.equal((await alice("POST", attestation, { origin, proof: await pairingOwnershipProof(lookalike.device_code) })).body.attested, true);
	assert.equal((await bob("POST", `/owner/pairing/${lookalike.user_code}/approve`, { peerTrust: "untrusted" }, "human")).body.peerTrust, "untrusted");
	const later = await form("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: lookalike.device_code }, "203.0.113.152");
	assert.equal(later.status, 200);
	const laterLabel = (await later.json() as { peer_label: string }).peer_label;
	const untrusted = (await bob("GET", "/owner/peers")).body.find((row: { label: string }) => row.label === laterLabel);
	assert.equal(untrusted.peerTrust, "untrusted");
	assert.deepEqual(untrusted.trustOptions, ["untrusted", "trusted", "owned"]);
});

test("TenantStore.deleteStorage wipes the object and a second call succeeds", async (t) => {
	const mf = await start({
		bindings: {
			TENANCY: "host",
			TENANT_DOMAIN: "example.com",
			OWNER_TOKEN: "platform-owner",
		},
		kvNamespaces: { TENANT_DIRECTORY: "tenants-delete" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	const hash = await sha256("owner-delta");
	type Stub = {
		pushConfig(body: Record<string, unknown>): Promise<{ version: number; applied: boolean }>;
		deleteStorage(): Promise<{ deleted: boolean }>;
		storageStatus(): Promise<{ configured: boolean; tables: string[] }>;
	};
	const stub = ns.get(ns.idFromName("id-delta")) as unknown as Stub;
	await stub.pushConfig({
		version: 1, tenantId: "id-delta", name: "delta", status: "active", ownerTokenHash: hash,
		config: { AGENT_NAME: "delta" },
	});
	await kv.put("tenant:delta", JSON.stringify({ id: "id-delta", status: "active", region: "default", version: 1 }));
	const cardPaths = ["/.well-known/agent-card.json", "/.well-known/agent.json"];
	// Warm the directory lookup before deletion, as a browser discovering this agent would.
	for (const path of cardPaths) {
		for (const method of ["GET", "HEAD"]) {
			const card = await mf.dispatchFetch(`https://delta.example.com${path}`, { method });
			assert.equal(card.status, 200);
			assert.equal(card.headers.get("cache-control"), "no-store", "a cached 200 must not outlive the agent");
			if (method === "HEAD") assert.equal(await card.text(), "");
			else assert.equal((await card.json() as { name: string }).name, "delta");
		}
	}
	const before = await stub.storageStatus();
	assert.equal(before.configured, true);
	assert.ok(before.tables.includes("tenant_config"));
	const http = await mf.dispatchFetch("https://delta.example.com/owner/delete", {
		method: "POST",
		headers: { authorization: "Bearer owner-delta" },
	});
	assert.equal(http.status, 404);
	assert.equal((await stub.storageStatus()).configured, true, "the owner HTTP API does not wipe storage");
	const wiped = await stub.deleteStorage();
	assert.equal(wiped.deleted, true);
	// Keep the directory entry active: even a stale router/KV lookup must reach the wiped object.
	for (const path of cardPaths) {
		for (const method of ["GET", "HEAD"]) {
			const card = await mf.dispatchFetch(`https://delta.example.com${path}`, { method });
			assert.equal(card.status, 404);
			assert.equal(card.headers.get("cache-control"), "no-store");
			if (method === "HEAD") assert.equal(await card.text(), "");
			else assert.deepEqual(await card.json(), { error: "no such agent" });
		}
	}
	const after = await stub.storageStatus();
	assert.equal(after.configured, false);
	assert.deepEqual(after.tables, []);
	const again = await stub.deleteStorage();
	assert.equal(again.deleted, true);
	assert.equal((await stub.storageStatus()).configured, false);
	assert.deepEqual((await stub.storageStatus()).tables, []);
	const refused = await stub.pushConfig({
		version: 2, tenantId: "id-delta", name: "delta", status: "active", ownerTokenHash: hash,
		config: { AGENT_NAME: "delta" },
	});
	assert.equal(refused.applied, false);
	assert.equal(refused.version, 0);
	const stayed = await stub.storageStatus();
	assert.equal(stayed.configured, false);
	assert.deepEqual(stayed.tables, []);
});

test("self-host workerd: human mode owner token approves, the device poll returns the token, and agent calls are refused", async (t) => {
	const base = "https://agent.example.com";
	const mf = await start({
		bindings: { PUBLIC_URL: base, OWNER_TOKEN: "owner-secret", PAIRING_APPROVAL: "human", AGENT_NAME: "Test Inbox" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	await mf.ready;
	await migrateD1(mf);
	const grant = "urn:ietf:params:oauth:grant-type:device_code";
	const startDevice = async (ip: string, name: string) => {
		const res = await mf.dispatchFetch(base + "/oauth/device_authorization", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
			body: `client_name=${encodeURIComponent(name)}&client_id=barry`,
		});
		const data = await res.json() as { user_code?: string; device_code?: string; error?: string };
		assert.equal(res.status, 200, JSON.stringify(data));
		return data;
	};
	const device = await startDevice("198.51.100.40", "Barry Bot");
	const code = device.user_code || "";
	const anon = await mf.dispatchFetch(`${base}/owner/pairing/${code}/approve`, {
		method: "POST",
		headers: { "x-a2a-dashboard-actor": "human" },
	});
	assert.equal(anon.status, 401);
	const peer = await mf.dispatchFetch(`${base}/owner/pairing/${code}/approve`, {
		method: "POST",
		headers: { authorization: "Bearer a2aow_" + "c".repeat(43), "x-a2a-dashboard-actor": "human" },
	});
	assert.equal(peer.status, 401);
	const approved = await mf.dispatchFetch(`${base}/owner/pairing/${code}/approve`, {
		method: "POST",
		headers: { authorization: "Bearer owner-secret", "content-type": "application/json", "x-a2a-dashboard-actor": "human" },
	});
	const approvedBody = await approved.json() as { decision?: string; error?: string };
	assert.equal(approved.status, 200, JSON.stringify(approvedBody));
	assert.equal(approvedBody.decision, "approved");
	const row = await (await mf.getD1Database("DB")).prepare("SELECT decided_by, status FROM device_requests WHERE user_code = ?")
		.bind(code.replace("-", "")).first<{ decided_by: string; status: string }>();
	assert.equal(row?.decided_by, "owner");
	assert.equal(row?.status, "approved");
	const polled = await mf.dispatchFetch(base + "/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.41" },
		body: `grant_type=${encodeURIComponent(grant)}&device_code=${encodeURIComponent(device.device_code || "")}`,
	});
	const token = await polled.json() as { access_token?: string; token_type?: string; peer_label?: string; error?: string };
	assert.equal(polled.status, 200, JSON.stringify(token));
	assert.match(token.access_token || "", /^a2aow_/);
	assert.equal(token.token_type, "Bearer");
	assert.equal(token.peer_label, "Barry-Bot");

	const second = await startDevice("198.51.100.42", "Deny Bot");
	const denied = await mf.dispatchFetch(`${base}/owner/pairing/${second.user_code}/deny`, {
		method: "POST",
		headers: { authorization: "Bearer owner-secret", "content-type": "application/json" },
	});
	const deniedBody = await denied.json() as { decision?: string; error?: string };
	assert.equal(denied.status, 200, JSON.stringify(deniedBody));
	assert.equal(deniedBody.decision, "denied");
	const denyRow = await (await mf.getD1Database("DB")).prepare("SELECT decided_by FROM device_requests WHERE user_code = ?")
		.bind((second.user_code || "").replace("-", "")).first<{ decided_by: string }>();
	assert.equal(denyRow?.decided_by, "owner");
	const deniedPoll = await mf.dispatchFetch(base + "/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.43" },
		body: `grant_type=${encodeURIComponent(grant)}&device_code=${encodeURIComponent(second.device_code || "")}`,
	});
	const deniedToken = await deniedPoll.json() as { error?: string };
	assert.equal(deniedToken.error, "access_denied");
});


test("sealed upstream and wake Access credentials reach only their tenant context in workerd", async (t) => {
	const received: { origin: string; bearer: string | null; id: string | null; secret: string | null }[] = [];
	const keys = { previous: "platform-secret", current: "next-platform-secret" };
	const keyring = (active: string) => JSON.stringify({ v: 2, active, keys });
	const mf = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: keyring("current") },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
		// Hosted egress is address-checked: the DNS lookup comes here first, then the checked request.
		outboundService: async (request: Request) => {
			const dns = dohAnswer(request, { "upstream.example.com": "93.184.216.34", "hooks.example.com": "93.184.216.34" });
			if (dns) return dns;
			received.push({ origin: new URL(request.url).origin, bearer: request.headers.get("authorization"), id: request.headers.get("cf-access-client-id"), secret: request.headers.get("cf-access-client-secret") });
			return Response.json({ protocolVersion: "0.3.0", name: "Example", url: "https://upstream.example.com/a2a", capabilities: {}, skills: [] });
		},
	}, CHECKED_EGRESS_SCRIPT);
	t.after(() => mf.dispose());
	await mf.ready;
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	const stub = ns.get(ns.idFromName("sealed-tenant")) as unknown as {
		pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }>;
		owner(input: { accountId: string; method: string; path: string }): Promise<{ status: number; body: unknown }>;
	};
	const secrets = { UPSTREAM_TOKEN: "dummy-bearer", UPSTREAM_ACCESS_CLIENT_ID: "dummy-upstream-id", UPSTREAM_ACCESS_CLIENT_SECRET: "dummy-upstream-secret", WAKE_ACCESS_CLIENT_ID: "dummy-wake-id", WAKE_ACCESS_CLIENT_SECRET: "dummy-wake-secret" };
	const sealed = await sealWakeSecrets("platform-secret", "sealed-tenant", secrets);
	assert.ok(sealed);
	const push = async (version: number, secretsEnc: string) => stub.pushConfig({
		version, tenantId: "sealed-tenant", name: "sealed", status: "active", ownerTokenHash: await sha256("dummy-owner-token"), secretsEnc,
		config: { UPSTREAM_URL: "https://upstream.example.com/a2a", UPSTREAM_TOKEN: "plaintext-must-not-win", WAKE_WEBHOOK_URL: "https://hooks.example.com/wake" },
	});
	assert.equal((await push(1, sealed)).applied, true);
	const facade = await stub.owner({ accountId: "dummy-owner", method: "GET", path: "/owner/facade" });
	assert.equal(facade.status, 200);
	assert.equal((facade.body as { hasUpstreamToken: boolean }).hasUpstreamToken, true);
	assert.equal((facade.body as { hasUpstreamAccessServiceToken: boolean }).hasUpstreamAccessServiceToken, true);
	assert.ok(received.length > 0);
	for (const request of received) assert.deepEqual(request, { origin: "https://upstream.example.com", bearer: "Bearer dummy-bearer", id: "dummy-upstream-id", secret: "dummy-upstream-secret" });
	const preview = await stub.owner({ accountId: "dummy-owner", method: "GET", path: "/owner/wake/preview" });
	assert.equal(preview.status, 200);
	assert.equal((preview.body as { hasAccessServiceToken: boolean }).hasAccessServiceToken, true);
	for (const value of Object.values(secrets)) assert.equal(JSON.stringify([facade.body, preview.body]).includes(value), false);
	let version = 1;
	for (const active of ["previous", "current"]) {
		const v2 = await sealWakeSecrets(keyring(active), "sealed-tenant", secrets);
		assert.ok(v2?.startsWith(`v2.${active}.`));
		assert.equal((await push(++version, v2)).applied, true);
		const facadeV2 = await stub.owner({ accountId: "dummy-owner", method: "GET", path: "/owner/facade" });
		assert.equal((facadeV2.body as { hasUpstreamToken: boolean }).hasUpstreamToken, true);
		assert.equal(received.at(-1)?.bearer, "Bearer dummy-bearer");
		const wakeV2 = await stub.owner({ accountId: "dummy-owner", method: "GET", path: "/owner/wake/preview" });
		assert.equal((wakeV2.body as { hasAccessServiceToken: boolean }).hasAccessServiceToken, true);
		for (const value of Object.values(secrets)) assert.equal(JSON.stringify([facadeV2.body, wakeV2.body]).includes(value), false);
	}

	const otherTenantBlob = await sealWakeSecrets("platform-secret", "another-tenant", secrets);
	assert.ok(otherTenantBlob);
	assert.equal((await push(++version, otherTenantBlob)).applied, true);
	const rejected = await stub.owner({ accountId: "dummy-owner", method: "GET", path: "/owner/facade" });
	assert.equal((rejected.body as { hasUpstreamToken: boolean }).hasUpstreamToken, false);
	assert.equal((rejected.body as { hasUpstreamAccessServiceToken: boolean }).hasUpstreamAccessServiceToken, false);
	const emptyPreview = await stub.owner({ accountId: "dummy-owner", method: "GET", path: "/owner/wake/preview" });
	assert.equal((emptyPreview.body as { hasAccessServiceToken: boolean }).hasAccessServiceToken, false);
	assert.equal(received.at(-1)?.bearer, null, "an unreadable blob never falls back to plaintext");
});

test("hosted agent pages link a per-agent social card that workerd draws and serves", async (t) => {
	const mf = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-secret", OWNER_TOKEN: "platform-owner", DATA_REGION: "" },
		kvNamespaces: { TENANT_DIRECTORY: "tenants" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	const stub = ns.get(ns.idFromName("id-carol")) as unknown as { pushConfig(b: Record<string, unknown>): Promise<{ applied: boolean }> };
	assert.equal((await stub.pushConfig({ version: 1, tenantId: "id-carol", name: "carol", status: "active", ownerTokenHash: await sha256("owner-carol"), config: { AGENT_NAME: "Carol" } })).applied, true);
	await kv.put("tenant:carol", JSON.stringify({ id: "id-carol", status: "active", region: "", version: 1 }));

	const page = await (await mf.dispatchFetch("https://carol.example.com/", { headers: { accept: "text/html" } })).text();
	const url = page.match(/property="og:image" content="([^"]+)"/)?.[1] ?? "";
	assert.match(url, /^https:\/\/carol\.example\.com\/og-card-v2-[0-9a-f]{16}\.png$/);
	const first = await mf.dispatchFetch(url);
	assert.equal(first.status, 200);
	assert.equal(first.headers.get("content-type"), "image/png");
	const bytes = new Uint8Array(await first.arrayBuffer());
	const view = new DataView(bytes.buffer);
	assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
	assert.deepEqual([view.getUint32(16), view.getUint32(20)], [1200, 630]);
	assert.ok(bytes.length > 50_000 && bytes.length <= 200_000, String(bytes.length));
	assert.deepEqual(new Uint8Array(await (await mf.dispatchFetch(url + "?again=1")).arrayBuffer()), bytes);
	assert.equal((await mf.dispatchFetch(url.replace(/[0-9a-f]{16}/, "0".repeat(16)), { redirect: "manual" })).status, 302);

	// The directory status check runs before the edge cache, so a suspended agent gets no card.
	await kv.put("tenant:dora", JSON.stringify({ id: "id-dora", status: "suspended", region: "", version: 1 }));
	assert.equal((await mf.dispatchFetch(url.replace("carol.", "dora."))).status, 403);
});

test("message feed arms recovery before commit and refuses ingestion when durable scheduling fails", async t => {
 const script=`${await bundleHosted()}
export class EventProbe extends TenantStore {
 async seed(hash) { this.ctx.storage.sql.exec("INSERT INTO peers(label,token_hash,created_at) VALUES('peer',?,'2026-01-01')",hash); }
 async clearRecovery() { await this.ctx.storage.deleteAlarm(); }
 async failRecovery() { this.ctx.storage.getAlarm=async()=>null; this.ctx.storage.setAlarm=async()=>{throw new Error("fixture storage failure");}; }
 async eventCounts() {return { tasks:this.ctx.storage.sql.exec("SELECT count(*) AS n FROM tasks").toArray()[0].n, outbox:this.ctx.storage.sql.exec("SELECT count(*) AS n FROM message_event_outbox").toArray()[0].n };}
}
`;
 const receiver=`const seen=[];export default {async fetch(req){const u=new URL(req.url);if(u.pathname==="/seen")return Response.json(seen);if(u.origin!=="https://platform.example.com"||u.pathname!=="/api/message-events"||req.method!=="POST")return new Response(null,{status:404});const body=await req.text();const ts=req.headers.get("x-a2a-timestamp");const sig=req.headers.get("x-a2a-signature")||"";const key=await crypto.subtle.importKey("raw",new TextEncoder().encode("synthetic-event-feed-secret-1234567890"),{name:"HMAC",hash:"SHA-256"},false,["verify"]);const bytes=Uint8Array.from((sig.slice(7).match(/../g)||[]).map(x=>parseInt(x,16)));if(!sig.startsWith("sha256=")||!await crypto.subtle.verify("HMAC",key,bytes,new TextEncoder().encode(ts+"."+body)))return new Response(null,{status:401});seen.push(JSON.parse(body));return new Response(null,{status:202});}}`;
 const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:"event-recovery",modules:true,script,compatibilityDate:"2026-10-06",durableObjects:{TENANT_DO:{className:"EventProbe",useSQLite:true}},bindings:{TENANCY:"host",TENANT_DOMAIN:"example.com",TENANT_SECRETS_KEY:"fixture-platform-key",MESSAGE_EVENT_INGRESS_ORIGIN:"https://platform.example.com"},serviceBindings:{CONTROL_SERVICE:"ingress"},outboundService:async()=>{throw new Error("unexpected external egress");}},{name:"ingress",modules:true,script:receiver,compatibilityDate:"2026-10-06"}]} as never));
 t.after(()=>mf.dispose());await mf.ready;
 const ns=await mf.getDurableObjectNamespace("TENANT_DO","event-recovery");const stub:any=ns.get(ns.idFromName("events-fixture"));
 await stub.pushConfig({version:1,tenantId:"events-fixture",name:"alice",status:"active",ownerTokenHash:await sha256("dummy-owner"),config:{MESSAGE_EVENT_URL:"https://platform.example.com/api/message-events",MESSAGE_EVENT_SECRET:"synthetic-event-feed-secret-1234567890"}});
 assert.ok(await stub.alarmAt(),"config registration persists local recovery before any message");
 const token="s2a_"+"a".repeat(40);await stub.seed(await sha256(token));await stub.clearRecovery();
 const send=(id:string)=>stub.fetch("https://alice.example.com/",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"message/send",params:{message:{kind:"message",role:"user",messageId:id,parts:[{kind:"text",text:"fixture"}]}}})});
 const sourceResponse=await stub.fetch("https://alice.example.com/owner/message-events/source",{headers:{authorization:"Bearer dummy-owner"}});assert.equal(sourceResponse.status,200,await sourceResponse.text());
 assert.equal((await send("first")).status,200);
 let recovery=await stub.alarmAt();for(let i=0;recovery==null&&i<20;i++){await new Promise(r=>setTimeout(r,20));recovery=await stub.alarmAt();}
 assert.ok(recovery,"recovery re-arms after any immediately due flush completes");
 const ingress=await mf.getWorker("ingress");let notices:any[]=[];
 for(let i=0;i<30;i++){notices=await(await ingress.fetch("https://platform.example.com/seen")).json() as any[];if(notices.length)break;await new Promise(r=>setTimeout(r,20));}
 assert.equal(notices.length,1,"real workerd service receives authenticated committed event without network egress");assert.equal(notices[0].tenantId,"events-fixture");assert.equal(notices[0].type,"message_received");assert.equal("parts" in notices[0],false);
 let before=await stub.eventCounts();for(let i=0;before.outbox&&i<30;i++){await new Promise(r=>setTimeout(r,20));before=await stub.eventCounts();}assert.equal(before.tasks,1);assert.equal(before.outbox,0);
 await stub.failRecovery();assert.equal((await send("must-not-commit")).status,503);const after=await stub.eventCounts();assert.equal(after.tasks,before.tasks);assert.equal(after.outbox,before.outbox);
});

test("F11 regression: hosted TenantStore reads APPROVAL_OIDC_CLIENT_SECRET from secretsEnc and fails closed on decrypt failure", async (t) => {
	const issuer = "https://example.com";
	const tenant = "https://sealedoidc.example.com";
	const controlScript = `export default { async fetch(req) {
		const u = new URL(req.url);
		if (u.pathname === "/.well-known/openid-configuration") {
			return Response.json({ issuer: ${JSON.stringify(issuer)}, authorization_endpoint: "${issuer}/oauth/authorize", token_endpoint: "${issuer}/oauth/token", jwks_uri: "${issuer}/jwks" });
		}
		return new Response("not found", { status: 404 });
	}};`;
	const mf = new Miniflare(convertV4MiniflareOptions({
		workers: [
			{
				name: "inbox-f11", modules: true, script: await bundleHosted(), compatibilityDate: "2026-10-06",
				bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-key-f11" },
				kvNamespaces: { TENANT_DIRECTORY: "tenants-f11" },
				durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
				serviceBindings: { CONTROL_SERVICE: "control-f11" },
			},
			{ name: "control-f11", modules: true, script: controlScript, compatibilityDate: "2026-10-06" },
		],
	} as never));
	t.after(() => mf.dispose());
	await mf.ready;
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY", "inbox-f11");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO", "inbox-f11");
	const hash = await sha256("owner-f11");
	const sealed = await sealWakeSecrets("platform-key-f11", "id-f11", { APPROVAL_OIDC_CLIENT_SECRET: "a2acs_sealedClientSecretValue123456" });
	assert.ok(sealed);
	const stub = ns.get(ns.idFromName("id-f11")) as unknown as { pushConfig(body: Record<string, unknown>): Promise<{ applied: boolean }> };
	await stub.pushConfig({
		version: 1, tenantId: "id-f11", name: "sealedoidc", status: "active", ownerTokenHash: hash,
		approval: { issuer, clientId: "a2ac_sealed1", clientSecretRef: "secrets_enc", allowedSubjects: ["owner-1"], methods: ["oidc"] },
		secretsEnc: sealed,
	});
	await kv.put("tenant:sealedoidc", JSON.stringify({ id: "id-f11", status: "active", region: "default", version: 1 }));
	const started = await mf.dispatchFetch(`${tenant}/oauth/device_authorization`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.31" },
		body: "client_name=Peer&client_id=peer",
	});
	const device = await started.json() as { user_code: string };
	const page = await mf.dispatchFetch(`${tenant}/device?user_code=${device.user_code}`, { headers: { "cf-connecting-ip": "198.51.100.31" } });
	const html = await page.text();
	const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
	const cookie = (page.headers.get("set-cookie") || "").split(";")[0];
	const okPost = await mf.dispatchFetch(`${tenant}/device`, {
		method: "POST", redirect: "manual",
		headers: { "content-type": "application/x-www-form-urlencoded", origin: tenant, cookie, "cf-connecting-ip": "198.51.100.31" },
		body: new URLSearchParams({ csrf, user_code: device.user_code, decision: "oidc" }).toString(),
	});
	assert.equal(okPost.status, 302, "sealed OIDC client secret enables OIDC sign-in");

	// Corrupt secretsEnc must fail closed even if a plaintext clientSecret was also sent.
	await stub.pushConfig({
		version: 2, tenantId: "id-f11", name: "sealedoidc", status: "active", ownerTokenHash: hash,
		approval: { issuer, clientId: "a2ac_sealed1", clientSecret: "a2acs_fallbackMustBeIgnored", clientSecretRef: "secrets_enc", allowedSubjects: ["owner-1"], methods: ["oidc"] },
		secretsEnc: "v1.corrupt.ciphertext",
	});
	const badPost = await mf.dispatchFetch(`${tenant}/device`, {
		method: "POST", redirect: "manual",
		headers: { "content-type": "application/x-www-form-urlencoded", origin: tenant, cookie, "cf-connecting-ip": "198.51.100.31" },
		body: new URLSearchParams({ csrf, user_code: device.user_code, decision: "oidc" }).toString(),
	});
	assert.notEqual(badPost.status, 302, "corrupt secretsEnc must fail closed and refuse OIDC");
	const badPage = await (await mf.dispatchFetch(`${tenant}/device?user_code=${device.user_code}`, { headers: { "cf-connecting-ip": "198.51.100.31" } })).text();
	assert.match(badPage, /Account sign-in is unavailable/, "the outage is shown on /device");
	assert.doesNotMatch(badPage, /id="pw"|No approval password is set yet/, "an OIDC-only tenant gets no password fallback");

	// Legacy row from before the OIDC secret was sealed: secrets_enc holds only wake secrets and
	// approval_json still carries the plaintext secret without clientSecretRef. The upgrade must keep
	// account sign-in working until control runs migratePlaintextApprovalSecrets.
	const legacySealed = await sealWakeSecrets("platform-key-f11", "id-f11", { WAKE_HMAC_SECRET: "legacy-wake-secret-value-0123456789" });
	assert.ok(legacySealed);
	await stub.pushConfig({
		version: 3, tenantId: "id-f11", name: "sealedoidc", status: "active", ownerTokenHash: hash,
		approval: { issuer, clientId: "a2ac_sealed1", clientSecret: "a2acs_legacyPlaintextSecretValue12345", allowedSubjects: ["owner-1"], methods: ["oidc"] },
		secretsEnc: legacySealed,
	});
	const legacyStart = await mf.dispatchFetch(`${tenant}/oauth/device_authorization`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.32" },
		body: "client_name=Peer&client_id=peer",
	});
	const legacyDevice = await legacyStart.json() as { user_code: string };
	const legacyPage = await mf.dispatchFetch(`${tenant}/device?user_code=${legacyDevice.user_code}`, { headers: { "cf-connecting-ip": "198.51.100.32" } });
	const legacyHtml = await legacyPage.text();
	const legacyCsrf = /name="csrf" value="([^"]+)"/.exec(legacyHtml)?.[1] ?? "";
	const legacyCookie = (legacyPage.headers.get("set-cookie") || "").split(";")[0];
	const legacyPost = await mf.dispatchFetch(`${tenant}/device`, {
		method: "POST", redirect: "manual",
		headers: { "content-type": "application/x-www-form-urlencoded", origin: tenant, cookie: legacyCookie, "cf-connecting-ip": "198.51.100.32" },
		body: new URLSearchParams({ csrf: legacyCsrf, user_code: legacyDevice.user_code, decision: "oidc" }).toString(),
	});
	assert.equal(legacyPost.status, 302, "legacy plaintext OIDC secret keeps working until migrated");
});

test("pushed plan limits raise the default Claude wake cap and requests a minute, and an owner's own cap wins", async (t) => {
	const mf = await start({
		bindings: { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-secret", DATA_REGION: "", RATE_PER_MIN: "1" },
		kvNamespaces: { TENANT_DIRECTORY: "tenants" },
		durableObjects: { TENANT_DO: { className: "TenantStore", useSQLite: true } },
	});
	t.after(() => mf.dispose());
	const kv = await mf.getKVNamespace("TENANT_DIRECTORY");
	const ns = await mf.getDurableObjectNamespace("TENANT_DO");
	await kv.put("tenant:umay", JSON.stringify({ id: "id-umay", status: "active", region: "default", version: 1 }));
	const stub = ns.get(ns.idFromName("id-umay")) as unknown as { pushConfig(b: Record<string, unknown>): Promise<unknown> };
	let version = 0;
	const cap = async (preset: string, limits: Record<string, unknown>, config: Record<string, string> = {}) => {
		await stub.pushConfig({ version: ++version, tenantId: "id-umay", name: "umay", status: "active", ownerTokenHash: await sha256("owner-umay"), limits, config: { WAKE_PRESET: preset, ...config } });
		const res = await mf.dispatchFetch("https://umay.example.com/owner/wake/preview", { headers: { authorization: "Bearer owner-umay" } });
		return (await res.json() as { maxPerHour?: number }).maxPerHour;
	};
	const plan = { retentionDays: 90, scale: 3, wakesPerHour: 30 };
	assert.equal(await cap("claude-code", {}), 25);
	assert.equal(await cap("claude-code", plan), 30);
	assert.equal(await cap("claude-code", plan, { WAKE_MAX_PER_HOUR: "7" }), 7);
	assert.equal(await cap("generic", plan), 0, "a preset without a cap gets none");

	const issued = await (await mf.dispatchFetch("https://umay.example.com/owner/peers", { method: "POST", headers: { authorization: "Bearer owner-umay", "content-type": "application/json" }, body: '{"label":"ada"}' })).json() as { token: string };
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "none" } });
	while (Date.now() % 60_000 > 50_000) await new Promise((r) => setTimeout(r, 500)); // stay in one minute
	const statuses = [];
	for (let i = 0; i < 4; i++) statuses.push((await mf.dispatchFetch("https://umay.example.com/", { method: "POST", headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" }, body })).status);
	assert.deepEqual(statuses.map((s) => s === 429), [false, false, false, true], "three times the one request allowed");
});
