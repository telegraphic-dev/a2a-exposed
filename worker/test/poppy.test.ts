// Personal agents (Personal Agent Protocol 1.0): discovery, sign-in with a signed client assertion, and the limits of what
// such a client can get. Also apps that may sign but don't have to (ChatGPT). Runs the real Worker. Run: npm test
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import worker from "../src/index.ts";
import * as CA from "../src/client-auth.ts";
import * as M from "../src/mcp.ts";
import * as P from "../src/pairing.ts";
import { d1 } from "./d1.ts";
import { dohAnswer } from "./doh.ts";

const BASE = "https://agent.example.com", HOST = "https://personal.example.org";
const CLIENT = `${HOST}/agent.json`, CALLBACK = `${HOST}/oauth/callback`;
const DOC = { client_id: CLIENT, client_name: "Personal Agent", jwks_uri: `${HOST}/jwks.json`, redirect_uris: [CALLBACK, "http://127.0.0.1/cb"], token_endpoint_auth_method: "private_key_jwt" };

const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }), rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS = { ES256: ec.privateKey, PS384: rsa.privateKey, RS256: rsa.privateKey };
const JWKS = { keys: [{ ...ec.publicKey.export({ format: "jwk" }), kid: "ec" }, { ...rsa.publicKey.export({ format: "jwk" }), kid: "rsa" }] };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

type Alg = keyof typeof KEYS;
function assertion(claims: Record<string, unknown> = {}, o: { alg?: Alg; header?: Record<string, unknown>; key?: crypto.KeyObject } = {}): string {
	const alg = o.alg ?? "ES256", now = Math.floor(Date.now() / 1000);
	const data = `${b64({ alg, kid: alg === "ES256" ? "ec" : "rsa", ...o.header })}.${b64({ iss: CLIENT, sub: CLIENT, aud: BASE, iat: now, exp: now + 300, jti: crypto.randomUUID(), ...claims })}`;
	const key = o.key ?? KEYS[alg];
	const signature = alg === "ES256" ? crypto.sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" })
		: alg === "PS384" ? crypto.sign("sha384", Buffer.from(data), { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 }) : crypto.sign("sha256", Buffer.from(data), key);
	return `${data}.${signature.toString("base64url")}`;
}
const signed = (jwt = assertion()) => ({ client_assertion_type: CA.ASSERTION_TYPE, client_assertion: jwt });

function setup(t: TestContext, over: Record<string, string> = {}, client: Record<string, unknown> = DOC) {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const env: any = { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", AGENT_NAME: "Test Agent", WAKE_PRESET: "generic", ...over };
	const served: Record<string, unknown> = { "/agent.json": client, "/jwks.json": JWKS };
	const fetched: string[] = [];
	const deliver = M.net.deliver, original = globalThis.fetch;
	M.net.deliver = async (url) => {
		const { pathname } = new URL(url);
		fetched.push(pathname);
		return pathname in served ? Response.json(served[pathname], { headers: { "cache-control": "max-age=600" } }) : new Response("no", { status: 404 });
	};
	globalThis.fetch = (async (input: any) => dohAnswer(new Request(input), { "personal.example.org": "93.184.216.34" }) ?? assert.fail(`unexpected fetch ${input}`)) as any;
	t.after(() => { M.net.deliver = deliver; globalThis.fetch = original; });
	const call = async (method: string, path: string, o: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": "198.51.100.7", ...o.headers };
		let body: string | undefined;
		if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
		if (o.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.json); }
		const pending: Promise<unknown>[] = [];
		const res = await worker.fetch(new Request(BASE + path, { method, headers, body, redirect: "manual" }) as any, env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		const text = await res.text();
		let data: any = text;
		try { data = JSON.parse(text); } catch { /* html */ }
		return { status: res.status, headers: res.headers, data, text };
	};
	const verifier = crypto.randomBytes(32).toString("base64url");
	const query = async (o: Record<string, string> = {}) => ({ response_type: "code", client_id: CLIENT, redirect_uri: CALLBACK, state: "st", scope: "chat",
		code_challenge: await M.s256(verifier), code_challenge_method: "S256", prompt: "consent", ...o });
	const authorize = async (o: Record<string, string> = {}) => call("GET", `/oauth/authorize?${new URLSearchParams(await query(o))}`);
	/** The user gives a name on the sign-in page. The result is the form that exchanges the code. */
	const signIn = async (o: Record<string, string> = {}) => {
		const page = await authorize(o);
		assert.equal(page.status, 200, page.text);
		const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)![1];
		const done = await call("POST", "/oauth/authorize", { form: { ...await query(o), csrf, decision: "chat", visitor_name: "Jane Doe" }, headers: { origin: BASE, cookie: page.headers.get("set-cookie")!.split(";")[0] } });
		assert.equal(done.status, 302, done.text);
		const back = new URL(done.headers.get("location")!);
		assert.equal(back.searchParams.get("iss"), BASE);
		return { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: CLIENT, redirect_uri: CALLBACK, code_verifier: verifier };
	};
	const token = (form: Record<string, string>) => call("POST", "/oauth/token", { form });
	const ping = async (access: string) => (await call("POST", "/mcp", { json: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { authorization: `Bearer ${access}` } })).status;
	return { DB, call, served, fetched, authorize, signIn, token, ping };
}

