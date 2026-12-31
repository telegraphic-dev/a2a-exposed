// Personal agents (Personal Agent Protocol 1.0): discovery, sign-in with a signed client assertion, and the limits of what
// such a client can get. Also apps that may sign but don't have to (ChatGPT). Runs the real Worker. Run: npm test
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import worker from "../src/index.ts";
import * as CA from "../src/client-auth.ts";
import * as M from "../src/mcp.ts";
import * as P from "../src/pairing.ts";
import * as PoppyChat from "../src/poppy-chat.ts";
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
	assert.deepEqual(r.data.apis.map((a: any) => [a.type, a.url]), [["mcp", `${BASE}/mcp`], ["openapi", `${BASE}/poppy/openapi.json`]]);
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
	const next = await s.token({ ...refresh, resource: `${BASE}/mcp`, scope: "chat", ...signed(assertion({}, { alg })) });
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
		["expired", assertion({ iat: now - 400, exp: now - 100 })], ["too long", assertion({ iat: now, exp: now + 301 })], ["from the future", assertion({ iat: now + 200, exp: now + 400 })],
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
	const s = setup(t), tok = await s.token({ ...await s.signIn(), resource: `${BASE}/mcp`, ...signed() });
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

// ------------------------------------------------------------------ conversations, the chat API and the Session header
const dk = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }), DJWK = dk.publicKey.export({ format: "jwk" });
const sha = (v: string) => crypto.createHash("sha256").update(v).digest("base64url");
const thumb = (k: any) => sha(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x, y: k.y }));
const sign = (header: unknown, claims: unknown, key: crypto.KeyObject) => {
	const data = `${b64(header)}.${b64(claims)}`;
	return `${data}.${crypto.sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};
type Over = { claims?: Record<string, unknown>; header?: Record<string, unknown>; delegation?: Record<string, unknown>; dheader?: Record<string, unknown>; key?: crypto.KeyObject; dkey?: crypto.KeyObject; cnf?: unknown };
function sessionHeader(method: string, path: string, token: string | null, o: Over = {}): string {
	const now = Math.floor(Date.now() / 1000);
	const delegation = sign({ alg: "ES256", typ: "poppy-delegation+jwt", kid: "ec", ...o.dheader }, { iss: CLIENT, cnf: { jwk: o.cnf ?? DJWK }, iat: now - 10, exp: now + 3600, jti: crypto.randomUUID(), ...o.delegation }, o.dkey ?? ec.privateKey);
	return sign({ typ: "poppy-session+jwt", alg: "ES256", kid: thumb(DJWK), poppy_dlg: delegation, ...o.header },
		{ iss: CLIENT, aud: BASE, sid: "sid_1", sub: "usr_1", htm: method, htu: BASE + path.split("?")[0], iat: now, jti: crypto.randomUUID(), ...(token ? { ath: sha(token) } : {}), ...o.claims }, o.key ?? dk.privateKey);
}
const CHAT = "/poppy/conversations";

async function connected(t: TestContext, over: Record<string, string> = { MCP_VISITORS: "open" }) {
	const s = setup(t, over);
	const tok = await s.token({ ...await s.signIn(), ...signed() });
	assert.equal(tok.status, 200, tok.text);
	const access: string = tok.data.access_token;
	const send = (method: string, path: string, json?: unknown, o: Over & { token?: string | null; headers?: Record<string, string> } = {}) => {
		const token = o.token === undefined ? access : o.token;
		return s.call(method, path, { json, headers: { "poppy-session": sessionHeader(method, path, token, o), "poppy-version": "1.0", ...(token ? { authorization: `Bearer ${token}` } : {}), ...o.headers } });
	};
	const say = (id: string, text: string, conversation = "", extra: Record<string, unknown> = {}) => send("POST", conversation ? `${CHAT}/${conversation}/messages` : CHAT, { id, message: { author: { type: "agent" }, text, ...extra } });
	const read = async (conversation: string, q = "") => { const r = await send("GET", `${CHAT}/${conversation}/events${q}`); assert.equal(r.status, 200, r.text); return r.data; };
	const inbox = () => (s.DB.db.prepare("SELECT t.id, t.context_id, m.message_json FROM messages m JOIN tasks t ON t.id = m.task_id WHERE m.role = 'user' ORDER BY m.seq").all() as any[]).map((r) => ({ id: r.id, context: r.context_id, text: JSON.parse(r.message_json).parts[0].text as string }));
	const reply = async (task: string, text: string, state = "completed") => { const r = await s.call("POST", `/owner/tasks/${task}/reply`, { json: { text, state }, headers: { authorization: "Bearer owner-secret" } }); assert.equal(r.status, 200, r.text); };
	return { ...s, tok, access, send, say, read, inbox, reply };
}
const texts = (r: any) => r.events.filter((e: any) => e.type === "message").map((e: any) => `${e.message.role}/${e.message.author.type}: ${e.message.text ?? ""}`);

test("discovery lists the public page, the chat API and conversations that need sign-in", async (t) => {
	const s = setup(t), p = (await s.call("GET", "/.well-known/poppy.json")).data;
	assert.deepEqual(p.web, {});
	assert.deepEqual(p.agent.protocols.map((x: any) => [x.type, x.endpoint, x.access]), [["poppy", BASE + CHAT, "signed_in"]]);
	const api = await s.call("GET", "/poppy/openapi.json");
	assert.deepEqual([api.status, api.data.openapi, api.data.servers], [200, "3.1.0", [{ url: BASE }]]);
	assert.deepEqual(Object.keys(api.data.paths), ["/poppy/api/messages", "/poppy/api/conversations/{conversationId}"]);
	assert.deepEqual(Object.keys(api.data.components.securitySchemes.signIn.flows.authorizationCode.scopes), ["chat"]);
	const off = setup(t, { MCP_VISITORS: "off" });
	for (const path of ["/poppy/openapi.json", CHAT, "/poppy/api/messages"]) assert.equal((await off.call(path === CHAT ? "POST" : "GET", path)).status, 404, path);
});

test("each endpoint takes only its own token, and both tokens live side by side", async (t) => {
	const s = await connected(t);
	assert.equal(await s.ping(s.access), 401, "the default token is not for /mcp");
	const mcp = await s.token({ grant_type: "refresh_token", refresh_token: s.tok.data.refresh_token, resource: `${BASE}/mcp`, ...signed() });
	assert.equal(await s.ping(mcp.data.access_token), 200);
	assert.equal((await s.say("m1", "Hi")).status, 201, "the first token still works");
	const wrong = await s.send("POST", CHAT, { id: "m2" }, { token: mcp.data.access_token });
	assert.equal(wrong.status, 401);
	assert.match(wrong.headers.get("www-authenticate")!, /resource_metadata=".*invalid_token"/);
	assert.equal((await s.call("POST", "/oauth/revoke", { form: { token: s.access, ...signed() } })).status, 200);
	assert.deepEqual([await s.ping(mcp.data.access_token), (await s.say("m3", "Hi")).status], [401, 401], "revoking one ends the connection");
	const named = setup(t, { MCP_VISITORS: "open" }), only = await named.token({ ...await named.signIn({ resource: `${BASE}/mcp` }), ...signed() });
	assert.equal(await named.ping(only.data.access_token), 200, "a sign-in that named /mcp gets its token");
	assert.equal((await named.token({ grant_type: "refresh_token", refresh_token: only.data.refresh_token, resource: BASE, ...signed() })).data.error, "invalid_target");
});

test("the Session header must prove the agent, its user and this very request", async (t) => {
	const s = await connected(t), now = Math.floor(Date.now() / 1000), other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
	const bad: [string, Over][] = [
		["typ", { header: { typ: "JWT" } }], ["alg", { header: { alg: "PS384" } }], ["kid", { header: { kid: thumb(other.publicKey.export({ format: "jwk" })) } }], ["no delegation", { header: { poppy_dlg: undefined } }],
		["aud", { claims: { aud: `${BASE}/` } }], ["aud list", { claims: { aud: [BASE] } }], ["htm", { claims: { htm: "GET" } }], ["htu", { claims: { htu: `${BASE}/poppy/api/messages` } }], ["host", { claims: { htu: `https://other.example.com${CHAT}` } }],
		["old", { claims: { iat: now - 200 } }], ["future", { claims: { iat: now + 200 } }], ["sid", { claims: { sid: "a b" } }], ["no sub", { claims: { sub: undefined } }], ["no jti", { claims: { jti: undefined } }],
		["no ath", { claims: { ath: undefined } }], ["ath", { claims: { ath: sha("x") } }], ["iss", { claims: { iss: `${HOST}/other.json` }, delegation: { iss: `${HOST}/other.json` } }],
		["session key", { key: other.privateKey }], ["delegation key", { dkey: other.privateKey }], ["delegation typ", { dheader: { typ: "JWT" } }], ["delegation iss", { delegation: { iss: "https://x.example/a" } }],
		["delegation expired", { delegation: { iat: now - 100, exp: now - 1 } }], ["delegation too long", { delegation: { exp: now + 90_000 } }], ["delegation kid", { dheader: { kid: "nope" } }], ["private cnf", { cnf: dk.privateKey.export({ format: "jwk" }) }],
	];
	for (const [why, o] of bad) {
		const r = await s.send("POST", CHAT, { id: "x", message: { author: { type: "agent" }, text: "Hi" } }, o);
		assert.deepEqual([r.status, r.data.error], [400, "invalid_session"], why);
	}
	assert.deepEqual((await s.call("POST", CHAT, { json: {}, headers: { authorization: `Bearer ${s.access}` } })).data.error, "invalid_session", "a token alone is not enough");
	for (const v of ["", "0.4", "2.0"]) assert.equal((await s.send("POST", CHAT, {}, { headers: { "poppy-version": v } })).data.error, "version_unsupported", v);
	const before = s.fetched.length, out = await s.send("POST", CHAT, { id: "x", message: { author: { type: "agent" }, text: "Hi" } }, { token: null });
	assert.deepEqual([out.status, out.headers.get("www-authenticate"), s.fetched.length - before], [401, 'Bearer scope="chat"', 0], "signed out: a challenge, and no key lookup");
	assert.equal(s.inbox().length, 0);
	assert.equal((await s.send("POST", `${CHAT}?access_token=x`, {})).data.error, "invalid_request");
	delete s.served["/jwks.json"];
	assert.equal((await s.say("m1", "Hi")).status, 503, "unreachable keys are temporary");
});

test("a conversation: messages reach the inbox once, and the reply comes back as an event", async (t) => {
	const s = await connected(t);
	const body = { id: "m1", message: { author: { type: "agent" }, text: "Can you help?", data: { order: 7 }, context: { locale: "cs-CZ", user_available: true }, role: "company", id: "fake" } };
	const first = await s.send("POST", CHAT, body), id = first.data.conversation_id;
	assert.deepEqual([first.status, Object.keys(first.data)], [201, ["conversation_id"]]);
	assert.deepEqual((await s.send("POST", CHAT, body)).data, first.data, "a retry");
	assert.equal((await s.say("m1", "Other")).data.error, "request_id_conflict");
	assert.equal((await s.send("POST", `${CHAT}/${id}/messages`, body)).data.error, "request_id_conflict");
	assert.equal(s.inbox().length, 1);
	assert.equal(s.inbox()[0].text, 'Can you help?\n\nDetails: {"order":7}\n\n[Written by the personal agent of Jane Doe. Language: cs-CZ. Jane Doe can answer questions right now.]');
	const one = await s.read(id);
	assert.deepEqual([texts(one), one.working, one.handoff, one.responder, one.closed, one.has_more], [["user/agent: Can you help?"], true, "none", "agent", false, false]);
	assert.deepEqual([one.events[0].message.id, one.events[0].message.data], ["m1", { order: 7 }]);
	await s.reply(s.inbox()[0].id, "Yes. Which one?", "input-required");
	const two = await s.read(id, `?cursor=${one.cursor}&wait=5`);
	assert.deepEqual([texts(two), two.working], [["company/agent: Yes. Which one?"], false]);
	const human = await s.send("POST", `${CHAT}/${id}/messages`, { id: "m2", message: { author: { type: "human" }, text: "The blue one", as_of_cursor: two.cursor, context: { locale: null } } });
	assert.deepEqual([human.status, human.data], [202, { conversation_id: id }]);
	assert.match(s.inbox()[1].text, /^The blue one\n\n\[Written by Jane Doe, not by their agent\. Jane Doe can answer/);
	assert.deepEqual([s.inbox()[1].context, s.inbox()[1].id], [s.inbox()[0].context, s.inbox()[0].id], "the question is answered where it was asked");
	const quiet = await s.send("POST", `${CHAT}/${id}/messages`, { id: "m3", message: { author: { type: "agent" }, context: { user_available: false } } });
	assert.deepEqual([quiet.status, s.inbox().length], [202, 2], "context alone reaches nobody");
	const all = await s.read(id);
	assert.equal(new Set(all.events.map((e: any) => e.id)).size, all.events.length);
	assert.equal(all.events.length, 4);
	assert.deepEqual((await s.read(id, `?cursor=${all.cursor}`)).events, []);
	s.DB.db.prepare("UPDATE poppy_conversations SET delivered_ms = 1").run();
	const late = await s.read(id, `?cursor=${all.cursor}`);
	assert.equal(late.working, false);
	assert.match(texts(late)[0], /^company\/agent: Test Agent received your message and will answer in this conversation/);
	assert.deepEqual((await s.read(id, `?cursor=${late.cursor}`)).events, [], "said once");
	await s.reply(s.inbox()[1].id, "Done");
	assert.deepEqual(texts(await s.read(id, `?cursor=${late.cursor}`)), ["company/agent: Done"]);
});

test("a conversation belongs to one agent, user and account; bad requests are refused before anything is stored", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Hi")).data.conversation_id;
	const other = await s.send("GET", `${CHAT}/${id}/events`, undefined, { claims: { sub: "usr_2" } });
	assert.deepEqual([other.status, other.data.error], [404, "conversation_not_found"]);
	const again = await s.token({ ...await s.signIn(), ...signed() });
	assert.equal((await s.send("GET", `${CHAT}/${id}/events`, undefined, { token: again.data.access_token })).status, 404, "another sign-in without an account");
	assert.equal((await s.send("GET", `${CHAT}/${id}/events`, undefined, { claims: { sid: "sid_2" } })).status, 200, "another Session");
	const m = { author: { type: "agent" }, text: "Hi" };
	const bad: [unknown, string][] = [[{ message: m }, "no id"], [{ id: "a b", message: m }, "id"], [{ id: "x".repeat(257), message: m }, "long id"], [{ id: "b1" }, "no message"], [{ id: "b2", message: { author: { type: "agent" } } }, "empty"],
		[{ id: "b3", message: { text: "Hi" } }, "no author"], [{ id: "b4", message: { ...m, text: 5 } }, "text"], [{ id: "b5", message: { ...m, data: [] } }, "data"], [[], "list"], [{ id: "b6", message: { ...m, text: "x".repeat(20_001) } }, "long text"]];
	for (const [body, why] of bad) assert.deepEqual([(await s.send("POST", CHAT, body)).data.error], ["invalid_request"], why);
	for (const q of ["?wait=-1", "?wait=1.5", "?wait=x"]) assert.equal((await s.send("POST", CHAT + q, { id: "w", message: m })).data.error, "invalid_request", q);
	assert.equal((await s.send("GET", `${CHAT}/${id}/events?cursor=evt_nope`)).data.error, "invalid_cursor");
	assert.equal((s.DB.db.prepare("SELECT COUNT(*) AS n FROM poppy_conversations").get() as any).n, 1);
	assert.equal(s.inbox().length, 1);
	assert.equal((await s.say("m2", "Hi")).status, 201);
	assert.equal((await s.say("m3", "Hi")).status, 201);
	const full = await s.say("m4", "Hi");
	assert.deepEqual([full.status, full.data.error, full.headers.get("retry-after")], [429, "too_many_unanswered", "60"]);
});