test("discovery: poppy.json names the address and offers the visitor chat, and the metadata agrees with it", async (t) => {
	const s = setup(t);
	const r = await s.call("GET", "/.well-known/poppy.json");
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("access-control-allow-origin"), "*");
	assert.deepEqual([r.data.protocol_version, r.data.organization, r.data.auth.issuer], ["1.0", { name: "Test Agent", domain: "agent.example.com" }, BASE]);
	assert.deepEqual([Object.keys(r.data.auth.scopes).sort(), r.data.auth.scope_hints], [["a2a", "chat", "inbox", "offline_access"], { chat: { changes: "irreversible", personal_data: true } }]);
	assert.match(r.data.auth.scopes.chat, /approves each new person once/);
	assert.deepEqual(r.data.apis.map((a: any) => [a.type, a.url]), [["mcp", `${BASE}/mcp`]]);
	assert.deepEqual([r.data.agent, r.data.web], [undefined, undefined], "no conversations of its own");
	const head = await s.call("HEAD", "/.well-known/poppy.json");
	assert.deepEqual([head.status, head.text], [200, ""]);
	const as = (await s.call("GET", "/.well-known/oauth-authorization-server")).data;
	assert.equal(as.issuer, BASE);
	assert.deepEqual([...as.scopes_supported].sort(), Object.keys(r.data.auth.scopes).sort(), "every listed scope is described");
	for (const s of ["a2a", "inbox"]) assert.match(r.data.auth.scopes[s], /Not available to personal agents/);
	assert.ok(as.protected_resources.includes(BASE) && as.protected_resources.includes(`${BASE}/mcp`));
	assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);
	for (const alg of ["ES256", "PS384"]) assert.ok(as.token_endpoint_auth_signing_alg_values_supported.includes(alg));
	assert.equal((await s.call("GET", "/.well-known/oauth-protected-resource")).data.resource, BASE, "no trailing slash");
});

test("discovery follows the visitor chat setting", async (t) => {
	for (const over of [{ MCP_VISITORS: "off" }, { MCP: "off" }] as Record<string, string>[])
		assert.equal((await setup(t, over).call("GET", "/.well-known/poppy.json")).status, 404, JSON.stringify(over));
	const open = setup(t, { MCP_VISITORS: "open", PAIRING_APPROVAL: "off", AGENT_ICON_URL: "https://cdn.example.net/icon.png", AGENT_KIND: "person" });
	const r = (await open.call("GET", "/.well-known/poppy.json")).data;
	assert.equal(r.organization.logo_uri, "https://cdn.example.net/icon.png");
	assert.doesNotMatch(r.auth.scopes.chat, /approves/);
	const supported = (await open.call("GET", "/.well-known/oauth-authorization-server")).data.scopes_supported;
	assert.deepEqual(Object.keys(r.auth.scopes).sort(), [...supported].sort());
	assert.ok(!supported.includes("a2a"), "no pairing, no a2a scope");
	const prm = await open.call("GET", "/.well-known/oauth-protected-resource");
	assert.deepEqual([prm.status, prm.data.resource, prm.data.scopes_supported], [200, BASE, ["chat"]], "served without pairing too");
});

for (const alg of ["ES256", "PS384"] as const) test(`sign-in, refresh and revocation with ${alg}`, async (t) => {
	const s = setup(t);
	const form = await s.signIn();
	const tok = await s.token({ ...form, resource: `${BASE}/mcp`, ...signed(assertion({}, { alg })) });
	assert.equal(tok.status, 200, tok.text);
	assert.equal(tok.data.scope, "chat");
	assert.equal(await s.ping(tok.data.access_token), 200);
	const refresh = { grant_type: "refresh_token", refresh_token: tok.data.refresh_token };
	const none = await s.token({ ...refresh, client_id: CLIENT });
	assert.deepEqual([none.status, none.data.error], [401, "invalid_client"], "a copied refresh token is worthless");
	assert.equal((await s.token({ ...refresh, resource: `${BASE}/admin/mcp`, ...signed() })).data.error, "invalid_target");
	assert.equal((await s.token({ ...refresh, scope: "inbox", ...signed() })).data.error, "invalid_scope");
	const next = await s.token({ ...refresh, scope: "chat", ...signed(assertion({}, { alg })) });
	assert.equal(next.status, 200, next.text);
	const revoke = { token: next.data.refresh_token, token_type_hint: "refresh_token" };
	assert.equal((await s.call("POST", "/oauth/revoke", { form: revoke })).status, 401);
	assert.equal(await s.ping(next.data.access_token), 200, "still connected");
	assert.equal((await s.call("POST", "/oauth/revoke", { form: { ...revoke, ...signed(assertion({}, { alg })) } })).status, 200);
	assert.equal(await s.ping(next.data.access_token), 401);
	assert.equal((await s.call("POST", "/oauth/revoke", { form: revoke })).status, 200, "an ended grant needs no proof");
});