test("closing, handoff and Direct Conversations", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Hi")).data.conversation_id;
	const act = (path: string, rid: string) => s.send("POST", `${CHAT}/${path}`, { id: rid });
	assert.equal((await act(`${id}/handoff/cancel`, "h0")).status, 202);
	assert.equal((await act(`${id}/handoff`, "h1")).status, 202);
	const after = await s.read(id);
	assert.deepEqual(after.events.filter((e: any) => e.type === "state").map((e: any) => e.handoff), ["pending", "none"]);
	assert.match(texts(after).at(-1)!, /No person can take over here/);
	const direct = await s.send("POST", CHAT, { id: "d1", parent_conversation_id: id, message: { author: { type: "human" }, text: "It's me" } }), child = direct.data.conversation_id;
	assert.equal(direct.status, 201, direct.text);
	assert.match(s.inbox()[1].text, new RegExp(`This continues conversation ${s.inbox()[0].context}`));
	const blocked = await s.say("m2", "Hi", id);
	assert.deepEqual([blocked.status, blocked.data.error, blocked.data.conversation_id], [409, "direct_conversation_open", child]);
	const start = (over: object) => s.send("POST", CHAT, { id: crypto.randomUUID(), parent_conversation_id: id, message: { author: { type: "human" }, text: "Hi" }, ...over });
	assert.equal((await start({})).data.error, "direct_conversation_open");
	assert.equal((await start({ parent_conversation_id: child })).data.error, "invalid_request");
	assert.equal((await start({ parent_conversation_id: "cnv_nope" })).data.error, "conversation_not_found");
	assert.equal((await start({ user_requested_event_id: after.cursor })).data.error, "invalid_request");
	assert.equal((await act(`${child}/close`, "c1")).status, 202);
	assert.deepEqual((await s.read(id, `?cursor=${after.cursor}`)).events.map((e: any) => [e.type, e.conversation_id]), [["direct_opened", child], ["direct_closed", child]]);
	const second = (await start({})).data.conversation_id;
	assert.equal((await act(`${id}/close`, "c2")).status, 202);
	assert.equal((await act(`${id}/close`, "c3")).status, 202);
	const end = await s.read(id);
	assert.deepEqual([end.closed, end.working, end.events.at(-1).type, end.events.filter((e: any) => e.closed).length], [true, false, "state", 1]);
	assert.equal((await s.read(second)).closed, true, "closing the parent closes it too");
	for (const r of [await s.say("m9", "Hi", id), await act(`${id}/handoff`, "h9"), await act(`${id}/handoff/cancel`, "h8"), await start({})]) assert.deepEqual([r.status, r.data.error], [409, "conversation_closed"]);
	await s.reply(s.inbox()[0].id, "Too late");
	assert.doesNotMatch(JSON.stringify(await s.read(id)), /Too late/);
});

test("a person's address: replies are a person's, and a handoff waits for them", async (t) => {
	const s = await connected(t, { MCP_VISITORS: "open", AGENT_KIND: "person" });
	const r = await s.send("POST", `${CHAT}?wait=5`, { id: "m1", message: { author: { type: "agent" }, text: "Lunch?" } });
	assert.equal(r.status, 201);
	assert.deepEqual([r.data.working, r.data.events.length], [false, 2], "told at once that the answer comes later");
	const id = r.data.conversation_id;
	await s.send("POST", `${CHAT}/${id}/handoff`, { id: "h1" });
	assert.equal((await s.read(id)).handoff, "pending");
	await s.reply(s.inbox()[0].id, "Sure");
	const end = await s.read(id, `?cursor=${r.data.cursor}`);
	assert.deepEqual([end.handoff, end.responder, texts(end)], ["none", "human", ["company/human: Sure"]]);
	assert.deepEqual(end.events.map((e: any) => e.type), ["state", "state", "message"]);
});

test("a visitor the owner has to approve is told so, and nothing reaches the inbox before", async (t) => {
	const s = await connected(t, {});
	const r = await s.send("POST", `${CHAT}?wait=2`, { id: "m1", message: { author: { type: "agent" }, text: "Hi" } }), id = r.data.conversation_id;
	assert.match(texts(r.data)[1], /Waiting for the owner of Test Agent to approve/);
	assert.deepEqual([r.data.working, s.inbox().length], [false, 0]);
	const api = await s.send("POST", "/poppy/api/messages", { text: "Hi" });
	assert.deepEqual([api.status, api.data.error], [403, "approval_pending"]);
	const code = (s.DB.db.prepare("SELECT user_code FROM device_requests").get() as any).user_code;
	const ok = await s.call("POST", `/owner/pairing/${code}/approve`, { json: {}, headers: { authorization: "Bearer owner-secret" } });
	assert.equal(ok.status, 200, ok.text);
	assert.match(texts(await s.read(id, `?cursor=${r.data.cursor}`))[0], /approved the connection\. Send your message again/);
	assert.equal((await s.say("m2", "Hi again", id)).status, 202);
	assert.equal(s.inbox().length, 1);
	const label = (s.DB.db.prepare("SELECT label FROM peers WHERE source = 'visitor'").get() as any).label;
	assert.equal((await s.call("DELETE", `/owner/peers/${label}`, { headers: { authorization: "Bearer owner-secret" } })).status, 200);
	assert.ok([401, 403].includes((await s.send("GET", `${CHAT}/${id}/events`)).status), "a removed visitor reads nothing more");
});