test("a refused assertion doesn't spend the code; an accepted one works once", async (t) => {
	const s = setup(t), form = await s.signIn(), now = Math.floor(Date.now() / 1000);
	const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
	const bad: [string, string][] = [
		["another server", assertion({ aud: "https://other.example.com" })], ["the token endpoint", assertion({ aud: `${BASE}/oauth/token` })],
		["a trailing slash", assertion({ aud: `${BASE}/` })], ["an aud list", assertion({ aud: [BASE] })],
		["the token endpoint, RS256", assertion({ aud: `${BASE}/oauth/token` }, { alg: "RS256" })],
		["iss", assertion({ iss: "https://other.example.com/agent.json" })], ["sub", assertion({ sub: "x" })],
		["expired", assertion({ iat: now - 400, exp: now - 100 })], ["too long", assertion({ exp: now + 301 })], ["from the future", assertion({ iat: now + 200, exp: now + 400 })],
		["no iat", assertion({ iat: undefined })], ["no jti", assertion({ jti: undefined })], ["another key", assertion({}, { key: other })], ["unknown kid", assertion({}, { header: { kid: "x" } })],
		["alg none", `${b64({ alg: "none" })}.${assertion().split(".")[1]}.AA`], ["a key in the header", assertion({}, { header: { jwk: JWKS.keys[0] } })], ["crit", assertion({}, { header: { crit: ["x"] } })], ["garbage", "a.b"],
	];
	for (const [why, jwt] of bad) {
		const r = await s.token({ ...form, ...signed(jwt) });
		assert.deepEqual([r.status, r.data.error], [401, "invalid_client"], why);
	}
	assert.equal((await s.token({ ...form, client_assertion: assertion() })).data.error, "invalid_client", "client_assertion_type is required");
	const once = signed(), tok = await s.token({ ...form, ...once });
	assert.equal(tok.status, 200, tok.text);
	const replay = await s.token({ grant_type: "refresh_token", refresh_token: tok.data.refresh_token, ...once });
	assert.match(replay.data.error_description, /already used/);
});

test("strangers can't make the server fetch keys, and unreachable keys are a temporary error", async (t) => {
	const s = setup(t), form = await s.signIn();
	await s.token({ ...form, code: "unknown", ...signed() });
	await s.token({ grant_type: "refresh_token", refresh_token: "unknown", ...signed() });
	await s.call("POST", "/oauth/revoke", { form: { token: "unknown", ...signed() } });
	assert.deepEqual(s.fetched, ["/agent.json"]);
	delete s.served["/jwks.json"];
	const down = await s.token({ ...form, ...signed() });
	assert.deepEqual([down.status, down.data.error], [503, "temporarily_unavailable"]);
	s.served["/jwks.json"] = { keys: [ec.privateKey.export({ format: "jwk" })] };
	assert.equal((await s.token({ ...form, ...signed(assertion({}, { header: { kid: undefined } })) })).status, 401, "a published private key is not used");
	s.served["/jwks.json"] = JWKS;
	assert.equal((await s.token({ ...form, ...signed() })).status, 200, "the code is still good");
});

test("revocation attempts are limited, so a wrong signature can't be used to fetch keys over and over", async (t) => {
	const s = setup(t), tok = await s.token({ ...await s.signIn(), ...signed() });
	const wrong = signed(assertion({}, { key: crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }));
	const before = s.fetched.length, statuses = new Set<number>();
	for (let i = 0; i < P.LIMITS.pollsPerMin * 2 + 2; i++) statuses.add((await s.call("POST", "/oauth/revoke", { form: { token: tok.data.refresh_token, ...wrong } })).status);
	assert.deepEqual([...statuses], [401, 429]);
	assert.ok(s.fetched.length - before <= P.LIMITS.pollsPerMin * 2);
	assert.equal(await s.ping(tok.data.access_token), 200, "still connected");
});

test("a moved key set is found again when the cached document has expired", async (t) => {
	const s = setup(t), form = await s.signIn();
	s.served["/agent.json"] = { ...DOC, jwks_uri: `${HOST}/new-jwks.json` };
	s.served["/new-jwks.json"] = JWKS;
	delete s.served["/jwks.json"];
	s.DB.db.prepare("UPDATE oauth_client_metadata SET expires_ms = 1").run();
	assert.equal((await s.token({ ...form, ...signed() })).status, 200);
});