test("the chat API sends once per Idempotency-Key and reads the answer", async (t) => {
	const s = await connected(t), headers = { "idempotency-key": "k1" };
	const a = await s.send("POST", "/poppy/api/messages", { text: "Hi" }, { headers });
	assert.deepEqual([a.status, a.data.status], [202, "waiting"]);
	assert.deepEqual((await s.send("POST", "/poppy/api/messages", { text: "Hi" }, { headers })).data, a.data);
	assert.equal(s.inbox().length, 1);
	await s.reply(s.inbox()[0].id, "Hello");
	const r = await s.send("GET", `/poppy/api/conversations/${a.data.conversationId}?wait=5`);
	assert.deepEqual([r.status, r.data.status, r.data.messages.at(-1)], [200, "answered", { from: "agent", text: "Hello" }]);
	assert.equal((await s.send("GET", "/poppy/api/conversations/nope")).status, 404);
	assert.equal((await s.send("POST", "/poppy/api/messages", { text: "Hi", conversationId: "nope" })).status, 404);
	assert.equal((await s.send("POST", "/poppy/api/messages", {})).status, 400);
	assert.equal((await s.send("GET", "/poppy/api/other")).status, 404);
});

test("deleting a conversation from the inbox deletes the personal agent's copy", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Secret plan")).data.conversation_id;
	const r = await s.call("POST", "/owner/purge", { json: { contexts: [s.inbox()[0].context] }, headers: { authorization: "Bearer owner-secret" } });
	assert.equal(r.status, 200, r.text);
	assert.equal((await s.send("GET", `${CHAT}/${id}/events`)).status, 404);
	assert.equal((s.DB.db.prepare("SELECT (SELECT COUNT(*) FROM poppy_events) + (SELECT COUNT(*) FROM poppy_requests) AS n").get() as any).n, 0);
});

test("two requests with one id at the same moment: only one is accepted, and what is recorded is what was delivered", async (t) => {
	const s = await connected(t);
	const opening = await Promise.all(["One", "Two"].map((text) => s.say("m1", text)));
	const refused = opening.find((r) => r.status !== 201)!;
	assert.deepEqual([opening.filter((r) => r.status === 201).length, refused.status, refused.data.error], [1, 409, "request_id_conflict"]);
	const id = opening.find((r) => r.status === 201)!.data.conversation_id;
	const later = await Promise.all(["Three", "Four"].map((text) => s.say("m2", text, id)));
	assert.deepEqual(later.map((r) => r.status).sort(), [202, 409]);
	const same = await Promise.all([1, 2].map(() => s.say("m3", "Same", id)));
	assert.ok(same.some((r) => r.status === 202) && same.every((r) => [202, 503].includes(r.status)), "a twin waits or gets the same answer");
	assert.equal((await s.say("m3", "Same", id)).status, 202);
	assert.equal(s.inbox().length, 3);
	const recorded = (await s.read(id)).events.filter((e: any) => e.message?.role === "user").map((e: any) => e.message.text);
	assert.deepEqual(recorded, s.inbox().map((m) => m.text.split("\n")[0]));
	const handoffs = await Promise.all([1, 2].map(() => s.send("POST", `${CHAT}/${id}/handoff`, { id: "h1" })));
	assert.ok(handoffs.some((r) => r.status === 202));
	assert.equal((await s.read(id)).events.filter((e: any) => e.type === "state").length, 2);
	const headers = { "idempotency-key": "k" };
	await s.reply(s.inbox()[0].id, "Ok");
	assert.equal((await s.send("POST", "/poppy/api/messages", { text: "A" }, { headers })).status, 202);
	assert.deepEqual([(await s.send("POST", "/poppy/api/messages", { text: "B" }, { headers })).data.error, s.inbox().length], ["request_id_conflict", 4]);
});