test("a personal agent gets the chat and never the inbox", async (t) => {
	const s = setup(t);
	const page = await s.authorize({ scope: "chat inbox a2a offline_access" });
	assert.equal(page.status, 200, page.text);
	assert.match(page.text, /name="visitor_name"/);
	assert.match(page.text, /name="scope" value="chat"/);
	assert.doesNotMatch(page.text, /Open my inbox/);
	assert.match(page.text, /<p class="n error">Continue only if you just asked Personal Agent to connect/);
	assert.doesNotMatch(page.text, /autofocus/, "focusing the name field would scroll the warning off a small screen");
	for (const [o, error] of [[{ scope: "inbox" }, "invalid_scope"], [{ scope: "" }, "invalid_scope"], [{ scope: "chat other" }, "invalid_scope"], [{ resource: `${BASE}/admin/mcp` }, "invalid_target"]] as [Record<string, string>, string][]) {
		const r = await s.authorize(o);
		assert.equal(r.status, 400);
		assert.match(r.text, new RegExp(error));
	}
	assert.match((await setup(t, { MCP_VISITORS: "off" }).authorize()).text, /unauthorized_client/);
	const device = await s.call("POST", "/oauth/device_authorization", { form: { client_id: CLIENT, scope: "chat", ...signed() } });
	assert.deepEqual([device.status, device.data.error], [400, "unauthorized_client"], "pairing is for agents, not for sign-in");
	assert.equal((s.DB.db.prepare("SELECT COUNT(*) AS n FROM device_requests").get() as any).n, 0);
});

test("client documents: where keys and redirects may be", () => {
	const doc = (over: Record<string, unknown>) => M.cimdDocument(CLIENT, { ...DOC, ...over });
	assert.equal((doc({}) as any).auth_method, "private_key_jwt");
	for (const jwks_uri of [undefined, "http://personal.example.org/jwks.json", "https://keys.example.net/jwks.json"]) assert.match(doc({ jwks_uri }) as string, /jwks_uri/);
	assert.match(doc({ redirect_uris: ["https://elsewhere.example.net/cb"] }) as string, /client_id's host/);
	assert.match(doc({ token_endpoint_auth_method: "client_secret_basic" }) as string, /not supported/);
	assert.equal((doc({ token_endpoint_auth_methods_supported: ["none", "private_key_jwt"] }) as any).auth_method, "either");
	assert.equal((doc({ token_endpoint_auth_methods_supported: ["none"], jwks_uri: "https://keys.example.net/jwks.json" }) as any).auth_method, null, "without usable keys it stays a public client");
	assert.deepEqual([(doc({ token_endpoint_auth_method: undefined }) as any).auth_method, (doc({ token_endpoint_auth_method: "none" }) as any).jwks_uri], [null, null]);
});

test("an app that may sign (ChatGPT's document) connects either way, and a sent assertion must be right", async (t) => {
	const s = setup(t, {}, { ...DOC, token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], token_endpoint_auth_signing_alg: "RS256" });
	assert.match((await s.authorize()).text, /Open my inbox/, "an ordinary app: its owner can use it for the inbox");
	assert.equal((await s.token(await s.signIn())).status, 200, "without signing");
	const form = await s.signIn();
	assert.equal((await s.token({ ...form, ...signed(assertion({ aud: `${BASE}/oauth/token` })) })).status, 401, "only RS256 may name the token endpoint");
	assert.equal((await s.token({ ...form, ...signed(assertion({}, { alg: "RS256", key: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey })) })).status, 401);
	const tok = await s.token({ ...form, ...signed(assertion({ aud: `${BASE}/oauth/token` }, { alg: "RS256" })) });
	assert.equal(tok.status, 200, tok.text);
	assert.equal((await s.token({ grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: CLIENT })).status, 200);
});

test("client_id may be left out only when a checked assertion names the client", async (t) => {
	const s = setup(t), { client_id: _, ...form } = await s.signIn();
	const missing = await s.token(form);
	assert.deepEqual([missing.status, missing.data.error], [400, "invalid_request"]);
	assert.match(missing.data.error_description, /client_assertion/, "an agent that meant to sign learns the assertion is missing");
	assert.equal((await s.token({ ...form, ...signed() })).status, 200);
	const open = setup(t, {}, { ...DOC, token_endpoint_auth_method: "none" });
	const pub = await open.signIn(), { client_id: __, ...bare } = pub;
	const r = await open.token({ ...bare, ...signed("junk") });
	assert.deepEqual([r.status, r.data.error], [400, "invalid_request"]);
	assert.equal((await open.token(pub)).status, 200, "the code is still good");
});