test("a request that was refused or cut off can be sent again with the same id", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Hi")).data.conversation_id;
	for (const m of ["m2", "m3"]) await s.say(m, "Hi", id);
	assert.equal((await s.say("m4", "Later", id)).status, 429);
	assert.equal((await s.say("m4", "Changed", id)).data.error, "request_id_conflict");
	await s.reply(s.inbox()[0].id, "Ok");
	assert.equal((await s.say("m4", "Later", id)).status, 202);
	assert.equal(s.inbox().length, 4);
	// cut off after the inbox stored the message
	s.DB.db.prepare("UPDATE poppy_requests SET done = 0 WHERE request_id = 'm4'").run();
	s.DB.db.prepare("DELETE FROM poppy_events WHERE source = 'request:m4'").run();
	assert.equal((await s.say("m4", "Later", id)).status, 503, "it may still be running");
	s.DB.db.prepare("UPDATE poppy_requests SET claimed_ms = 1 WHERE request_id = 'm4'").run();
	assert.equal((await s.say("m4", "Later", id)).status, 202);
	assert.equal(s.inbox().length, 4);
	assert.equal(texts(await s.read(id)).filter((x: string) => x === "user/agent: Later").length, 1);
	// the same, and the user's context changes before the retry
	s.DB.db.prepare("UPDATE poppy_requests SET done = 0, claimed_ms = 1 WHERE request_id = 'm4'").run();
	assert.equal((await s.send("POST", `${CHAT}/${id}/messages`, { id: "m5", message: { author: { type: "agent" }, context: { locale: "cs" } } })).status, 202);
	assert.equal((await s.say("m4", "Later", id)).status, 202);
	assert.equal(s.inbox().length, 4);
});

test("first messages that arrive together share one inbox conversation", async (t) => {
	const s = await connected(t);
	const id = (await s.send("POST", CHAT, { id: "m1", message: { author: { type: "agent" }, context: { locale: "cs" } } })).data.conversation_id;
	assert.deepEqual((await Promise.all(["m2", "m3"].map((m) => s.say(m, `Text ${m}`, id)))).map((r) => r.status), [202, 202]);
	const inbox = s.inbox();
	assert.deepEqual([inbox.length, new Set(inbox.map((m) => m.context)).size], [2, 1]);
	for (const m of inbox) await s.reply(m.id, `Re ${m.text.slice(0, 7)}`);
	assert.equal(texts(await s.read(id)).filter((x: string) => x.startsWith("company")).length, 2);
});

test("closing keeps an answer that wasn't read yet", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Hi")).data.conversation_id;
	const direct = (await s.send("POST", CHAT, { id: "d1", parent_conversation_id: id, message: { author: { type: "human" }, text: "Me" } })).data.conversation_id;
	const [first, second] = s.inbox();
	for (const task of [first, second]) for (let i = 0; i < 101; i++) await s.reply(task.id, `Update ${i}`, "working");
	await s.reply(first.id, "Parent answer");
	await s.reply(second.id, "Direct answer");
	assert.equal((await s.send("POST", `${CHAT}/${id}/close`, { id: "c1" })).status, 202);
	for (const [conversation, answer] of [[id, "Parent answer"], [direct, "Direct answer"]]) {
		const all: string[] = [];
		for (let r = await s.read(conversation); ; r = await s.read(conversation, `?cursor=${r.cursor}`)) {
			assert.equal(r.closed, true);
			all.push(...texts(r));
			if (!r.has_more) break;
		}
		assert.deepEqual([all.length, all.at(-1)], [103, `company/agent: ${answer}`]);
	}
});

test("a visitor the owner removed can't read or change even a closed conversation", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Hi")).data.conversation_id, open = (await s.say("m2", "Hi")).data.conversation_id;
	assert.equal((await s.send("POST", `${CHAT}/${id}/close`, { id: "c1" })).status, 202);
	const label = (s.DB.db.prepare("SELECT label FROM peers WHERE source = 'visitor'").get() as any).label;
	assert.equal((await s.call("DELETE", `/owner/peers/${label}`, { headers: { authorization: "Bearer owner-secret" } })).status, 200);
	for (const r of [await s.send("GET", `${CHAT}/${id}/events`), await s.send("POST", `${CHAT}/${open}/handoff`, { id: "h1" }), await s.send("POST", `${CHAT}/${open}/close`, { id: "c2" }),
		await s.send("POST", `${CHAT}/${open}/messages`, { id: "m3", message: { author: { type: "agent" }, context: { locale: "cs" } } }), await s.say("m1", "Hi")]) assert.ok([401, 403].includes(r.status), r.text);
});

test("a parent stays while its Direct Conversation is used, and both go when idle", async (t) => {
	const s = await connected(t), id = (await s.say("m1", "Hi")).data.conversation_id;
	const direct = (await s.send("POST", CHAT, { id: "d1", parent_conversation_id: id, message: { author: { type: "human" }, text: "Me" } })).data.conversation_id;
	const age = () => s.DB.db.prepare("UPDATE poppy_conversations SET updated_ms = 1").run();
	const left = async () => { await s.DB.batch(PoppyChat.forgetStmts(s.DB as any, { idleBefore: 1000 }) as any); return (s.DB.db.prepare("SELECT COUNT(*) AS n FROM poppy_conversations").get() as any).n; };
	age();
	assert.equal((await s.say("m2", "More", direct)).status, 202);
	assert.equal(await left(), 2);
	age();
	assert.equal(await left(), 0);
	assert.equal((s.DB.db.prepare("SELECT (SELECT COUNT(*) FROM poppy_events) + (SELECT COUNT(*) FROM poppy_requests) AS n").get() as any).n, 0);
});

test("a connection from before the two tokens keeps its /mcp access when it refreshes without a resource", async (t) => {
	const s = await connected(t);
	const refresh = async (refresh_token: string, extra: Record<string, string> = {}) => (await s.token({ grant_type: "refresh_token", refresh_token, ...extra, ...signed() })).data;
	const fresh = await refresh(s.tok.data.refresh_token);
	assert.equal(await s.ping(fresh.access_token), 401, "a new connection's default token is for the other endpoints");
	s.DB.db.prepare("UPDATE mcp_grants SET resource = NULL").run(); // what the migration leaves
	const old = await refresh(fresh.refresh_token);
	assert.equal(await s.ping(old.access_token), 200);
	const chat = await refresh(old.refresh_token, { resource: BASE });
	assert.equal((await s.send("POST", CHAT, { id: "m1", message: { author: { type: "agent" }, text: "Hi" } }, { token: chat.access_token })).status, 201);
	assert.equal(await s.ping((await refresh(chat.refresh_token)).access_token), 200);
});
