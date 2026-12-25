// Device-flow pairing (RFC 8628) end to end against the real Worker fetch handler, with D1 on node:sqlite and the
// wake webhook captured. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { VERSION } from "../src/version.ts";
import worker, { runOwnerRpc } from "../src/index.ts";
import { DASHBOARD_ACTOR_HEADER } from "../src/owner-rpc.ts";
import { resolveTenant } from "../src/tenancy.ts";
import * as P from "../src/pairing.ts";
import { wakeSummary, renderWake, type WakeEvent } from "../src/wake.ts";
import { d1 } from "./d1.ts";

const BASE = "https://agent.example.com";
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const PASSWORD = "correct horse battery staple";

const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const advance = (s: number) => { offset += s * 1000; };

async function passwordRecord(pw = PASSWORD) {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const hash = await P.pbkdf2(pw, salt, 100000);
	const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
	return { alg: "pbkdf2-sha256", iterations: 100000, salt: b64(salt), hash: b64(hash) };
}

function setup(over: Record<string, string> = {}) {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const env: any = { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", AGENT_NAME: "Test Inbox", WAKE_PRESET: "grok-bot",
		WAKE_WEBHOOK_URL: "https://hook.example.net/wake", WAKE_WEBHOOK_KEY: "hook-key", ...over };
	const wakes: any[] = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (url: any, init: any) => {
		wakes.push({ url: String(url), body: JSON.parse(init.body) });
		return new Response("ok");
	}) as any;
	const call = async (method: string, path: string, o: { form?: Record<string, string>; json?: any; headers?: Record<string, string>; ip?: string; cookie?: string; cf?: Record<string, unknown> } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": o.ip || "198.51.100.7", ...(o.headers || {}) };
		let body: string | undefined;
		if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
		if (o.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.json); }
		if (o.cookie) headers.cookie = o.cookie;
		const pending: Promise<unknown>[] = [];
		const req = new Request(BASE + path, { method, headers, body }) as any;
		if (o.cf) req.cf = o.cf;
		const res = await worker.fetch(req, env, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		const text = await res.text();
		let data: any = text;
		try { data = JSON.parse(text); } catch { /* html */ }
		return { status: res.status, headers: res.headers, data, text };
	};
	const owner = (method: string, path: string, json?: any) => call(method, path, { json, headers: { authorization: "Bearer owner-secret" } });
	const start = (form: Record<string, string> = { client_name: "Barry Bot", client_id: "barry", agent_card_url: "https://barry.example.org/.well-known/agent-card.json" }, ip?: string) =>
		call("POST", "/oauth/device_authorization", { form, ip });
	const poll = (device_code: string) => call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code } });
	/** GET the page (sets the CSRF cookie), then POST the decision with it. */
	const decidePage = async (userCode: string, password: string, decision: "approve" | "deny", ip?: string) => {
		const g = await call("GET", `/device?user_code=${userCode}`, { ip });
		const cookie = (g.headers.get("set-cookie") || "").split(";")[0];
		const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)?.[1] || cookie.split("=")[1];
		return call("POST", "/device", { form: { csrf, user_code: userCode, password, decision }, cookie, ip, headers: { origin: BASE } });
	};
	return { env, DB, wakes, call, owner, start, poll, decidePage, restore: () => { globalThis.fetch = origFetch; } };
}

test("device code entry posts a CSRF-protected lookup without making a pairing decision", async (t) => {
	const s = setup(); t.after(s.restore);
	const d = (await s.start()).data;
	const entry = await s.call("GET", "/device");
	assert.match(entry.text, /<form method="post" action="\/device">/);
	assert.doesNotMatch(entry.text, /method="get"|placeholder="WDJB-4827"|aria-invalid/);
	assert.match(entry.text, /placeholder="XXXX-0000"/);
	assert.match(entry.text, /spellcheck="false" autocomplete="off" autocapitalize="characters"/);
	assert.match(entry.text, /name="decision" value="lookup"/);
	const cookie = entry.headers.get("set-cookie")!.split(";")[0];
	const csrf = /name="csrf" value="([^"]+)"/.exec(entry.text)![1];
	const lookup = (code: string, overrides = {}) => s.call("POST", "/device", {
		form: { csrf, decision: "lookup", user_code: code }, cookie, headers: { origin: BASE }, ...overrides,
	});
	const page = await lookup(d.user_code.toLowerCase());
	assert.equal(page.status, 200, page.text);
	assert.equal(page.headers.get("location"), null, "no redirect puts the code in a URL");
	assert.match(page.text, /Barry Bot/);
	assert.match(page.text, /name="decision" value="deny"/);
	assert.doesNotMatch(page.text, /aria-invalid/);
	assert.equal((await s.poll(d.device_code)).data.error, "authorization_pending");
	assert.equal(s.DB.db.prepare("SELECT status FROM device_requests").get()!.status, "pending");
	assert.equal((await lookup(d.user_code, { cookie: "" })).status, 403);
	assert.equal((await lookup(d.user_code, { headers: { origin: "https://evil.example" } })).status, 403);
	assert.equal((await lookup(d.user_code, { form: { decision: "lookup", user_code: d.user_code } })).status, 403);
	const invalid = await lookup("<bad>");
	assert.equal(invalid.status, 200);
	assert.match(invalid.text, /value="&lt;bad&gt;"/);
	assert.match(invalid.text, /<input id="uc"[^>]*aria-invalid="true" aria-describedby="device-error"/);
	assert.match(invalid.text, /<p id="device-error" role="alert"[^>]*>Enter four consonants/);
	assert.equal((await lookup("BCDF-2345")).status, 404);
	advance(3601);
	const expired = await lookup(d.user_code);
	assert.equal(expired.status, 404);
	assert.match(expired.text, /aria-describedby="device-error"/);
	assert.match(expired.text, /expired/i);
});

test("POST code lookups keep the existing IP limit", async (t) => {
	// All lookups belong to one fixed window, even when CI runs across its wall-clock boundary.
	const previousNow = Date.now, now = Date.now();
	Date.now = () => now;
	t.after(() => { Date.now = previousNow; });
	const s = setup(); t.after(s.restore);
	const g = await s.call("GET", "/device");
	const cookie = g.headers.get("set-cookie")!.split(";")[0];
	const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)![1];
	const lookup = () => s.call("POST", "/device", { form: { csrf, decision: "lookup", user_code: "BCDF-2345" }, cookie, headers: { origin: BASE } });
	for (let i = 0; i < P.LIMITS.lookupsPerIp; i++) assert.equal((await lookup()).status, 404);
	const limited = await lookup();
	assert.match(limited.text, /Too many code lookups/);
	assert.match(limited.text, /<input id="uc"[^>]*aria-invalid="true" aria-describedby="device-error"/);
});

test("wrong approval passwords identify the password input and error text", async (t) => {
	const s = setup(); t.after(s.restore);
	assert.equal((await s.owner("PUT", "/owner/pairing/password", await passwordRecord())).status, 200);
	const d = (await s.start()).data;
	const page = await s.decidePage(d.user_code, "wrong password", "approve");
	assert.equal(page.status, 403);
	assert.match(page.text, /<input id="pw"[^>]*aria-invalid="true" aria-describedby="device-error"/);
	assert.match(page.text, /<p id="device-error" role="alert"[^>]*>Wrong password/);
});

test("HEAD answers like GET with an empty body, and a self-hosted card stays cached for 5 minutes", async (t) => {
	const s = setup();
	t.after(s.restore);
	const get = await s.call("GET", "/.well-known/agent-card.json");
	assert.equal(get.status, 200);
	assert.equal(get.headers.get("cache-control"), "public, max-age=300");
	const head = await s.call("HEAD", "/.well-known/agent-card.json");
	assert.equal(head.status, 200);
	assert.equal(head.text, "");
	assert.equal(head.headers.get("cache-control"), "public, max-age=300");
	assert.match(head.headers.get("content-type") ?? "", /^application\/json/);
	const legacy = await s.call("HEAD", "/.well-known/agent.json");
	assert.equal(legacy.status, 200);
	assert.equal(legacy.text, "");
	assert.equal(legacy.headers.get("cache-control"), "public, max-age=300");
	const health = await s.call("HEAD", "/health");
	assert.equal(health.status, 200);
	assert.equal(health.text, "");
	assert.match(health.headers.get("content-type") ?? "", /^application\/json/);
	const missing = await s.call("HEAD", "/no-such-route");
	assert.equal(missing.status, 404);
	assert.equal(missing.text, "");
	const owner = await s.call("HEAD", "/owner/peers");
	assert.equal(owner.status, 401);
	assert.equal(owner.text, "");
});

test("HEAD does not spend setup or pairing lookup limits", async (t) => {
	const s = setup();
	t.after(s.restore);
	const link = (await s.owner("POST", "/owner/pairing/password-link", {})).data;
	const path = new URL(link.url).pathname + new URL(link.url).search;
	const ip = "192.0.2.20";
	for (let i = 0; i < P.LIMITS.setupPerIp; i++) {
		const h = await s.call("HEAD", path, { ip });
		assert.equal(h.status, 200, h.text);
		assert.equal(h.text, "");
	}
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM pairing_rate WHERE key = ?").get(`setup:ip:${ip}`)!.n, 0);
	for (let i = 0; i < P.LIMITS.setupPerIp; i++) assert.equal((await s.call("GET", path, { ip })).status, 200);
	const blocked = await s.call("HEAD", path, { ip });
	assert.equal(blocked.status, 429);
	assert.equal(blocked.text, "");
	assert.equal((s.DB.db.prepare("SELECT count FROM pairing_rate WHERE key = ?").get(`setup:ip:${ip}`) as { count: number }).count, P.LIMITS.setupPerIp);
	assert.equal((await s.call("GET", path, { ip })).status, 429);

	const d = await s.start(undefined, "192.0.2.21");
	const look = `/device?user_code=${d.data.user_code}`;
	for (let i = 0; i < P.LIMITS.lookupsPerIp; i++) {
		const h = await s.call("HEAD", look, { ip: "192.0.2.21" });
		assert.equal(h.status, 200);
		assert.equal(h.text, "");
	}
	const page = await s.call("GET", look, { ip: "192.0.2.21" });
	assert.equal(page.status, 200);
	assert.match(page.text, /Barry Bot/);
	assert.equal(page.text.includes("Too many code lookups"), false);
});

test("pairing helpers: user codes, labels, requester text, params, password hashing", async () => {
	for (let i = 0; i < 200; i++) assert.match(P.newUserCode(), /^[BCDFGHJKLMNPQRSTVWXZ]{4}[2-9]{4}$/);
	assert.equal(P.formatUserCode("WDJB4827"), "WDJB-4827");
	assert.equal(P.normUserCode(" wdjb-4827 "), "WDJB4827");
	assert.equal(P.normUserCode("WDJB 4827"), "WDJB4827");
	for (const bad of ["WDJB-4801", "WXYZ-4827", "AEIO-2345", "WDJ-2345", "", 7]) assert.equal(P.normUserCode(bad), null, String(bad));
	assert.match(P.newDeviceCode(), /^[A-Za-z0-9_-]{43}$/);
	assert.equal(P.labelBase("Barry Bot (Hermes)", "x"), "Barry-Bot-Hermes");
	assert.equal(P.labelBase("  ***  ", "hermes.local"), "hermes-local");
	assert.equal(P.labelBase("", ""), "paired-agent");
	assert.equal(P.dedupeLabel("barry", new Set(["barry", "barry-2"])), "barry-3");
	assert.equal(P.cleanText("a\u202eb\nc\u0000d " + "x".repeat(100)).length, 64);
	assert.equal(P.cleanText("Barry\u202e\nBot"), "Barry Bot");
	assert.equal(P.cleanName("Barry\u202e\nBot"), "Barry Bot");
	assert.equal(P.cleanName("x".repeat(64)), "x".repeat(64));
	const long = P.cleanName("A Personal Agent With a Very Long and Descriptive Name That Goes On and On");
	assert.ok(long.length <= 64 && long.endsWith("…"), long);
	assert.equal(long, "A Personal Agent With a Very Long and Descriptive Name That…");
	assert.equal(P.cleanName("y".repeat(100)), "y".repeat(63) + "…");
	assert.equal(P.cleanCardUrl("https://a.example/.well-known/agent-card.json"), "https://a.example/.well-known/agent-card.json");
	for (const bad of ["http://a.example/", "https://u:p@a.example/", "javascript:alert(1)", "https://a.example/" + "x".repeat(300)]) assert.equal(P.cleanCardUrl(bad), "");
	assert.deepEqual(P.parseParams("client_name=A+B&client_id=x&client_id=y", "application/x-www-form-urlencoded"), { client_name: "A B", client_id: "x" });
	assert.deepEqual(P.parseParams('{"client_name":"A","n":1}', "application/json"), { client_name: "A" });
	assert.throws(() => P.parseParams("[1]", "application/json"));
	assert.equal(P.pairingMode(undefined), "human");
	assert.equal(P.pairingMode("AGENT"), "agent");
	assert.equal(P.pairingMode("off"), "off");
	assert.equal(P.pairingMode("yolo"), "human", "unknown values fall back to the safe mode");
	const rec = await passwordRecord();
	assert.equal(P.checkPasswordRecord(rec), "");
	assert.match(P.checkPasswordRecord({ ...rec, iterations: 1000 }), /iterations/);
	assert.match(P.checkPasswordRecord({ ...rec, hash: "AAAA" }), /32 bytes/);
	assert.equal(await P.verifyPassword(PASSWORD, rec as any), true);
	assert.equal(await P.verifyPassword(PASSWORD + "!", rec as any), false);
	assert.equal(await P.verifyPassword("", rec as any), false);
});

test("agent card, RFC 8414 metadata and the 401 hint advertise the device flow; bearer stays", async (t) => {
	const s = setup(); t.after(s.restore);
	const card = (await s.call("GET", "/.well-known/agent-card.json")).data;
	assert.deepEqual(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, "Bearer");
	const o = card.securitySchemes.pairing.oauth2SecurityScheme;
	assert.deepEqual(o.flows.deviceCode.deviceAuthorizationUrl, `${BASE}/oauth/device_authorization`);
	assert.deepEqual(o.flows.deviceCode.tokenUrl, `${BASE}/oauth/token`);
	assert.equal(typeof o.flows.deviceCode.scopes, "object");
	assert.equal(o.oauth2MetadataUrl, `${BASE}/.well-known/oauth-authorization-server`);
	assert.match(o.description, /RFC 8628[\s\S]*user_code[\s\S]*owner approves/);
	assert.deepEqual(card.securityRequirements, [{ schemes: { bearer: { list: [] } } }, { schemes: { pairing: { list: [] } } }]);
	assert.deepEqual(card.supportedInterfaces.map((i: any) => i.protocolVersion), ["1.0", "0.3"], "both bindings unchanged");

	const meta = await s.call("GET", "/.well-known/oauth-authorization-server");
	assert.equal(meta.status, 200);
	assert.deepEqual([meta.data.issuer, meta.data.device_authorization_endpoint, meta.data.token_endpoint], [BASE, `${BASE}/oauth/device_authorization`, `${BASE}/oauth/token`]);
	assert.deepEqual(meta.data.grant_types_supported, [GRANT, "authorization_code", "refresh_token"], "device flow + the MCP connector's grants");
	assert.deepEqual(meta.data.token_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);

	for (const [method, v] of [["message/send", "0.3"], ["SendMessage", "1.0"]]) {
		const r = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method, params: { message: {} } }, headers: { "a2a-version": v } });
		assert.equal(r.status, 401);
		assert.equal(r.headers.get("www-authenticate"), `Bearer realm="a2a", resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
		assert.equal(r.data.id, 1, "the JSON-RPC id is echoed");
		assert.equal(r.data.error.code, -32000);
		assert.match(r.data.error.message, /device flow \(RFC 8628\): POST client_name and agent_card_url to https:\/\/agent\.example\.com\/oauth\/device_authorization/);
		assert.equal(r.data.error.data.pairing.device_authorization_endpoint, `${BASE}/oauth/device_authorization`);
		assert.equal(r.data.error.data.pairing.token_endpoint, `${BASE}/oauth/token`);
		assert.equal(r.data.error.data.pairing.grant_type, GRANT);
		assert.equal(r.data.error.data.pairing.cli, `npx -y a2a-exposed@latest connect ${BASE}`, "npx, latest, no global install");
	}
	const bad = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: "req-7", method: "SendMessage", params: {} }, headers: { authorization: "Bearer nope" } });
	assert.equal(bad.headers.get("www-authenticate"), `Bearer realm="a2a", resource_metadata="${BASE}/.well-known/oauth-protected-resource", error="invalid_token", error_description="the bearer token is not valid (revoked, rotated or mistyped)"`);
	assert.equal(bad.data.id, "req-7");
	assert.match(bad.data.error.message, /^Unauthorized: the bearer token is not valid \(revoked, rotated or mistyped\)\. Get a new one with the OAuth 2\.0 device flow/);
	const garbage = await s.call("POST", "/", { headers: { "content-type": "application/json" } });
	assert.equal(garbage.data.id, null, "no parseable body: id null");
	// RFC 9728 metadata names the authorization server
	const prm = await s.call("GET", "/.well-known/oauth-protected-resource");
	assert.equal(prm.status, 200);
	assert.deepEqual([prm.data.resource, prm.data.authorization_servers, prm.data.bearer_methods_supported], [BASE, [BASE], ["header"]]);
});

test("/.well-known/agent.json serves an A2A 0.3 card (url, preferredTransport, protocolVersion); agent-card.json stays 1.0", async (t) => {
	const s = setup({ AGENT_SKILLS: JSON.stringify([{ id: "s1", name: "S1", description: "d" }]) }); t.after(s.restore);
	const old = (await s.call("GET", "/.well-known/agent.json")).data;
	assert.equal(old.protocolVersion, "0.3.0");
	assert.equal(old.url, `${BASE}/`);
	assert.equal(old.preferredTransport, "JSONRPC");
	assert.deepEqual(old.additionalInterfaces, [{ url: `${BASE}/`, transport: "JSONRPC" }]);
	assert.deepEqual([old.name, old.version], ["Test Inbox", "1.0.0"]);
	const { extensions, ...capabilities } = old.capabilities;
	assert.deepEqual(capabilities, { streaming: false, pushNotifications: true, stateTransitionHistory: false });
	assert.deepEqual(extensions.map((e: any) => e.uri), ["https://a2a.exposed/ext/chat/v1"], "the 0.3 card carries the 1.0 card's extensions");
	assert.deepEqual(old.securitySchemes.bearer, { type: "http", scheme: "bearer", description: old.securitySchemes.bearer.description });
	assert.deepEqual(Object.keys(old.securitySchemes), ["bearer"], "0.3 has no device-code OAuth flow");
	assert.match(old.securitySchemes.bearer.description, /device-flow pairing described at https:\/\/agent\.example\.com\/\.well-known\/agent-card\.json/);
	assert.deepEqual(old.security, [{ bearer: [] }]);
	assert.deepEqual(old.skills, [{ id: "s1", name: "S1", description: "d", tags: [] }], "0.3 requires tags");
	assert.equal(old.supportedInterfaces, undefined, "no 1.0-only fields");
	const card = (await s.call("GET", "/.well-known/agent-card.json")).data;
	assert.equal(card.url, undefined);
	assert.deepEqual(card.supportedInterfaces.map((i: any) => i.protocolVersion), ["1.0", "0.3"]);
	const off = setup({ PAIRING_APPROVAL: "off" }); t.after(off.restore);
	assert.deepEqual(Object.keys((await off.call("GET", "/.well-known/agent.json")).data.securitySchemes), ["bearer"]);
});

test("PAIRING_APPROVAL=off: no pairing scheme, endpoints 404, plain 401", async (t) => {
	// with MCP on (the default) the authorization server stays up for the connector, without the device flow
	const m = setup({ PAIRING_APPROVAL: "off" }); t.after(m.restore);
	const meta = await m.call("GET", "/.well-known/oauth-authorization-server");
	assert.equal(meta.status, 200);
	assert.equal(meta.data.device_authorization_endpoint, undefined);
	assert.deepEqual(meta.data.grant_types_supported, ["authorization_code", "refresh_token"]);
	for (const [mm, p] of [["POST", "/oauth/device_authorization"], ["GET", "/device"]]) assert.equal((await m.call(mm, p, mm === "POST" ? { form: {} } : {})).status, 404, p);
	assert.equal((await m.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: "x" } })).data.error, "unsupported_grant_type");
	m.restore();
	const s = setup({ PAIRING_APPROVAL: "off", MCP: "off" }); t.after(s.restore);
	const card = (await s.call("GET", "/.well-known/agent-card.json")).data;
	assert.deepEqual(Object.keys(card.securitySchemes), ["bearer"]);
	assert.deepEqual(card.securityRequirements, [{ schemes: { bearer: { list: [] } } }]);
	for (const [m, p] of [["GET", "/.well-known/oauth-authorization-server"], ["POST", "/oauth/device_authorization"], ["POST", "/oauth/token"], ["GET", "/device"]]) {
		const r = await s.call(m, p, m === "POST" ? { form: {} } : {});
		assert.equal(r.status, 404, p);
		assert.match(r.data.error_description, /disabled/);
	}
	const r = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "SendMessage", params: {} } });
	assert.equal(r.status, 401);
	assert.equal(r.data.error.data, undefined);
	assert.equal(s.wakes.length, 0);
	const a = await s.owner("POST", "/owner/pairing/WDJB-2345/approve");
	assert.equal(a.status, 404);
});

test("human approval: pending, slow_down, page approve with the password, single-use token", async (t) => {
	const s = setup(); t.after(s.restore);
	const st = await s.start({ client_name: 'Barry <script>alert(1)</script>', client_id: "barry", agent_card_url: "https://barry.example.org/.well-known/agent-card.json" });
	assert.equal(st.status, 200);
	assert.equal(st.headers.get("cache-control"), "no-store");
	const d = st.data;
	assert.match(d.device_code, /^[A-Za-z0-9_-]{43}$/);
	assert.match(d.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[2-9]{4}$/);
	assert.equal(d.verification_uri, `${BASE}/device`);
	assert.equal(d.verification_uri_complete, `${BASE}/device?user_code=${d.user_code}`);
	assert.deepEqual([d.expires_in, d.interval], [3600, 5]);
	// the device code is stored hashed only
	const row: any = s.DB.db.prepare("SELECT * FROM device_requests").get();
	assert.notEqual(row.device_hash, d.device_code);
	assert.ok(!JSON.stringify(row).includes(d.device_code));

	// the wake: kind pairing_request with the code and the link; the agent is told to ask its human
	assert.equal(s.wakes.length, 1);
	const w = s.wakes[0].body;
	assert.equal(w.kind, "pairing_request");
	assert.equal(w.hint, "npx -y a2a-exposed@latest pair list");
	assert.deepEqual([w.pairing.userCode, w.pairing.verificationUriComplete, w.pairing.approval, w.pairing.clientId], [d.user_code, d.verification_uri_complete, "human", "barry"]);
	assert.equal(w.pairing.agentCardUrl, "https://barry.example.org/.well-known/agent-card.json");
	assert.equal("manageUrl" in w.pairing, false);
	assert.match(w.pairing.instructions, /never approve on your own[\s\S]*give them this link/);
	assert.equal(w.pairing.passwordSet, false);
	assert.match(w.pairing.instructions, /Approval password: not set[\s\S]*pair set-password --web/);

	let p = await s.poll(d.device_code);
	assert.deepEqual([p.status, p.data.error, p.data.error_description], [400, "authorization_pending", "waiting for the agent owner to approve"]);
	p = await s.poll(d.device_code);
	assert.deepEqual([p.status, p.data.error], [400, "slow_down"], "polled again at once");
	assert.match(p.data.error_description, /at least 10 seconds/);
	advance(6);
	p = await s.poll(d.device_code);
	assert.equal(p.data.error, "slow_down", "the interval grew to 10 s");
	assert.match(p.data.error_description, /at least 15 seconds/, "and grows by 5 s on every slow_down (RFC 8628 §3.5)");
	advance(16);
	assert.equal((await s.poll(d.device_code)).data.error, "authorization_pending");

	const list = await s.owner("GET", "/owner/pairing");
	assert.deepEqual([list.data.mode, list.data.passwordSet, list.data.pending.length, list.data.pending[0].userCode], ["human", false, 1, d.user_code]);

	// the page: escaped requester text, strict CSP, no caching; no password yet -> how to set one
	let g = await s.call("GET", `/device?user_code=${d.user_code.toLowerCase()}`);
	assert.equal(g.status, 200);
	assert.ok(!g.text.includes("<script>") && g.text.includes("Barry &lt;script&gt;"));
	assert.ok(g.text.includes("https://barry.example.org/.well-known/agent-card.json") && g.text.includes("198.51.100.7"));
	assert.match(g.text, /198\.51\.100\.7 \(IP address of the machine that asked to connect\)/);
	assert.match(g.text, /token revoke Barry-script-alert-1-scr/);
	assert.ok(!g.text.includes("&lt;label&gt;"));
	assert.match(g.headers.get("content-security-policy")!, /^default-src 'none'; style-src 'nonce-[A-Za-z0-9_-]+'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/);
	assert.equal(g.headers.get("cache-control"), "no-store");
	assert.equal(g.headers.get("x-frame-options"), "DENY");
	assert.match(g.headers.get("set-cookie")!, /^a2a_device_csrf=[A-Za-z0-9_-]{24}; Path=\/device; Secure; HttpOnly; SameSite=Strict/);
	assert.ok(!/<script|src=|href=/i.test(g.text), "no scripts or external assets");
	assert.match(g.text, /No approval password is set yet[\s\S]*npx -y a2a-exposed@latest pair set-password/);
	assert.ok(!g.text.includes('name="password"'));
	assert.equal((await s.decidePage(d.user_code, PASSWORD, "approve")).status, 409);

	assert.equal((await s.owner("PUT", "/owner/pairing/password", { ...(await passwordRecord()), iterations: 1000 })).status, 400);
	assert.equal((await s.owner("PUT", "/owner/pairing/password", await passwordRecord())).status, 200);
	g = await s.call("GET", `/device?user_code=${d.user_code}`);
	assert.ok(g.text.includes('name="password"') && g.text.includes('value="approve"') && g.text.includes('value="deny"'));

	// CSRF: no cookie, or another site's Origin -> refused without checking the password
	const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)![1];
	let r = await s.call("POST", "/device", { form: { csrf, user_code: d.user_code, password: PASSWORD, decision: "approve" } });
	assert.equal(r.status, 403);
	assert.match(r.text, /expired or came from another site/);
	r = await s.call("POST", "/device", { form: { csrf, user_code: d.user_code, password: PASSWORD, decision: "approve" }, cookie: `a2a_device_csrf=${csrf}`, headers: { origin: "https://evil.example" } });
	assert.equal(r.status, 403);

	r = await s.decidePage(d.user_code, "wrong password", "approve");
	assert.equal(r.status, 403);
	assert.match(r.text, /Wrong password\. 4 attempts left for this code\./);
	r = await s.decidePage(d.user_code, PASSWORD, "approve");
	assert.equal(r.status, 200, r.text);
	assert.match(r.text, /Approved\. Barry &lt;script&gt;alert\(1\)&lt;\/script&gt; can now collect its token \(label &quot;Barry-script-alert-1-scr&quot;\)/);
	assert.match(r.text, /You can close this page/);
	assert.doesNotMatch(r.text, /name="user_code"/);

	advance(11);
	p = await s.poll(d.device_code);
	assert.equal(p.status, 200);
	assert.equal(p.headers.get("cache-control"), "no-store");
	assert.deepEqual(Object.keys(p.data).sort(), ["access_token", "peer_label", "token_type"]);
	assert.equal(p.data.peer_label, "Barry-script-alert-1-scr");
	assert.equal(p.data.token_type, "Bearer");
	assert.match(p.data.access_token, /^a2aow_[A-Za-z0-9_-]{43}$/);
	// single use: the device code is gone
	advance(11);
	assert.deepEqual([(await s.poll(d.device_code)).data.error], ["invalid_grant"]);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM device_requests").get()!.n, 0);

	// the token is a normal peer token
	const rpc = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "nope" } }, headers: { authorization: `Bearer ${p.data.access_token}`, "a2a-version": "1.0" } });
	assert.equal(rpc.status, 200);
	assert.equal(rpc.data.error.code, -32001, "authenticated: task not found");
	const peers = (await s.owner("GET", "/owner/peers")).data;
	assert.equal(peers.length, 1);
	assert.deepEqual([peers[0].label, peers[0].source, peers[0].user_code, peers[0].client_name], ["Barry-script-alert-1-scr", "pairing", d.user_code, "Barry <script>alert(1)</script>"]);
	assert.ok(!JSON.stringify(s.DB.db.prepare("SELECT * FROM peers").all()).includes(p.data.access_token), "stored hashed");
	// revocation works as for any token
	await s.owner("DELETE", `/owner/peers/${peers[0].label}`);
	assert.equal((await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }, headers: { authorization: `Bearer ${p.data.access_token}` } })).status, 401);
});

test("human mode: the owner token approves and denies; the device poll returns the token; agent and anonymous calls are refused", async (t) => {
	const lines: string[] = [];
	const orig = console.log;
	console.log = (...args: unknown[]) => { lines.push(args.map((part) => String(part)).join(" ")); orig(...args); };
	t.after(() => { console.log = orig; });
	const s = setup(); t.after(s.restore);
	const st = await s.start({ client_name: "Barry Bot", client_id: "barry" }, "203.0.113.70");
	assert.equal(st.status, 200, JSON.stringify(st.data));
	const d = st.data;
	const anon = await s.call("POST", `/owner/pairing/${d.user_code}/approve`);
	assert.equal(anon.status, 401);
	const peerTok = "a2aow_" + "c".repeat(43);
	const agent = await s.call("POST", `/owner/pairing/${d.user_code}/approve`, { headers: { authorization: `Bearer ${peerTok}`, [DASHBOARD_ACTOR_HEADER]: "human" } });
	assert.equal(agent.status, 401);
	const headerOnly = await s.call("POST", `/owner/pairing/${d.user_code}/approve`, { headers: { [DASHBOARD_ACTOR_HEADER]: "human" } });
	assert.equal(headerOnly.status, 401);
	const rpc = await runOwnerRpc(resolveTenant(s.env), { waitUntil() {}, passThroughOnException() {} }, {
		accountId: "acct_owner", method: "POST", path: `/owner/pairing/${d.user_code}/approve`, actor: "human",
	});
	assert.equal(rpc.status, 404);
	assert.equal((await s.owner("GET", "/owner/pairing")).data.pending.length, 1, "an in-process host call does not approve a self-hosted Worker");

	const approved = await s.call("POST", `/owner/pairing/${d.user_code}/approve`, {
		headers: { authorization: "Bearer owner-secret", [DASHBOARD_ACTOR_HEADER]: "human" },
	});
	assert.equal(approved.status, 200, JSON.stringify(approved.data));
	assert.equal(approved.data.decision, "approved");
	const decided = s.DB.db.prepare("SELECT decided_by, status FROM device_requests WHERE user_code = ?").get(d.user_code.replace("-", "")) as { decided_by: string; status: string };
	assert.equal(decided.decided_by, "owner");
	assert.equal(decided.status, "approved");
	const logged = lines.find((line) => line.includes('"event":"pairing_approved"')) ?? "";
	assert.match(logged, /"by":"owner"/);
	assert.equal(logged.includes('"by":"human"'), false);
	const polled = await s.poll(d.device_code);
	assert.equal(polled.status, 200, JSON.stringify(polled.data));
	assert.match(polled.data.access_token, /^a2aow_[A-Za-z0-9_-]{43}$/);
	assert.equal(polled.data.token_type, "Bearer");
	assert.equal(polled.data.peer_label, "Barry-Bot");

	const deny = (await s.start(undefined, "203.0.113.71")).data;
	const denied = await s.owner("POST", `/owner/pairing/${deny.user_code}/deny`);
	assert.equal(denied.status, 200, JSON.stringify(denied.data));
	assert.equal(denied.data.decision, "denied");
	const denyRow = s.DB.db.prepare("SELECT decided_by FROM device_requests WHERE user_code = ?").get(deny.user_code.replace("-", "")) as { decided_by: string };
	assert.equal(denyRow.decided_by, "owner");
	const deniedPoll = await s.poll(deny.device_code);
	assert.deepEqual([deniedPoll.data.error, deniedPoll.data.error_description], ["access_denied", "the agent owner denied this request"]);
});

test("a pairing label comes from the client name, a second one is suffixed, and inbox from uses it", async (t) => {
	const lines: string[] = [];
	const orig = console.log;
	console.log = (...args: unknown[]) => { lines.push(args.map((part) => String(part)).join(" ")); orig(...args); };
	t.after(() => { console.log = orig; });
	const s = setup({ PAIRING_APPROVAL: "agent" }); t.after(s.restore);
	const first = (await s.start({ client_name: "tester-alpha", client_id: "other-alias" }, "203.0.113.40")).data;
	const approved = await s.call("POST", `/owner/pairing/${first.user_code}/approve`, { headers: { authorization: "Bearer owner-secret", [DASHBOARD_ACTOR_HEADER]: "human" } });
	assert.equal(approved.data.label, "tester-alpha");
	const decided = s.DB.db.prepare("SELECT decided_by FROM device_requests WHERE user_code = ?").get(first.user_code.replace("-", "")) as { decided_by: string };
	assert.equal(decided.decided_by, "agent");
	const logged = lines.find((line) => line.includes("pairing_approved"));
	assert.match(logged ?? "", /"by":"agent"/);
	assert.equal((logged ?? "").includes('"by":"human"'), false);
	const token = (await s.poll(first.device_code)).data.access_token;
	const sent = await s.call("POST", "/", {
		json: { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", parts: [{ text: "hello" }] } } },
		headers: { authorization: `Bearer ${token}`, "a2a-version": "1.0" },
	});
	assert.equal(sent.status, 200, JSON.stringify(sent.data));
	const inbox = await s.owner("GET", "/owner/inbox");
	assert.equal(inbox.data.length, 1);
	assert.equal(inbox.data[0].from, "tester-alpha");
	assert.equal(inbox.data[0].text, "hello");
	const second = (await s.start({ client_name: "tester-alpha", client_id: "another" }, "203.0.113.41")).data;
	assert.equal((await s.owner("POST", `/owner/pairing/${second.user_code}/approve`)).data.label, "tester-alpha-2");
});

test("labels are deduplicated; denied and expired requests; JSON bodies; bad requests", async (t) => {
	const s = setup({ PAIRING_APPROVAL: "agent" }); t.after(s.restore);
	await s.owner("POST", "/owner/peers", { label: "barry" });
	const a = (await s.start({ client_id: "barry" }, "203.0.113.1", )).data;
	const ok = await s.owner("POST", `/owner/pairing/${a.user_code}/approve`);
	assert.equal(ok.status, 200);
	assert.deepEqual([ok.data.decision, ok.data.label], ["approved", "barry-2"]);
	const b = (await s.call("POST", "/oauth/device_authorization", { json: { client_id: "barry" }, ip: "203.0.113.2" })).data;
	assert.equal((await s.owner("POST", `/owner/pairing/${b.user_code}/approve`)).data.label, "barry-3", "barry-2 is reserved by the approved request");
	assert.equal((await s.poll(a.device_code)).data.token_type, "Bearer");
	assert.equal((await s.owner("POST", `/owner/pairing/${a.user_code}/approve`)).status, 409, "already decided (and redeemed)");

	const c = (await s.start(undefined, "203.0.113.3")).data;
	const dn = await s.owner("POST", `/owner/pairing/${c.user_code}/deny`);
	assert.equal(dn.data.decision, "denied");
	assert.equal((await s.poll(c.device_code)).data.error, "access_denied");
	advance(6);
	assert.equal((await s.poll(c.device_code)).data.error, "invalid_grant", "reported once, then gone");

	const e = (await s.start(undefined, "203.0.113.4")).data;
	advance(P.EXPIRES_S + 1);
	assert.equal((await s.poll(e.device_code)).data.error, "expired_token");
	const expired = await s.owner("POST", `/owner/pairing/${e.user_code}/approve`);
	assert.equal(expired.status, 409);
	assert.match(expired.data.error, /Not found\. The code expired\. Ask the other agent to run connect again\./);
	const expiredPage = await s.call("GET", `/device?user_code=${e.user_code}`);
	assert.equal(expiredPage.status, 404);
	assert.match(expiredPage.text, /Not found\. The code expired\. Ask the other agent to run connect again\./);
	const unknown = await s.owner("POST", "/owner/pairing/BCDF-2345/deny");
	assert.equal(unknown.status, 409);
	assert.match(unknown.data.error, /Not found\. Ask the other agent to run connect again\./);
	const unknownPage = await s.call("GET", "/device?user_code=BCDF-2345");
	assert.equal(unknownPage.status, 404);
	assert.match(unknownPage.text, /Not found\. Ask the other agent to run connect again\./);
	assert.equal((await s.call("GET", "/device")).status, 200, "the empty code form stays 200");
	assert.equal((await s.call("GET", "/device?user_code=AEIO-0000")).status, 200, "a code that is not the WDJB-4827 shape stays 200");
	advance(3600);
	assert.equal((await s.poll(e.device_code)).data.error, "expired_token", "still expired_token an hour later (RFC 8628), not invalid_grant");
	advance(86400);
	await s.start(undefined, "203.0.113.5"); // cleanup runs on new requests
	assert.equal((await s.poll(e.device_code)).data.error, "invalid_grant", "forgotten a day after expiry");

	assert.equal((await s.call("POST", "/oauth/token", { form: { grant_type: "password", device_code: "x" } })).data.error, "unsupported_grant_type");
	assert.equal((await s.call("POST", "/oauth/token", { form: { grant_type: GRANT } })).data.error, "invalid_request");
	assert.equal((await s.poll("not-a-real-code")).data.error, "invalid_grant");
	const badCard = await s.start({ client_name: "x", agent_card_url: "http://insecure.example/card" }, "203.0.113.6");
	assert.deepEqual([badCard.status, badCard.data.error], [400, "invalid_request"]);
	assert.equal((await s.owner("POST", "/owner/pairing/AEIO-0000/approve")).status, 400);
});

test("wrong-password lockout: per code (request denied) and per IP (locked even with the right password)", async (t) => {
	const s = setup(); t.after(s.restore);
	await s.owner("PUT", "/owner/pairing/password", await passwordRecord());
	const a = (await s.start(undefined, "203.0.113.10")).data;
	for (let i = 4; i >= 1; i--) assert.match((await s.decidePage(a.user_code, `guess-${i}`, "approve", "192.0.2.1")).text, new RegExp(`${i} attempts? left`));
	const last = await s.decidePage(a.user_code, "guess-0", "approve", "192.0.2.1");
	assert.match(last.text, /Too many wrong attempts for this code: the request was denied/);
	assert.equal((await s.poll(a.device_code)).data.error, "access_denied");

	// per IP: 10 wrong passwords an hour (across codes), then even the right one is refused
	const b = (await s.start(undefined, "203.0.113.11")).data;
	const c = (await s.start(undefined, "203.0.113.12")).data;
	for (let i = 0; i < 4; i++) await s.decidePage(b.user_code, "nope", "approve", "192.0.2.1");
	for (let i = 0; i < 1; i++) await s.decidePage(c.user_code, "nope", "approve", "192.0.2.1");
	const locked = await s.decidePage(c.user_code, PASSWORD, "approve", "192.0.2.1");
	assert.equal(locked.status, 429);
	assert.match(locked.text, /Too many wrong passwords/);
	// another address still works; after the hour the first one does too
	assert.equal((await s.decidePage(c.user_code, PASSWORD, "deny", "192.0.2.2")).status, 200);
	advance(3600);
	const d2 = (await s.start(undefined, "203.0.113.13")).data;
	assert.equal((await s.decidePage(d2.user_code, PASSWORD, "approve", "192.0.2.1")).status, 200);
});

test("flood control: requests per IP and outstanding requests are capped (no flood of approval prompts)", async (t) => {
	const s = setup(); t.after(s.restore);
	for (let i = 0; i < 5; i++) assert.equal((await s.start(undefined, "198.51.100.50")).status, 200);
	const sixth = await s.start(undefined, "198.51.100.50");
	assert.deepEqual([sixth.status, sixth.data.error], [429, "slow_down"]);
	assert.equal(sixth.headers.get("retry-after"), "600");
	assert.equal(s.wakes.length, 5, "no wake for refused requests");
	for (let i = 0; i < 5; i++) assert.equal((await s.start(undefined, `198.51.100.${60 + i}`)).status, 200);
	const over = await s.start(undefined, "198.51.100.99");
	assert.equal(over.status, 429);
	assert.match(over.data.error_description, /too many pairing requests waiting/);
	// expiry frees the slots
	advance(P.EXPIRES_S + 1);
	assert.equal((await s.start(undefined, "198.51.100.99")).status, 200);
	// the page: code lookups per IP are capped (no enumerating pending requests)
	for (let i = 0; i < 30; i++) assert.doesNotMatch((await s.call("GET", "/device?user_code=BCDF-2345", { ip: "192.0.2.77" })).text, /Too many code lookups/);
	assert.match((await s.call("GET", "/device?user_code=BCDF-2345", { ip: "192.0.2.77" })).text, /Too many code lookups from this address/);
	assert.doesNotMatch((await s.call("GET", "/device?user_code=BCDF-2345", { ip: "192.0.2.78" })).text, /Too many code lookups/);
});

test("pairing wakes: summary for each preset; requester text only where previews are allowed", async () => {
	const ev: WakeEvent = { contextId: "pairing", taskId: "none", taskIds: [], from: "Barry", preview: "", kind: "pairing_request", publicUrl: BASE,
		pairing: { userCode: "WDJB-2345", verificationUriComplete: `${BASE}/device?user_code=WDJB-2345`, approval: "human", clientName: "Barry", clientId: "barry", agentCardUrl: "https://barry.example.org/card", expiresIn: 3600 } };
	const sum = wakeSummary(ev, "npx -y a2a-exposed@latest");
	assert.match(sum, /^A2A pairing request: an agent calling itself "Barry" \(claimed card: "https:\/\/barry\.example\.org\/card"\) asks to connect to your A2A endpoint \(code WDJB-2345, expires in 60 minutes\)\./);
	assert.match(sum, /never approve on your own\. Show them the code WDJB-2345 and give them this link: https:\/\/agent\.example\.com\/device\?user_code=WDJB-2345/);
	const agentSum = wakeSummary({ ...ev, pairing: { ...ev.pairing!, approval: "agent" } }, "a2a");
	assert.match(agentSum, /Only if they say yes, run `a2a pair approve WDJB-2345`; if they say no \(or don't answer\), `a2a pair deny WDJB-2345`/);
	const oc = (await renderWake({ preset: "openclaw-wake", url: "https://gw.example/hooks/wake", key: "k" }, ev))!;
	const text = JSON.parse(oc.body).text;
	assert.ok(!text.includes("Barry") && !text.includes("barry.example.org"), "trusted system event: no requester text");
	assert.match(text, /WDJB-2345/);
});

test("/device deny needs no password and runs no PBKDF2; an empty password on approve costs no attempt", async (t) => {
	const s = setup(); t.after(s.restore);
	await s.owner("PUT", "/owner/pairing/password", await passwordRecord());
	const a = (await s.start(undefined, "203.0.113.20")).data;
	const g = await s.call("GET", `/device?user_code=${a.user_code}`);
	assert.match(g.text, /<button name="decision" value="deny" type="submit" class="d" formnovalidate>Deny<\/button>/, "the browser skips the required password for Deny");
	// empty password on approve: refused without hashing or counting
	let r = await s.decidePage(a.user_code, "", "approve");
	assert.equal(r.status, 400);
	assert.match(r.text, /Enter the approval password to approve/);
	assert.equal((s.DB.db.prepare("SELECT failed_attempts FROM device_requests").get() as any).failed_attempts, 0);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM pairing_rate WHERE key LIKE 'pw:%'").get()!.n, 0, "no wrong-password counter touched");
	// deny with no password at all
	const realPbkdf2 = crypto.subtle.deriveBits;
	let derived = 0;
	(crypto.subtle as any).deriveBits = (...x: any[]) => { derived++; return (realPbkdf2 as any).apply(crypto.subtle, x); };
	try { r = await s.decidePage(a.user_code, "", "deny"); } finally { (crypto.subtle as any).deriveBits = realPbkdf2; }
	assert.equal(r.status, 200, r.text);
	assert.match(r.text, /Denied\. Barry Bot gets no token\./);
	assert.match(r.text, /You can close this page/);
	assert.doesNotMatch(r.text, /name="user_code"/);
	assert.equal(derived, 0, "no PBKDF2 for a deny");
	assert.equal((await s.poll(a.device_code)).data.error, "access_denied");
	// CSRF still applies to deny
	const b = (await s.start(undefined, "203.0.113.21")).data;
	r = await s.call("POST", "/device", { form: { csrf: "x".repeat(24), user_code: b.user_code, decision: "deny" }, cookie: `a2a_device_csrf=${"y".repeat(24)}` });
	assert.equal(r.status, 403);
	// denies count against the per-IP lookup limit (no enumerating codes through deny)
	for (let i = 0; i < 30; i++) await s.decidePage("BCDF-2345", "", "deny", "192.0.2.90");
	r = await s.decidePage(b.user_code, "", "deny", "192.0.2.90");
	assert.equal(r.status, 429);
	// without an approval password the page still offers Deny
	const s2 = setup(); t.after(s2.restore);
	const c = (await s2.start(undefined, "203.0.113.22")).data;
	const g2 = await s2.call("GET", `/device?user_code=${c.user_code}`);
	assert.match(g2.text, /pair set-password --web<\/code> and send you the one-time link/);
	assert.ok(!g2.text.includes('name="password"') && g2.text.includes('value="deny"'));
	assert.equal((await s2.decidePage(c.user_code, "", "deny")).status, 200);
});

test("re-pairing with the current token replaces it under the same label (no orphan token, no -2 label)", async (t) => {
	const s = setup({ PAIRING_APPROVAL: "agent" }); t.after(s.restore);
	const a = (await s.start(undefined, "203.0.113.30")).data;
	await s.owner("POST", `/owner/pairing/${a.user_code}/approve`);
	const first = (await s.poll(a.device_code)).data;
	assert.equal(first.peer_label, "Barry-Bot");
	// the requester sends its current token: the request is marked as a replacement
	const b = await s.call("POST", "/oauth/device_authorization", { form: { client_name: "Barry Bot", client_id: "barry" }, ip: "203.0.113.31", headers: { authorization: `Bearer ${first.access_token}` } });
	assert.equal(b.data.replaces_label, "Barry-Bot");
	assert.equal(s.wakes.at(-1).body.pairing.replacesLabel, "Barry-Bot");
	assert.equal((await s.owner("GET", "/owner/pairing")).data.pending[0].replacesLabel, "Barry-Bot");
	const g = await s.call("GET", `/device?user_code=${b.data.user_code}`);
	assert.match(g.text, /Replaces<\/th><td>the active token &quot;Barry-Bot&quot;/);
	const ok = await s.owner("POST", `/owner/pairing/${b.data.user_code}/approve`);
	assert.deepEqual([ok.data.label, ok.data.replaced], ["Barry-Bot", true]);
	const second = (await s.poll(b.data.device_code)).data;
	assert.deepEqual([second.peer_label, second.replaced], ["Barry-Bot", true]);
	const peers = (await s.owner("GET", "/owner/peers")).data;
	assert.deepEqual(peers.map((p: any) => [p.label, p.revoked_at, p.user_code]), [["Barry-Bot", null, b.data.user_code]], "one label, new code");
	const rpc = (tok: string) => s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }, headers: { authorization: `Bearer ${tok}` } });
	assert.equal((await rpc(first.access_token)).status, 401, "the old token stops working");
	assert.equal((await rpc(second.access_token)).status, 200);
	// a bogus bearer is ignored (ordinary request); a replaced token revoked meanwhile -> a new label
	const c = await s.call("POST", "/oauth/device_authorization", { form: { client_name: "Barry Bot" }, ip: "203.0.113.32", headers: { authorization: "Bearer nope" } });
	assert.equal(c.data.replaces_label, undefined);
	const d = await s.call("POST", "/oauth/device_authorization", { form: { client_name: "Barry Bot" }, ip: "203.0.113.33", headers: { authorization: `Bearer ${second.access_token}` } });
	await s.owner("POST", `/owner/pairing/${d.data.user_code}/approve`);
	await s.owner("DELETE", "/owner/peers/Barry-Bot");
	const third = (await s.poll(d.data.device_code)).data;
	assert.equal(third.replaced, undefined);
	assert.equal(third.peer_label, "Barry-Bot-2");
});

test("re-pairing: a rotate between request and redemption refuses the swap (old token cannot overwrite the new one)", async (t) => {
	const s = setup({ PAIRING_APPROVAL: "agent" }); t.after(s.restore);
	const a = (await s.start(undefined, "203.0.113.50")).data;
	await s.owner("POST", `/owner/pairing/${a.user_code}/approve`);
	const first = (await s.poll(a.device_code)).data;
	assert.equal(first.peer_label, "Barry-Bot");
	// start a replacement with the current (soon-to-be-compromised) token
	const b = await s.call("POST", "/oauth/device_authorization", { form: { client_name: "Barry Bot", client_id: "barry" }, ip: "203.0.113.51", headers: { authorization: `Bearer ${first.access_token}` } });
	assert.equal(b.data.replaces_label, "Barry-Bot");
	// the owner rotates the token before approving: the pending request still names Barry-Bot, but its hash no longer matches
	const rotated = (await s.owner("POST", "/owner/peers", { label: "Barry-Bot", rotate: true })).data;
	assert.ok(rotated.token && rotated.token !== first.access_token);
	const ok = await s.owner("POST", `/owner/pairing/${b.data.user_code}/approve`);
	assert.deepEqual([ok.data.label, ok.data.replaced], ["Barry-Bot-2", false], "downgrades to a new label");
	const second = (await s.poll(b.data.device_code)).data;
	assert.equal(second.peer_label, "Barry-Bot-2");
	assert.equal(second.replaced, undefined);
	const rpc = (tok: string) => s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }, headers: { authorization: `Bearer ${tok}` } });
	assert.equal((await rpc(rotated.token)).status, 200, "the rotated token still works");
	assert.equal((await rpc(first.access_token)).status, 401, "the old token stays dead");
	assert.equal((await rpc(second.access_token)).status, 200, "the pairing got a fresh label");
	const peers = (await s.owner("GET", "/owner/peers")).data.filter((p: any) => !p.revoked_at);
	assert.deepEqual(peers.map((p: any) => p.label).sort(), ["Barry-Bot", "Barry-Bot-2"]);
});

test("owner API: revoking an unknown or revoked label is a 404; rotate needs an existing label; off mode lists no stale requests", async (t) => {
	const s = setup(); t.after(s.restore);
	let r = await s.owner("DELETE", "/owner/peers/No-Such-Label");
	assert.deepEqual([r.status, r.data.revoked], [404, false]);
	assert.match(r.data.error, /no active token with label No-Such-Label/);
	await s.owner("POST", "/owner/peers", { label: "bob" });
	assert.deepEqual((await s.owner("DELETE", "/owner/peers/bob")).data, { revoked: true, label: "bob" });
	r = await s.owner("DELETE", "/owner/peers/bob");
	assert.equal(r.status, 404);
	assert.match(r.data.error, /already revoked/);
	r = await s.owner("POST", "/owner/peers", { label: "typo", rotate: true, mustExist: true });
	assert.equal(r.status, 404);
	assert.equal((await s.owner("POST", "/owner/peers", { label: "bob", rotate: true, mustExist: true })).status, 200, "a revoked label can be rotated back");
	await s.start(undefined, "203.0.113.40");
	assert.equal((await s.owner("GET", "/owner/pairing")).data.pending.length, 1);
	s.env.PAIRING_APPROVAL = "off";
	assert.deepEqual((await s.owner("GET", "/owner/pairing")).data.pending, []);
});

// ------------------------------------------------------------------ one-time password setup link (pair set-password --web)
async function setupFlow(s: ReturnType<typeof setup>, url: string, pw1: string, pw2 = pw1, o: { ip?: string; origin?: string; csrf?: string } = {}) {
	const path = new URL(url).pathname + new URL(url).search;
	const g = await s.call("GET", path, { ip: o.ip });
	const cookie = (g.headers.get("set-cookie") || "").split(";")[0];
	const csrf = o.csrf ?? /name="csrf" value="([^"]+)"/.exec(g.text)?.[1] ?? cookie.split("=")[1];
	const tok = new URL(url).searchParams.get("t")!;
	const post = await s.call("POST", "/device/setup", { form: { csrf, t: tok, password: pw1, password2: pw2 }, cookie, ip: o.ip, headers: { origin: o.origin ?? BASE } });
	return { get: g, post };
}

test("password setup link: one-time page sets the password (hashed on the Worker), then /device approves with it", async (t) => {
	const s = setup(); t.after(s.restore);
	const link = await s.owner("POST", "/owner/pairing/password-link", {});
	assert.equal(link.status, 200);
	assert.match(link.data.url, /^https:\/\/agent\.example\.com\/device\/setup\?t=[A-Za-z0-9_-]{43}$/);
	assert.equal(link.data.expiresIn, 900, "15 minutes by default");
	const stored = s.DB.db.prepare("SELECT value FROM settings WHERE key = 'password_setup'").get() as any;
	assert.ok(!stored.value.includes(new URL(link.data.url).searchParams.get("t")!), "only the token's hash is stored");
	assert.ok((await s.owner("GET", "/owner/pairing")).data.setupLinkExpiresAt);

	const { get, post } = await setupFlow(s, link.data.url, PASSWORD);
	assert.equal(get.status, 200);
	assert.match(get.headers.get("content-security-policy")!, /^default-src 'none'; style-src 'nonce-[A-Za-z0-9_-]+'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/);
	assert.equal(get.headers.get("cache-control"), "no-store");
	assert.ok(!/<script|src=/i.test(get.text), "no scripts or external assets");
	assert.match(get.text, /name="password" type="password" autocomplete="new-password" required minlength="12"/);
	assert.match(get.text, /name="password2"/);
	assert.match(get.text, /Repeat the password/);
	assert.match(get.text, /Use 12 to 1024 characters/);
	assert.match(get.text, /passphrase of several unrelated words/);
	assert.match(get.text, /expires in 15 min/);
	assert.equal(post.status, 200, post.text);
	assert.match(post.text, /Approval password set \(\d{4}-\d\d-\d\dT[^)]+\)/);
	assert.match(post.text, /<a href="\/device">approval page<\/a>/);
	assert.ok(!post.text.includes(PASSWORD), "the password is never echoed");
	const rec = JSON.parse((s.DB.db.prepare("SELECT value FROM settings WHERE key = 'approval_password'").get() as any).value);
	assert.deepEqual([rec.alg, rec.iterations, rec.setVia], ["pbkdf2-sha256", 100000, "web"]);
	assert.ok(!JSON.stringify(rec).includes(PASSWORD));
	const list = (await s.owner("GET", "/owner/pairing")).data;
	assert.deepEqual([list.passwordSet, list.passwordSetVia, list.passwordSetAt, list.setupLinkExpiresAt], [true, "web", rec.setAt, null]);

	// reuse: the link is burned
	const again = await setupFlow(s, link.data.url, "another password 123");
	assert.equal(again.get.status, 404);
	assert.match(again.get.text, /invalid, expired or already used/);
	assert.equal(again.post.status, 404);
	// the new password works on /device
	const a = (await s.start(undefined, "203.0.113.50")).data;
	assert.equal((await s.decidePage(a.user_code, PASSWORD, "approve")).status, 200);
	// a change: the page says a password exists
	const link2 = (await s.owner("POST", "/owner/pairing/password-link", { ttlSeconds: 120 })).data;
	assert.equal(link2.expiresIn, 120);
	const ch = await setupFlow(s, link2.url, "a brand new passphrase");
	assert.match(ch.get.text, /already set \(since /);
	assert.match(ch.post.text, /Approval password changed/);
});

test("password setup link: expiry, mismatch, too short, CSRF, a new link invalidates the old one, burn after 5 bad tries", async (t) => {
	const s = setup(); t.after(s.restore);
	assert.equal((await s.owner("POST", "/owner/pairing/password-link", { ttlSeconds: 5 })).status, 400, "TTL bounds");
	assert.equal((await s.owner("POST", "/owner/pairing/password-link", { ttlSeconds: 7200 })).status, 400);
	// expiry
	const exp = (await s.owner("POST", "/owner/pairing/password-link", {})).data;
	advance(901);
	assert.equal((await setupFlow(s, exp.url, PASSWORD)).get.status, 404);
	// a new link invalidates the old one
	const old = (await s.owner("POST", "/owner/pairing/password-link", {})).data;
	const cur = (await s.owner("POST", "/owner/pairing/password-link", {})).data;
	const o = await setupFlow(s, old.url, PASSWORD);
	assert.deepEqual([o.get.status, o.post.status], [404, 404]);
	// CSRF: another Origin, or a wrong token, is refused and changes nothing
	let r = await setupFlow(s, cur.url, PASSWORD, PASSWORD, { origin: "https://evil.example" });
	assert.equal(r.post.status, 403);
	assert.match(r.post.text, /expired or came from another site/);
	r = await setupFlow(s, cur.url, PASSWORD, PASSWORD, { csrf: "z".repeat(24) });
	assert.equal(r.post.status, 403);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'approval_password'").get()!.n, 0);
	// mismatch and too short: explained, nothing stored, password not echoed
	r = await setupFlow(s, cur.url, PASSWORD, PASSWORD + "!");
	assert.equal(r.post.status, 400);
	assert.match(r.post.text, /The two entries differ\. Nothing was changed\./);
	assert.ok(!r.post.text.includes(PASSWORD));
	r = await setupFlow(s, cur.url, "short", "short");
	assert.match(r.post.text, /Too short: use at least 12 characters/);
	for (let i = 0; i < 2; i++) await setupFlow(s, cur.url, "x", "y");
	r = await setupFlow(s, cur.url, "x", "y");
	assert.equal(r.post.status, 403);
	assert.match(r.post.text, /this link is now used up/, "the 5th bad submission burns the link");
	assert.equal((await setupFlow(s, cur.url, PASSWORD)).post.status, 404);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'approval_password'").get()!.n, 0);
	// pairing off: the link still works while MCP is on (the connector consent needs the password), not with both off
	s.env.PAIRING_APPROVAL = "off";
	assert.equal((await s.owner("POST", "/owner/pairing/password-link", {})).status, 200);
	assert.equal((await s.call("GET", "/device/setup?t=x", { ip: "192.0.2.201" })).status, 404, "reachable (unknown setup token)");
	s.env.MCP = "off";
	assert.equal((await s.owner("POST", "/owner/pairing/password-link", {})).status, 409);
	assert.equal((await s.call("GET", "/device/setup?t=x")).status, 404);
});

test("password setup link: page loads and submissions share a fixed IP limit that resets at the window boundary", async (t) => {
	// One millisecond before a known boundary: real D1/DO latency cannot move this clock.
	let now = Date.UTC(2026, 0, 1, 0, 9, 59, 999);
	t.mock.method(Date, "now", () => now);
	const s = setup(); t.after(s.restore);
	const link = (await s.owner("POST", "/owner/pairing/password-link", {})).data;
	const path = new URL(link.url).pathname + new URL(link.url).search;
	const ip = "192.0.2.200";
	for (let i = 0; i < 20; i++) {
		assert.equal((await s.call(i % 2 ? "POST" : "GET", "/device/setup?t=nope", { ip })).status, i % 2 ? 403 : 404);
	}
	assert.equal((await s.call("GET", path, { ip })).status, 429, "21st lookup in the same window is refused");
	assert.equal((await s.call("POST", path, { ip })).status, 429, "submissions use the same exhausted counter");
	now++;
	assert.equal((await s.call("GET", path, { ip })).status, 200, "the valid link works in the next window");
	for (let i = 1; i < 20; i++) assert.equal((await s.call("GET", "/device/setup?t=nope", { ip })).status, 404);
	assert.equal((await s.call("GET", path, { ip })).status, 429, "the new window has its own 20-request budget");
});

test("PBKDF2 iterations: stored per hash, tunable from 50,000 to 100,000; the web setup uses the deployment's count", async (t) => {
	assert.equal(P.pbkdf2Iterations(undefined), 100000);
	assert.equal(P.pbkdf2Iterations("60000"), 60000);
	assert.equal(P.pbkdf2Iterations("1000"), 100000, "out of range: the default");
	const rec = await passwordRecord();
	assert.equal(P.checkPasswordRecord({ ...rec, iterations: 50000 }), "");
	assert.match(P.checkPasswordRecord({ ...rec, iterations: 49999 }), /between 50000 and 100000/);
	const s = setup({ PBKDF2_ITERATIONS: "60000" }); t.after(s.restore);
	assert.equal((await s.owner("GET", "/owner/pairing")).data.pbkdf2Iterations, 60000);
	const link = (await s.owner("POST", "/owner/pairing/password-link", {})).data;
	await setupFlow(s, link.url, PASSWORD);
	const stored = JSON.parse((s.DB.db.prepare("SELECT value FROM settings WHERE key = 'approval_password'").get() as any).value);
	assert.equal(stored.iterations, 60000);
	const a = (await s.start(undefined, "203.0.113.60")).data;
	assert.equal((await s.decidePage(a.user_code, PASSWORD, "approve")).status, 200, "verification uses the stored count");
});

test("GET /: a browser gets an HTML landing page (strict nonce CSP, read-only script); curl/agents still get JSON", async (t) => {
	const s = setup({ AGENT_NAME: "Barry <b>& Co</b>", AGENT_DESCRIPTION: "Answers questions about <bricks>." }); t.after(s.restore);
	const h = await s.call("GET", "/", { headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" } });
	assert.equal(h.status, 200);
	assert.match(h.headers.get("content-type")!, /^text\/html/);
	const csp = h.headers.get("content-security-policy")!;
	assert.match(csp, /default-src 'none'/);
	assert.match(csp, /form-action 'none'/);
	assert.match(csp, /frame-ancestors 'none'/);
	assert.equal(h.headers.get("vary"), "accept, user-agent");
	assert.equal(h.headers.get("x-frame-options"), "DENY");
	assert.ok(!/<img|<iframe/i.test(h.text), "no external media");
	assert.equal((h.text.match(/<script /g) || []).length, 1);
	assert.match(h.text, /src="\/landing-webmcp\.js"/);
	const scriptNonce = /<script defer nonce="([^"]+)"/.exec(h.text)![1];
	assert.ok(h.headers.get("content-security-policy")!.includes(`script-src 'nonce-${scriptNonce}'`));
	assert.ok(!h.headers.get("content-security-policy")!.includes("'unsafe-inline'"));
	assert.deepEqual(h.text.match(/<link[^>]*>/g), [`<link rel="alternate" type="text/markdown" href="/index.md">`], "only the Markdown alternate, which loads nothing");
	assert.ok(h.text.includes("Barry &lt;b&gt;&amp; Co&lt;/b&gt;") && !h.text.includes("<b>&"), "name escaped");
	assert.ok(h.text.includes("Answers questions about &lt;bricks&gt;."));
	assert.ok(h.text.includes(`data-copy="Connect to ${BASE.replace(/^https?:\/\//, "")}"`));
	assert.match(h.text, /Tell your agent:/);
	assert.match(h.text, /owner approves/);
	assert.match(h.text, /For AI agents/);
	assert.doesNotMatch(h.text, /npx|JSON-RPC|Bearer token|<table>/);
	// the style block carries the CSP nonce
	const nonce = /style-src 'nonce-([^']+)'/.exec(csp)![1];
	assert.ok(h.text.includes(`<style nonce="${nonce}">`));
	// machine-readable: no Accept, Accept: application/json, or ?format=json even from a browser
	for (const o of [{}, { headers: { accept: "application/json" } }]) {
		const j = await s.call("GET", "/", o);
		assert.match(j.headers.get("content-type")!, /^application\/json/);
		assert.equal(j.data.name, "Barry <b>& Co</b>");
		assert.equal(j.data.agentCard, `${BASE}/.well-known/agent-card.json`);
		assert.equal(j.data.a2a, `${BASE}/`);
		assert.equal(j.data.pairing, `${BASE}/device`);
		assert.equal(j.data.pairingEndpoint, `${BASE}/oauth/device_authorization`);
		assert.equal(j.data.approvalPage, `${BASE}/device`);
		assert.equal(j.data.connect, "https://a2a.exposed/.well-known/agent-skills/a2a-exposed/references/connect.md");
		assert.equal(j.data.exposeYourself, "https://a2a.exposed/.well-known/agent-skills/a2a-exposed-setup/SKILL.md");
		assert.equal(j.data.markdown, `${BASE}/index.md`);
	}
	const f = await s.call("GET", "/?format=json", { headers: { accept: "text/html" } });
	assert.equal(f.data.agentCard, `${BASE}/.well-known/agent-card.json`);
	const head = await s.call("HEAD", "/", { headers: { accept: "text/html" } });
	assert.equal(head.status, 200);
	assert.equal(head.text, "");
});

test("GET /: link-preview bots with a wildcard or no Accept get the HTML page and its meta tags; other clients keep JSON", async (t) => {
	const s = setup(); t.after(s.restore);
	for (const ua of ["Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", "Twitterbot/1.0", "facebookexternalhit/1.1", "WhatsApp/2.23.20.0 A",
		"Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)",
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/56.0.2924.87 Safari/537.36 Google-PageRenderer Google (+https://developers.google.com/+/web/snippet/)"]) {
		for (const headers of [{ "user-agent": ua }, { "user-agent": ua, accept: "*/*" }]) {
			const r = await s.call("GET", "/", { headers });
			assert.equal(r.status, 200, ua);
			assert.match(r.headers.get("content-type")!, /^text\/html/, ua);
			assert.equal(r.headers.get("vary"), "accept, user-agent", ua);
			assert.match(r.text, /<meta property="og:title"/, ua);
			assert.match(r.text, /<meta name="twitter:card"/, ua);
		}
		const j = await s.call("GET", "/", { headers: { "user-agent": ua, accept: "application/json" } });
		assert.match(j.headers.get("content-type")!, /^application\/json/, `${ua} asked for JSON`);
		const f = await s.call("GET", "/?format=json", { headers: { "user-agent": ua } });
		assert.match(f.headers.get("content-type")!, /^application\/json/, `${ua} with ?format=json`);
		const head = await s.call("HEAD", "/", { headers: { "user-agent": ua } });
		assert.equal(head.status, 200);
		assert.match(head.headers.get("content-type")!, /^text\/html/);
		assert.equal(head.text, "");
	}
	for (const headers of [{}, { accept: "*/*" }, { "user-agent": "curl/8.7.1", accept: "*/*" }, { "user-agent": "a2a-exposed/0.8.67" }]) {
		const r = await s.call("GET", "/", { headers });
		assert.match(r.headers.get("content-type")!, /^application\/json/, JSON.stringify(headers));
		assert.equal(r.headers.get("vary"), "accept, user-agent", JSON.stringify(headers));
		assert.equal(r.data.agentCard, `${BASE}/.well-known/agent-card.json`);
	}
	const md = await s.call("GET", "/index.md", { headers: { "user-agent": "Twitterbot/1.0" } });
	assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8", "/index.md has one representation");
	assert.equal(md.headers.get("vary"), "accept");
});

test("GET / with pairing off: no /device link, says to ask the operator", async (t) => {
	const s = setup({ PAIRING_APPROVAL: "off" }); t.after(s.restore);
	const h = await s.call("GET", "/", { headers: { accept: "text/html" } });
	assert.ok(!h.text.includes(`href="/device"`));
	assert.match(h.text, /Ask this agent’s owner how to get access/);
	assert.match(h.text, /connection requests are turned off/);
	const j = (await s.call("GET", "/")).data;
	assert.equal(j.pairing, undefined);
	assert.equal(j.pairingEndpoint, undefined);
	assert.equal(j.approvalPage, undefined);
	assert.equal(typeof j.connect, "string");
	const md = await s.call("GET", "/index.md");
	assert.ok(!md.text.includes("/device"), "no device link in Markdown");
	assert.match(md.text, /Ask this agent's operator for a token/);
	const llms = await s.call("GET", "/llms.txt");
	assert.ok(!llms.text.includes("/oauth/device_authorization"));
});

test("GET / with Accept: text/markdown, /index.md and /llms.txt: the connect page for agents", async (t) => {
	const s = setup({ AGENT_NAME: "Barry <b>& Co</b>", AGENT_DESCRIPTION: "Ask me. Admin at http://192.168.1.2/admin and https://jean.tail1234.ts.net/x" }); t.after(s.restore);
	for (const accept of ["text/markdown", "text/markdown, text/html;q=0.9", "application/json, text/markdown"]) {
		const r = await s.call("GET", "/", { headers: { accept } });
		assert.equal(r.status, 200, accept);
		assert.equal(r.headers.get("content-type"), "text/markdown; charset=utf-8", accept);
		assert.equal(r.headers.get("vary"), "accept, user-agent");
		assert.ok(new TextEncoder().encode(r.text).length < 3072);
		assert.match(r.text.split("\n").find((l) => /^1\. /.test(l))!, /two-way/);
	}
	const md = await s.call("GET", "/index.md");
	assert.equal(md.status, 200);
	assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8");
	assert.ok(md.text.startsWith(`---\nagent-card: ${BASE}/.well-known/agent-card.json\n---\n# Barry \\<b\\>& Co\\</b\\>\n`), md.text.slice(0, 200));
	assert.ok(md.text.includes(`npx -y a2a-exposed@latest connect ${BASE}`));
	for (const leak of ["192.168.", "tail1234", "ts.net"]) assert.ok(!md.text.includes(leak), leak);
	const llms = await s.call("GET", "/llms.txt");
	assert.equal(llms.status, 200);
	assert.equal(llms.headers.get("content-type"), "text/plain; charset=utf-8");
	assert.ok(llms.text.startsWith("# Barry"));
	for (const leak of ["192.168.", "tail1234", "ts.net"]) assert.ok(!llms.text.includes(leak), leak);
	// Every new discovery link resolves on the same agent, and llms.txt keeps absolute URLs.
	for (const path of ["/.well-known/agent-skills/index.json", "/.well-known/api-catalog", "/auth.md", "/.well-known/mcp/server-card.json"]) {
		assert.ok(md.text.includes(`](${path})`), path);
		assert.ok(llms.text.includes(`](${BASE}${path})`), path);
		assert.equal((await s.call("GET", path)).status, 200, path);
	}
	for (const path of ["/index.md", "/llms.txt"]) {
		const g = await s.call("GET", path);
		const h = await s.call("HEAD", path);
		assert.equal(h.status, 200, path);
		assert.equal(h.text, "", path);
		assert.equal(h.headers.get("content-type"), g.headers.get("content-type"), path);
		assert.equal(h.headers.get("cache-control"), g.headers.get("cache-control"), path);
	}
	const headRoot = await s.call("HEAD", "/", { headers: { accept: "text/markdown" } });
	assert.equal(headRoot.text, "");
	assert.equal(headRoot.headers.get("content-type"), "text/markdown; charset=utf-8");
	assert.equal((await s.call("POST", "/index.md")).status, 404);
	const staging = setup({ DISCOVERY_DOCS_ORIGIN: "https://staging.example.com" }); t.after(staging.restore);
	assert.match((await staging.call("HEAD", "/")).headers.get("link")!, /<https:\/\/staging\.example\.com\/[^>]+connect\.md>; rel="service-doc"/);
	const sm = await staging.call("GET", "/index.md");
	assert.ok(sm.text.includes("https://staging.example.com/.well-known/agent-skills/a2a-exposed/references/connect.md"));
	assert.equal((await staging.call("GET", "/")).data.connect, "https://staging.example.com/.well-known/agent-skills/a2a-exposed/references/connect.md");
});

test("robots.txt, sitemap.xml, Link and Content-Signal headers (scanner level 1)", async (t) => {
	const s = setup(); t.after(s.restore);
	const r = await s.call("GET", "/robots.txt");
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("content-type"), "text/plain; charset=utf-8");
	assert.equal(r.text.split("\n").filter((l) => /^(User-agent|Content-Signal|Sitemap):/.test(l)).length, 3);
	assert.match(r.text, /^Content-Signal: search=yes, ai-input=yes, ai-train=no$/m);
	assert.match(r.text, new RegExp(`^Sitemap: ${BASE}/sitemap\\.xml$`, "m"));
	assert.match(r.text, /^Disallow: \/owner$/m);
	const sm = await s.call("GET", "/sitemap.xml");
	assert.equal(sm.status, 200);
	assert.equal(sm.headers.get("content-type"), "application/xml; charset=utf-8");
	assert.ok(sm.text.includes(`<loc>${BASE}/index.md</loc>`) && !sm.text.includes("/device"));
	for (const [path, accept] of [["/", "text/html"], ["/", "application/json"], ["/", "text/markdown"], ["/index.md", ""]]) {
		for (const method of ["GET", "HEAD"]) {
			const h = await s.call(method, path, accept ? { headers: { accept } } : {});
			const link = h.headers.get("link") || "";
			assert.match(link, /rel="alternate"/, `${method} ${path} ${accept}`);
			assert.match(link, /rel="describedby"/, `${method} ${path} ${accept}`);
			assert.match(link, /rel="service-doc"/, `${method} ${path} ${accept}`);
			assert.equal(h.headers.get("content-signal"), "search=yes, ai-input=yes, ai-train=no", `${method} ${path} ${accept}`);
			assert.equal(h.headers.get("x-robots-tag"), null, "allowed by default");
		}
	}
	for (const path of ["/robots.txt", "/sitemap.xml"]) {
		const h = await s.call("HEAD", path);
		assert.equal(h.status, 200, path);
		assert.equal(h.text, "", path);
	}
	assert.equal((await s.call("GET", "/.well-known/security.txt")).status, 404);

	const staging = setup({ ROBOTS_POLICY: "disallow", CONTENT_SIGNAL: "search=no, ai-input=no, ai-train=no" }); t.after(staging.restore);
	const deny = await staging.call("GET", "/robots.txt");
	assert.match(deny.text, /^Disallow: \/$/m);
	assert.doesNotMatch(deny.text, /^Sitemap:/m);
	assert.match(deny.text, /^Content-Signal: search=no, ai-input=no, ai-train=no$/m);
	for (const [method, path] of [["HEAD", "/"], ["GET", "/.well-known/agent-card.json"], ["GET", "/nope"], ["GET", "/device"], ["POST", "/"]])
		assert.equal((await staging.call(method, path)).headers.get("x-robots-tag"), "noindex, nofollow", `${method} ${path}`);
	assert.equal((await staging.call("HEAD", "/")).headers.get("content-signal"), "search=no, ai-input=no, ai-train=no");
});

test("agent skills index: canonical skills by version-pinned URL and digest; SKILL.md redirects, never served", async (t) => {
	const s = setup(); t.after(s.restore);
	const idx = await s.call("GET", "/.well-known/agent-skills/index.json");
	assert.equal(idx.status, 200);
	assert.match(idx.headers.get("content-type") || "", /^application\/json/);
	assert.equal(idx.headers.get("access-control-allow-origin"), "*");
	assert.equal(idx.data.$schema, "https://schemas.agentskills.io/discovery/0.2.0/schema.json");
	assert.deepEqual(idx.data.skills.map((k: any) => k.name), ["a2a-exposed", "a2a-exposed-setup"]);
	for (const k of idx.data.skills) {
		assert.deepEqual(Object.keys(k).sort(), ["description", "digest", "name", "type", "url"]);
		assert.equal(k.type, "skill-md");
		assert.equal(k.url, `https://raw.githubusercontent.com/telegraphic-dev/a2a-exposed/v${VERSION}/skills/${k.name}/SKILL.md`);
		assert.match(k.digest, /^sha256:[0-9a-f]{64}$/);
	}
	const head = await s.call("HEAD", "/.well-known/agent-skills/index.json");
	assert.equal(head.status, 200);
	assert.equal(head.text, "");
	const md = await s.call("GET", "/.well-known/agent-skills/a2a-exposed-setup/SKILL.md");
	assert.equal(md.status, 302);
	assert.equal(md.headers.get("location"), idx.data.skills[1].url);
	assert.equal(md.text, "", "the Worker never serves a skill body");
	for (const path of ["/.well-known/agent-skills/other/SKILL.md", "/.well-known/agent-skills/a2a-exposed/references/connect.md", "/.well-known/agent-skills/", "/.well-known/agent-skills/index.json/"])
		assert.equal((await s.call("GET", path)).status, 404, path);

	const hosted = setup({ SKILLS_BASE_URL: "https://a2a.exposed/.well-known/agent-skills/" }); t.after(hosted.restore);
	const h = await hosted.call("GET", "/.well-known/agent-skills/index.json");
	assert.equal(h.data.skills[0].url, "https://a2a.exposed/.well-known/agent-skills/a2a-exposed/SKILL.md");
	assert.equal(h.data.skills[0].digest, idx.data.skills[0].digest, "same bytes, same digest");
	assert.equal((await hosted.call("GET", "/.well-known/agent-skills/a2a-exposed/SKILL.md")).headers.get("location"), h.data.skills[0].url);
});

test("GET /.well-known/api-catalog and /auth.md: RFC 9727 catalog and the short auth.md", async (t) => {
	const s = setup({ AGENT_NAME: "Barry" }); t.after(s.restore);
	const c = await s.call("GET", "/.well-known/api-catalog");
	assert.equal(c.status, 200);
	assert.match(c.headers.get("content-type")!, /^application\/linkset\+json/);
	assert.equal(c.headers.get("access-control-allow-origin"), "*");
	assert.ok(c.data.linkset[0]["service-desc"][0].href.endsWith("agent-card.json"));
	assert.deepEqual(c.data.linkset.map((a: any) => a.anchor), [`${BASE}/`, `${BASE}/mcp`]);
	for (const path of ["/auth.md", "/.well-known/auth.md"]) {
		const a = await s.call("GET", path);
		assert.equal(a.status, 200, path);
		assert.equal(a.headers.get("content-type"), "text/markdown; charset=utf-8");
		assert.equal(a.headers.get("cache-control"), "no-store");
		assert.equal(a.text.split("\n")[0], "# auth.md: Barry");
		assert.ok(a.text.includes("https://a2a.exposed/auth.md"));
		assert.ok(new TextEncoder().encode(a.text).length < 1024);
	}
	for (const path of ["/.well-known/api-catalog", "/auth.md", "/.well-known/auth.md"]) {
		const g = await s.call("GET", path);
		const h = await s.call("HEAD", path);
		assert.equal(h.status, 200, path);
		assert.equal(h.text, "", path);
		assert.equal(h.headers.get("content-type"), g.headers.get("content-type"), path);
		assert.equal((await s.call("POST", path)).status, 404, path);
	}
	const off = setup({ MCP: "off", PAIRING_APPROVAL: "off" }); t.after(off.restore);
	const oc = (await off.call("GET", "/.well-known/api-catalog")).data;
	assert.equal(oc.linkset.length, 1, "MCP=off: only the A2A anchor");
	assert.equal(oc.linkset[0].describedby, undefined);
	const oa = (await off.call("GET", "/auth.md")).text;
	assert.ok(!oa.includes("/mcp") && !oa.includes("/oauth/device_authorization"));
});

test("card depth and doc links: documentationUrl, examples, iconUrl, working docs in OAuth metadata and the 401", async (t) => {
	const CONNECT = "https://a2a.exposed/.well-known/agent-skills/a2a-exposed/references/connect.md";
	const SETUP = "https://a2a.exposed/.well-known/agent-skills/a2a-exposed-setup/SKILL.md";
	const s = setup(); t.after(s.restore);
	const as = (await s.call("GET", "/.well-known/oauth-authorization-server")).data;
	const prm = (await s.call("GET", "/.well-known/oauth-protected-resource")).data;
	const mcpPrm = (await s.call("GET", "/.well-known/oauth-protected-resource/mcp")).data;
	assert.equal(as.service_documentation, CONNECT);
	assert.equal(prm.resource_documentation, CONNECT);
	assert.equal(mcpPrm.resource_documentation, "https://a2a.exposed/docs/hosted-mcp");
	for (const u of [as.service_documentation, prm.resource_documentation, mcpPrm.resource_documentation]) assert.doesNotMatch(u, /github\.com\/.*#/);
	assert.equal(as.agent_auth, undefined, "no agent self-registration metadata");
	for (const path of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) {
		const card = (await s.call("GET", path)).data;
		assert.equal(card.documentationUrl, `${BASE}/index.md`, path);
		assert.deepEqual(card.skills[0].examples, ["Hello, can you help me with …?", "Reply when you have an answer; I will poll GetTask."], path);
		assert.equal(card.iconUrl, undefined, path);
		assert.equal(card.provider, undefined, "provider only when both settings are set");
	}
	const r = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } } });
	assert.equal(r.status, 401);
	assert.equal(r.data.error.data.pairing.docs, CONNECT);
	assert.equal(r.data.error.data.pairing.exposeYourself, SETUP);
	s.restore();

	const custom = setup({ DOCUMENTATION_URL: "https://docs.example.org/", AGENT_ICON_URL: "https://cdn.example.org/icon.png",
		AGENT_SKILLS: JSON.stringify([{ id: "x", name: "X", description: "d", tags: [] }]), DISCOVERY_DOCS_ORIGIN: "https://staging.example.com" }); t.after(custom.restore);
	const c = (await custom.call("GET", "/.well-known/agent-card.json")).data;
	assert.equal(c.documentationUrl, "https://docs.example.org/", "the operator's link wins");
	assert.equal(c.iconUrl, "https://cdn.example.org/icon.png");
	const home = await custom.call("GET", "/", { headers: { accept: "text/html" } });
	assert.match(home.text, /<img class="icon" src="https:\/\/cdn\.example\.org\/icon\.png" alt=""[^>]*><h1>/);
	assert.match(home.headers.get("content-security-policy") ?? "", /; img-src https:\/\/cdn\.example\.org;/);
	assert.equal(c.skills[0].examples, undefined, "operator skills are passed through unchanged");
	assert.equal((await custom.call("GET", "/.well-known/oauth-authorization-server")).data.service_documentation,
		"https://staging.example.com/.well-known/agent-skills/a2a-exposed/references/connect.md");
	assert.equal((await custom.call("GET", "/.well-known/oauth-protected-resource/mcp")).data.resource_documentation, "https://staging.example.com/docs/hosted-mcp");
	assert.equal((await custom.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } } })).data.error.data.pairing.exposeYourself,
		"https://staging.example.com/.well-known/agent-skills/a2a-exposed-setup/SKILL.md");
	custom.restore();

	for (const icon of ["http://cdn.example.org/icon.png", "https://jean.tail1234.ts.net/icon.png", "https://192.168.1.2/icon.png", "https://u:p@cdn.example.org/i.png", "not a url"]) {
		const bad = setup({ AGENT_ICON_URL: icon }); t.after(bad.restore);
		assert.equal((await bad.call("GET", "/.well-known/agent-card.json")).data.iconUrl, undefined, icon);
		const page = await bad.call("GET", "/", { headers: { accept: "text/html" } });
		assert.doesNotMatch(page.text, /<img/, icon);
		assert.match(page.text, /<span class="icon initials" aria-hidden="true">[^<]{1,3}<\/span><h1>/, "initials take the picture's place");
		assert.doesNotMatch(page.headers.get("content-security-policy") ?? "", /img-src/, icon);
		bad.restore();
	}
});

test("owner summary counts tasks and pending pairing requests without their text", async (t) => {
	const s = setup(); t.after(s.restore);
	const started = await s.start();
	assert.equal(started.status, 200);
	const issued = await s.owner("POST", "/owner/peers", { label: "ada" });
	assert.match(issued.data.token, /^a2aow_/);
	const sent = await s.call("POST", "/", {
		json: { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "secret plan from ada" }] } } },
		headers: { authorization: `Bearer ${issued.data.token}` },
	});
	assert.equal(sent.status, 200, JSON.stringify(sent.data));
	const taskId = sent.data.result.id;
	const pending = JSON.stringify({ taskIds: [taskId] });
	const now = Date.now();
	s.DB.db.prepare("INSERT INTO wakes (context_id, last_sent_ms, pending_json, pending_since_ms) VALUES (?, ?, ?, ?)").run("ctx-keep", now, pending, now);
	const summary = await s.owner("GET", "/owner/summary");
	assert.equal(summary.status, 200);
	assert.equal(summary.data.tasks.submitted, 1);
	assert.equal(summary.data.tasks.working, 0);
	assert.equal(summary.data.pairingPending, 1);
	const text = JSON.stringify(summary.data);
	assert.equal(text.includes("secret plan"), false);
	assert.equal(text.includes(started.data.user_code), false);
	assert.equal(text.includes(started.data.device_code), false);
	assert.equal(text.includes(taskId), false);
	assert.equal(s.DB.db.prepare("SELECT pending_json FROM wakes WHERE context_id = ?").get("ctx-keep")?.pending_json, pending);
});

test("owner log lists history without data_json and does not clear a pending wake", async (t) => {
	const s = setup(); t.after(s.restore);
	const issued = await s.owner("POST", "/owner/peers", { label: "ada" });
	assert.match(issued.data.token, /^a2aow_/);
	const pasted = "a2aow_" + "b".repeat(20);
	const owner = "a2aot_" + "Q".repeat(43);
	const sent = await s.call("POST", "/", {
		json: { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { kind: "message", role: "user", messageId: "m-log", parts: [{ kind: "text", text: "hello from ada" }] } } },
		headers: { authorization: `Bearer ${issued.data.token}` },
	});
	assert.equal(sent.status, 200, JSON.stringify(sent.data));
	const taskId = sent.data.result.id;
	const contextId = sent.data.result.contextId;
	const pending = JSON.stringify({ taskIds: [taskId] });
	const now = Date.now();
	s.DB.db.prepare("UPDATE wakes SET last_sent_ms = ?, pending_json = ?, pending_since_ms = ? WHERE context_id = ?").run(now, pending, now, contextId);
	const secret = JSON.stringify({ token: pasted, messageId: "m-log" });
	s.DB.db.prepare("UPDATE history SET text = ?, data_json = ? WHERE dir = 'in'").run(`hello ${pasted} and ${owner} there`, secret);
	assert.equal(s.DB.db.prepare("SELECT state FROM history WHERE task_id = ? AND dir = 'in'").get(taskId)?.state, "submitted", "new plaintext input stores its initial task state");
	s.DB.db.prepare("UPDATE history SET state = NULL WHERE task_id = ?").run(taskId);
	const log = await s.owner("GET", "/owner/log");
	assert.equal(log.data.entries.find((r: any) => r.taskId === taskId).state, "submitted", "plaintext task rows need the same status fallback as encrypted rows");
	s.DB.db.prepare("UPDATE history SET peer = 'different-peer' WHERE task_id = ?").run(taskId);
	const unrelated = await s.owner("GET", "/owner/log");
	assert.equal(unrelated.data.entries.find((r: any) => r.taskId === taskId).state, null, "another peer's task cannot supply the fallback state");
	s.DB.db.prepare("UPDATE history SET peer = 'ada' WHERE task_id = ?").run(taskId);
	assert.equal(log.status, 200);
	const text = JSON.stringify(log.data);
	assert.match(text, /hello \[redacted\] and \[redacted\] there/);
	assert.equal(text.includes(pasted), false);
	assert.equal(text.includes(owner), false);
	assert.equal(text.includes(secret), false);
	assert.equal(text.includes("data_json"), false);
	assert.equal(text.includes('"data"'), false);
	assert.equal(s.DB.db.prepare("SELECT pending_json FROM wakes WHERE context_id = ?").get(contextId)?.pending_json, pending);
	const inbox = await s.owner("GET", "/owner/inbox");
	assert.equal(inbox.status, 200);
	assert.equal(s.DB.db.prepare("SELECT pending_json FROM wakes WHERE context_id = ?").get(contextId)?.pending_json, null);
	const again = JSON.stringify({ taskIds: [taskId] });
	s.DB.db.prepare("UPDATE wakes SET pending_json = ?, pending_since_ms = ? WHERE context_id = ?").run(again, Date.now(), contextId);
	const head = await s.owner("HEAD", "/owner/inbox");
	assert.equal(head.status, 200);
	assert.equal(head.text, "");
	assert.equal(s.DB.db.prepare("SELECT pending_json FROM wakes WHERE context_id = ?").get(contextId)?.pending_json, again);
});

test("device page copy: code hint, expiry, token scope, settled result, A2A endpoint", async (t) => {
	const at = Date.UTC(2026, 9, 16, 14, 32, 0);
	assert.equal(P.expiresText(at, at - 30_000), "14:32 UTC (less than a minute)");
	assert.equal(P.expiresText(at, at - 90_000), "14:32 UTC (2 min)");
	assert.equal(P.expiresText(at, at - 90_000, "America/New_York"), "10:32 (2 min)");
	assert.equal(P.expiresText(at, at - 90_000, "Not/AZone"), "14:32 UTC (2 min)");
	assert.equal(P.expiresText(at, at + 1), "expired");
	const now = Date.now();
	const base = { agentName: "this A2A endpoint", mode: "human" as const, cli: "a2a", csrf: "c".repeat(24), passwordSet: true };
	const bare = P.devicePage({ ...base, askCode: true }, "n");
	assert.match(bare, /The connecting agent prints this code when it runs <code>a2a connect &lt;url&gt;<\/code>/);
	assert.match(bare, /four consonants, a hyphen, and four digits/);
	assert.match(bare, /<title>Connect an agent to this A2A endpoint<\/title>/);
	const req = { userCode: "WDJB4827", clientName: "Barry", clientId: "barry", agentCardUrl: "http://127.0.0.1/card", ip: "192.0.2.1", country: "", createdMs: now, expiresMs: now + 20_000 };
	const page = P.devicePage({ ...base, request: req }, "n");
	assert.match(page, /so this A2A endpoint can&#39;t check it/);
	assert.match(page, /send messages and trigger wakes/);
	assert.match(page, /Message text from peers is untrusted/);
	assert.match(page, /\d{2}:\d{2} UTC \(less than a minute\)/);
	const localExpiry = now + 10 * 24 * 3600 * 1000;
	const localParts = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/New_York" }).formatToParts(new Date(localExpiry));
	const localClock = `${localParts.find((part) => part.type === "hour")?.value}:${localParts.find((part) => part.type === "minute")?.value}`;
	const localPage = P.devicePage({ ...base, timeZone: "America/New_York", request: { ...req, expiresMs: localExpiry } }, "n");
	assert.match(localPage, new RegExp(`${localClock} \\((?:less than a minute|\\d+ min)\\)`));
	assert.equal(localPage.includes("UTC"), false);
	assert.match(page, /Revoke the token &lt;label&gt; any time with <code>a2a token revoke &lt;label&gt;<\/code>/);
	assert.doesNotMatch(page, /Encrypted key pairing|Safety emoji|Full safety code|Trust on first use/, "a plain request gets no encryption label");
	const keyed = P.devicePage({ ...base, request: { ...req, sealed: { safetyCode: "12345 67890 12345 67890 12345 67890 12345 67890 12345 67890 12345 67890" } } }, "n");
	assert.match(keyed, /<th>Encryption<\/th><td>Encrypted key pairing \(the requester sent public encryption keys\)<\/td>/);
	assert.match(keyed, /<details><summary>Full safety code<\/summary><p>12345 67890 12345 67890 12345 67890 12345 67890 12345 67890 12345 67890<\/p><\/details>/);
	assert.match(keyed, /Trust on first use: this page can't verify the keys\..*full numeric code.*doesn't turn on encryption for any other peer/s);
	assert.match(P.devicePage({ ...base, request: { ...req, sealed: { safetyCode: null } } }, "n"), /<th>Safety emoji<\/th><td class="safety-comparison">Safety comparison unavailable\. Do not approve this pairing\.<\/td>/);
	assert.match(keyed, /Emoji unavailable\. Compare the full safety code below/);
	const namedToken = P.devicePage({ ...base, request: { ...req, tokenLabel: "barry" } }, "n");
	assert.match(namedToken, /Revoke the token barry any time with <code>a2a token revoke barry<\/code>/);
	for (const settled of ["approved", "denied"] as const) {
		const done = P.devicePage({ ...base, settled, notice: { kind: "ok", text: settled === "approved" ? "Approved." : "Denied." } }, "n");
		assert.match(done, /You can close this page/);
		assert.doesNotMatch(done, /name="user_code"/);
		assert.match(done, new RegExp(`<title>${settled === "approved" ? "Approved" : "Denied"}</title>`));
	}
	const setupHtml = P.setupPage({ agentName: "this A2A endpoint", cli: "a2a", csrf: "c".repeat(24), token: "tok", expiresMs: now + 60_000 }, "n");
	assert.match(setupHtml, /connect to this A2A endpoint/);
	const land = P.landingPage({ name: "Test", base: "https://agent.example.com", versions: ["1.0"], skills: [], pairing: true, proxy: false }, "n");
	assert.match(land, /Send a message to this agent through its public address/);

	const s = setup(); t.after(s.restore);
	const empty = await s.call("GET", "/device");
	assert.match(empty.text, /prints this code when it runs/);
	assert.match(empty.text, /placeholder="XXXX-0000"/);
	const named = setup({ AGENT_NAME: "" }); t.after(named.restore);
	const title = await named.call("GET", "/device");
	assert.match(title.text, /Connect an agent to this A2A endpoint/);
	const home = await s.call("GET", "/", { headers: { accept: "text/html" } });
	assert.match(home.text, /Send a message to this agent through its public address/);
});

test("approval page shows the visitor's clock, and an https MANAGE_URL is on the pairing wake", async (t) => {
	const pageUrl = "https://example.com/app/agents/test#pairing";
	const s = setup({ MANAGE_URL: pageUrl });
	t.after(s.restore);
	const st = await s.start(undefined, "203.0.113.80");
	assert.equal(st.status, 200, JSON.stringify(st.data));
	const row = s.DB.db.prepare("SELECT expires_ms FROM device_requests").get() as { expires_ms: number };
	const parts = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/New_York" }).formatToParts(new Date(row.expires_ms));
	const clock = `${parts.find((part) => part.type === "hour")?.value}:${parts.find((part) => part.type === "minute")?.value}`;
	const page = await s.call("GET", `/device?user_code=${st.data.user_code}`, { cf: { timezone: "America/New_York" }, ip: "203.0.113.80" });
	assert.match(page.text, new RegExp(`${clock.replace(":", "\\:")} \\(60 min\\)`));
	assert.equal(page.text.includes(" UTC "), false);
	const wake = s.wakes[0].body.pairing;
	assert.equal(wake.manageUrl, pageUrl);
	assert.equal((await s.owner("GET", "/owner/pairing")).data.manageUrl, pageUrl);
	assert.equal(wake.expiresIn, 3600);
	assert.ok(wake.instructions.includes(`The dashboard page for this request is ${pageUrl}`));

	const bare = setup();
	t.after(bare.restore);
	const plain = await bare.start(undefined, "203.0.113.81");
	assert.equal("manageUrl" in bare.wakes[0].body.pairing, false);
	assert.equal("manageUrl" in (await bare.owner("GET", "/owner/pairing")).data, false);
	const utc = await bare.call("GET", `/device?user_code=${plain.data.user_code}`, { ip: "203.0.113.81" });
	assert.match(utc.text, /\d{2}:\d{2} UTC \(60 min\)/);

	const bad = setup({ MANAGE_URL: "http://example.com/app" });
	t.after(bad.restore);
	await bad.start(undefined, "203.0.113.82");
	assert.equal("manageUrl" in bad.wakes[0].body.pairing, false);
});

test("pairing wake omits setup guidance once a password exists", async (t) => {
	const s = setup(); t.after(s.restore);
	await s.owner("PUT", "/owner/pairing/password", await passwordRecord());
	assert.equal((await s.start()).status, 200);
	const pairing = s.wakes[0].body.pairing;
	assert.equal(pairing.passwordSet, true);
	assert.doesNotMatch(pairing.instructions, /pair set-password|Approval password: not set/);
	assert.doesNotMatch(JSON.stringify(s.wakes), /pbkdf2|correct horse|salt|hash/);
});

test("pairing readiness reaches text wakes without requester text on the trusted preset", async () => {
	const ev: WakeEvent = { contextId: "pairing", taskId: "none", taskIds: [], from: "Untrusted", preview: "", kind: "pairing_request", publicUrl: BASE,
		pairing: { userCode: "WDJB-2345", verificationUriComplete: `${BASE}/device?user_code=WDJB-2345`, approval: "human", clientName: "Untrusted", clientId: "untrusted", agentCardUrl: "", expiresIn: 3600, passwordSet: false } };
	for (const preset of ["claude-code", "openclaw-wake", "openclaw-agent"]) {
		const request = (await renderWake({ preset, url: "https://hook.example.net/wake", key: "dummy-key", cliCommand: "a2a" }, ev))!;
		const body = JSON.parse(request.body);
		assert.match(body.text || body.message, /Approval password: not set[\s\S]*a2a pair set-password --web/);
		if (preset === "openclaw-wake") assert.doesNotMatch(body.text, /Untrusted/);
	}
});

for (const [name, config, enabled] of [
	["OIDC only", { APPROVAL_METHODS: "oidc", APPROVAL_OIDC_ISSUER: "https://idp.example", APPROVAL_OIDC_CLIENT_ID: "client-1", APPROVAL_OIDC_CLIENT_SECRET: "dummy-secret", APPROVAL_OIDC_ALLOWED_SUBJECTS: "owner-1" }, false],
	["incomplete OIDC fallback", { APPROVAL_METHODS: "oidc", APPROVAL_OIDC_ISSUER: "https://idp.example", APPROVAL_OIDC_CLIENT_ID: "client-1" }, true],
	["password and OIDC", { APPROVAL_METHODS: "password,oidc", APPROVAL_OIDC_ISSUER: "https://idp.example", APPROVAL_OIDC_CLIENT_ID: "client-1", APPROVAL_OIDC_CLIENT_SECRET: "dummy-secret", APPROVAL_OIDC_ALLOWED_SUBJECTS: "owner-1" }, true],
] as const) test(`pairing wake readiness respects ${name}`, async (t) => {
	const s = setup(config); t.after(s.restore);
	assert.equal((await s.start()).status, 200);
	const pairing = s.wakes[0].body.pairing;
	assert.equal(pairing.passwordSet, false);
	assert.equal(pairing.passwordEnabled, enabled);
	if (enabled) assert.match(pairing.instructions, /Approval password: not set[\s\S]*pair set-password --web/);
	else assert.doesNotMatch(pairing.instructions, /Approval password: not set|pair set-password --web/);
});

test("pair-back suggestions retain the claimed card without using it as a verified callback", async t => {
	const s = setup(); t.after(s.restore);
	const started = await s.start();
	const approved = await s.owner("POST", `/owner/pairing/${started.data.user_code}/approve`, {});
	assert.equal(approved.status, 200);
	assert.equal(approved.data.continuation.kind, "pair-back");
	assert.match(approved.data.continuation.command, /connect 'https:\/\/barry.example.org\/\.well-known\/agent-card.json' --alias [A-Za-z0-9_-]+ --no-wait/);
	assert.match(approved.data.continuation.note, /signed address announcement/);
	const token = await s.poll(started.data.device_code);
	assert.equal(token.status, 200);
	const peers = await s.owner("GET", "/owner/peers");
	const peer = peers.data.find((p: any) => p.label === token.data.peer_label);
	assert.equal(peer.card_url, null, "claimed card does not authorize delivery");
	assert.equal(peer.continuation.claimedCardUrl, "https://barry.example.org/.well-known/agent-card.json");
	assert.match(peer.continuation.next, /ask your human/);
	assert.doesNotMatch(JSON.stringify(peers.data), /a2aow_|owner-secret|hook-key/);
	assert.deepEqual((await s.owner("GET", "/owner/outbound-peers")).data, []);
	await s.owner("DELETE", `/owner/peers/${token.data.peer_label}`);
	assert.equal((await s.owner("GET", "/owner/peers")).data[0].continuation, null);
});

test("owner bearer cannot elevate pairing trust; attribution binds to the token and resets on replacement", async (t) => {
 const s = setup({ PAIRING_TRUST_ENABLED: "1", PAIRING_APPROVAL: "agent", WAKE_PRESET: "openbot", WAKE_HMAC_SECRET: "synthetic-wake-signing-secret" }); t.after(s.restore);
 const d = (await s.start({client_name: "Barry", peerTrust: "owned"}, "203.0.113.51")).data;
 const approve = `/owner/pairing/${d.user_code}/approve`;
 assert.deepEqual((await s.owner("GET", "/owner/pairing")).data.pending[0].trustOptions, ["untrusted"]);
 assert.equal((await s.owner("POST", approve, {peerTrust: "owned"})).status, 403);
 assert.equal((await s.call("POST", approve, {json: {peerTrust: "trusted"}})).status, 401);
 assert.equal((await s.owner("POST", approve, {peerTrust: "trusted"})).status, 403);
 assert.equal((await s.owner("POST", approve, {peerTrust: "untrusted"})).data.peerTrust, "untrusted");
 await s.DB.prepare("UPDATE device_requests SET peer_trust='trusted' WHERE status='approved'").run();
 const first = (await s.poll(d.device_code)).data;
 const peer = (await s.owner("GET", "/owner/peers")).data[0];
 assert.equal(peer.peerTrust, "trusted");
 assert.match(peer.peerIncarnation, /^[a-f0-9]{32}$/);

 const send = (accessToken: string, messageId: string) => s.call("POST", "/", {
  headers: {authorization: `Bearer ${accessToken}`},
  json: {jsonrpc: "2.0", id: 1, method: "message/send", params: {metadata: {"a2a.exposed/intent": "status", "a2a.exposed/wake": "always"}, message: {
   role: "user", messageId, contextId: "trust-context", parts: [{kind: "text", text: "hello"}],
   metadata: {peerTrust: "owned", peerIncarnation: "forged"},
  }}},
 });
 const checkView = async (expected: string, incarnation: string) => {
  const inbox = (await s.owner("GET", "/owner/inbox?all=1")).data;
  const history = (await s.owner("GET", "/owner/history/trust-context")).data;
  for (const row of [inbox[0], history[0]]) {
   assert.equal(row.peerTrust, expected);
   assert.equal(row.peerIncarnation, incarnation);
  }
 };
 const sent = await send(first.access_token, "trust-message-1");
 assert.ok(sent.data.result, sent.text);
 assert.equal(sent.data.result.peerTrust, undefined);
 const workWake = s.wakes.find((wake) => wake.body.data?.kind === "inbound")?.body.data;
 assert.equal(workWake?.peerTrust, "trusted");
 assert.equal(workWake?.peerIncarnation, peer.peerIncarnation);
 assert.equal(workWake?.intent, "status");
 const inbox = (await s.owner("GET", "/owner/inbox?all=1")).data;
 assert.equal(inbox[0].intent, "status");
 const consumer = await import(new URL("../../cli/lib/peer-trust.mjs", import.meta.url).href);
 const policy = consumer.parsePolicy({ version: 1, workflows: { route: { levels: ["trusted"] } }, routes: [{ workflow: "route", intents: ["status"] }] });
 for (const input of [inbox, workWake]) assert.equal(consumer.decide(policy, input, [peer]).items[0].action, "run");
 await checkView("trusted", peer.peerIncarnation);
 const edit = `/owner/peers/${peer.label}/trust`;
 assert.equal((await s.owner("PUT", edit, {peerIncarnation: peer.peerIncarnation, expectedTrust: "trusted", peerTrust: "untrusted"})).status, 403);
 await s.DB.prepare("UPDATE peers SET peer_trust='untrusted' WHERE peer_incarnation=?").bind(peer.peerIncarnation).run();
 await checkView("untrusted", peer.peerIncarnation);

 const replacement = await s.call("POST", "/oauth/device_authorization", {form: {client_name: "Barry"},
  ip: "203.0.113.52", headers: {authorization: `Bearer ${first.access_token}`}});
 assert.equal(replacement.data.replaces_label, peer.label);
 assert.deepEqual((await s.owner("GET", "/owner/pairing")).data.pending[0].trustOptions, ["untrusted"]);
 const replace = `/owner/pairing/${replacement.data.user_code}/approve`;
 assert.equal((await s.owner("POST", replace, {peerTrust: "trusted"})).status, 403);
 assert.equal((await s.owner("POST", replace)).data.peerTrust, "untrusted");
 const second = (await s.poll(replacement.data.device_code)).data;
 assert.equal(second.replaced, true);
 const current = (await s.owner("GET", "/owner/peers")).data[0];
 assert.notEqual(current.peerIncarnation, peer.peerIncarnation);
 assert.equal(current.peerTrust, "untrusted");
 assert.equal((await s.owner("PUT", edit, {peerIncarnation: peer.peerIncarnation, expectedTrust: "trusted", peerTrust: "untrusted"})).status, 403);
 assert.equal((await send(first.access_token, "trust-message-old")).status, 401);
 assert.ok((await send(second.access_token, "trust-message-new")).data.result);
 const history = (await s.owner("GET", "/owner/history/trust-context")).data;
 assert.deepEqual(history.map((row: any) => [row.peerTrust, row.peerIncarnation]), [
  ["untrusted", peer.peerIncarnation], ["untrusted", current.peerIncarnation],
 ]);
});

test("pairing trust is omitted by default and legacy and unknown values are untrusted when enabled", async (t) => {
 const s = setup(); t.after(s.restore);
 const d = (await s.start()).data;
 const approve = `/owner/pairing/${d.user_code}/approve`;
 assert.equal((await s.owner("GET", "/owner/pairing")).data.pending[0].trustOptions, undefined);
 assert.equal((await s.owner("POST", approve, {peerTrust: "trusted"})).status, 400);
 assert.equal((await s.owner("POST", approve)).data.peerTrust, undefined);
 await s.poll(d.device_code);
 assert.equal((await s.owner("GET", "/owner/peers")).data[0].peerTrust, undefined);
 s.env.PAIRING_TRUST_ENABLED = "1";
 const [legacy] = (await s.owner("GET", "/owner/peers")).data;
 assert.equal(legacy.peerTrust, "untrusted");
 assert.equal(legacy.peerIncarnation, undefined);
 await s.DB.prepare("UPDATE peers SET peer_incarnation=?, peer_trust='unknown' WHERE label=?").bind("1".repeat(32), legacy.label).run();
 assert.equal((await s.owner("GET", "/owner/peers")).data[0].peerTrust, "untrusted");
});

test("F5 regression: concurrent wrong approval passwords on /device cannot race past lockout", async (t) => {
	const s = setup(); t.after(s.restore);
	await s.owner("PUT", "/owner/pairing/password", await passwordRecord());
	const d = (await s.start(undefined, "203.0.113.80")).data;
	const g = await s.call("GET", `/device?user_code=${d.user_code}`, { ip: "192.0.2.80" });
	const csrf = g.text.match(/name="csrf" value="([^"]+)"/)![1];
	const origDerive = crypto.subtle.deriveBits.bind(crypto.subtle);
	let verifyCalls = 0;
	crypto.subtle.deriveBits = (async (...args: Parameters<SubtleCrypto["deriveBits"]>) => {
		verifyCalls++;
		await new Promise((r) => setTimeout(r, 15));
		return origDerive(...args);
	}) as SubtleCrypto["deriveBits"];
	t.after(() => { crypto.subtle.deriveBits = origDerive; });

	const n = P.LIMITS.wrongPerCode + 4;
	const responses = await Promise.all(Array.from({ length: n }, (_, i) =>
		s.call("POST", "/device", {
			form: { csrf, user_code: d.user_code, password: `wrong-${i}`, decision: "approve" },
			cookie: `a2a_device_csrf=${csrf}`,
			ip: "192.0.2.80",
		}),
	));
	assert.ok(verifyCalls <= P.LIMITS.wrongPerCode, `expected <= ${P.LIMITS.wrongPerCode} verifyPassword calls, got ${verifyCalls}`);
	const locked = responses.filter((r) => r.status === 429).length;
	assert.equal(locked, n - P.LIMITS.wrongPerCode, `expected ${n - P.LIMITS.wrongPerCode} 429 responses, got ${responses.map((r) => r.status).join(",")}`);
});

test("a browser page on another origin can pair and call A2A; owner and approval routes stay same-origin", async (t) => {
	const s = setup(); t.after(s.restore);
	const origin = "https://playground.example.net";
	const pre = (path: string) => s.call("OPTIONS", path, { headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type, a2a-version" } });
	for (const path of ["/", "/a2a", "/a2a/v1", "/oauth/device_authorization", "/oauth/token"]) {
		const p = await pre(path);
		assert.equal(p.status, 204, path);
		assert.equal(p.headers.get("access-control-allow-origin"), "*");
		assert.equal(p.headers.get("access-control-allow-methods"), "POST");
		assert.match(p.headers.get("access-control-allow-headers")!, /authorization/);
		assert.equal(p.headers.get("access-control-allow-credentials"), null, "no credentials mode");
	}
	for (const path of ["/owner/peers", "/device", "/mcp", "/oauth/authorize", "/oauth/register", "/oauth/revoke"]) {
		const p = await pre(path);
		assert.notEqual(p.status, 204, path);
		assert.equal(p.headers.get("access-control-allow-origin"), null, path);
	}
	const anon = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "SendMessage", params: {} }, headers: { origin } });
	assert.equal(anon.status, 401);
	assert.equal(anon.headers.get("access-control-allow-origin"), "*");
	assert.match(anon.headers.get("access-control-expose-headers")!, /www-authenticate/);
	assert.match(anon.headers.get("access-control-expose-headers")!, /a2a-extensions/);
	const d = await s.call("POST", "/oauth/device_authorization", { form: { client_name: "Browser playground" }, headers: { origin } });
	assert.equal(d.status, 200, d.text);
	assert.equal(d.headers.get("access-control-allow-origin"), "*");
	const pending = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code }, headers: { origin } });
	assert.equal(pending.data.error, "authorization_pending");
	assert.equal(pending.headers.get("access-control-allow-origin"), "*");
	assert.equal((await s.owner("POST", `/owner/pairing/${d.data.user_code}/approve`)).status, 200);
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code }, headers: { origin } });
	assert.match(tok.data.access_token, /^a2aow_/);
	const sent = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 2, method: "SendMessage", params: { message: { messageId: "m-1", role: "ROLE_USER", parts: [{ text: "hello from a browser" }] } } },
		headers: { origin, authorization: `Bearer ${tok.data.access_token}`, "a2a-version": "1.0" } });
	assert.equal(sent.status, 200, sent.text);
	assert.equal(sent.headers.get("access-control-allow-origin"), "*");
	const taskId = sent.data.result.task.id;
	const got = await s.call("POST", "/a2a/v1", { json: { jsonrpc: "2.0", id: 3, method: "GetTask", params: { id: taskId } },
		headers: { origin, authorization: `Bearer ${tok.data.access_token}`, "a2a-version": "1.0" } });
	assert.equal(got.data.result.id, taskId);
	assert.equal(got.headers.get("access-control-allow-origin"), "*");
	const same = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 4, method: "GetTask", params: { id: taskId } }, headers: { authorization: `Bearer ${tok.data.access_token}` } });
	assert.equal(same.headers.get("access-control-allow-origin"), null, "no Origin, no CORS headers");
	const owner = await s.call("GET", "/owner/peers", { headers: { origin, authorization: "Bearer owner-secret" } });
	assert.equal(owner.headers.get("access-control-allow-origin"), null);
});

test("the public agent page links the browser playground only while pairing is on", () => {
	const base = { name: "Northwind", base: "https://northwind.example.com", versions: ["1.0"], skills: [], proxy: false, playground: "https://docs.example.com/playground" };
	const on = P.landingPage({ ...base, pairing: true }, "n");
	assert.match(on, /<p class="hint" id="try-playground">No agent at hand\? <a href="https:\/\/docs\.example\.com\/playground\?to=https%3A%2F%2Fnorthwind\.example\.com">Try this agent from your browser<\/a>\.<\/p>/);
	assert.doesNotMatch(P.landingPage({ ...base, pairing: false }, "n"), /try-playground/);
	assert.doesNotMatch(P.landingPage({ ...base, pairing: true, playground: "javascript:alert(1)" }, "n"), /try-playground/);
});

test("person kind: card, pairing token response and owner replies say a person answers", async (t) => {
	const s = setup({ AGENT_KIND: "person", AGENT_NAME: "Vlad", AGENT_DESCRIPTION: "Ask about bricks." }); t.after(s.restore);
	const card = (await s.call("GET", "/.well-known/agent-card.json")).data;
	assert.match(card.description, /^Vlad is a person, not an AI agent\..*there is no one to relay to\. Ask about bricks\.$/);
	assert.deepEqual(card.capabilities.extensions.map((e: any) => [e.uri, e.params.kind]), [["https://a2a.exposed/ext/person/v1", "person"], ["https://a2a.exposed/ext/chat/v1", undefined]]);
	const page = (await s.call("GET", "/", { headers: { accept: "text/html" } })).text.split("<main")[1]!;
	assert.match(page, /The person at this address approves the request/);
	assert.match(page, /<span class="icon initials" aria-hidden="true">V<\/span><h1>Vlad<\/h1>/);
	assert.doesNotMatch(page, /this agent|agent’s owner|The owner|Your agents can/i, "a person's page does not call them an agent");
	assert.match(page, /<div class="description"><p>Ask about bricks\.<\/p><\/div>/, "visitors read the owner's own description");
	assert.doesNotMatch(page, /not an AI agent|relay to/, "the sentences written for agents stay off the page");
	assert.match((await s.call("GET", "/index.md")).text, /not an AI agent/, "agents still read them");
	assert.match(P.landingPage({ name: "Vlad", base: "https://vlad.example.com", versions: [], skills: [], pairing: true, person: true, proxy: false, playground: "https://docs.example.com/playground" }, "n"), />Write to them from your browser<\/a>/);

	assert.equal((await s.owner("PUT", "/owner/pairing/password", await passwordRecord())).status, 200);
	const d = (await s.start()).data;
	assert.equal((await s.decidePage(d.user_code, PASSWORD, "approve")).status, 200);
	advance(11);
	const p = await s.poll(d.device_code);
	assert.equal(p.status, 200, JSON.stringify(p.data));
	assert.equal(p.data.peer_kind, "person");
	assert.match(p.data.note, /^You are paired with Vlad, a person, not an AI agent\./);

	const sent = await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", messageId: "m-1", parts: [{ text: "please tell Vlad" }] } } },
		headers: { authorization: `Bearer ${p.data.access_token}`, "a2a-version": "1.0" } });
	assert.equal(sent.status, 200, sent.text);
	const taskId = sent.data.result.task?.id ?? sent.data.result.id;
	assert.ok(taskId, sent.text);
	const reply = await s.owner("POST", `/owner/tasks/${taskId}/reply`, { text: "It's me." });
	assert.equal(reply.status, 200, JSON.stringify(reply.data));
	const task = (await s.owner("GET", `/owner/tasks/${taskId}`)).data;
	const last = (task.history ?? task.task?.history).at(-1);
	assert.equal(last.metadata["a2a.exposed/sender"], "person");
});

test("initials keep an accent or vowel sign with its letter", () => {
	for (const [name, want] of [["Ada Lovelace", "AL"], ["E\u0301lodie Durand", "ÉD"], ["किरण राव", "किरा"], ["7up", "7"], ["--", ""]] as const)
		assert.equal(P.initials(name), want, name);
});

test("person page: a short line without a description, and private addresses are scrubbed from the owner's own", async (t) => {
	const html = async (s: ReturnType<typeof setup>) => (await s.call("GET", "/", { headers: { accept: "text/html" } })).text;
	const empty = setup({ AGENT_KIND: "person", AGENT_NAME: "Vlad" }); t.after(empty.restore);
	assert.match(await html(empty), /<p class="hint">Vlad is a person\. Replies can take a few hours\.<\/p>/);
	assert.doesNotMatch((await html(empty)).match(/<meta property="og:description"[^>]*>/)![0], /not an AI agent/);
	empty.restore();
	const secret = setup({ AGENT_KIND: "person", AGENT_NAME: "Vlad", AGENT_DESCRIPTION: "Notes at http://box.tail1234.ts.net/x" }); t.after(secret.restore);
	assert.doesNotMatch(await html(secret), /tail1234/);
});

test("public page: a Markdown description is rendered, and previews and /index.md read it without the marks", async (t) => {
	const s = setup({ AGENT_NAME: "Bricks", AGENT_DESCRIPTION: "I know **bricks**.\n\n- [sets](https://example.com/sets)" }); t.after(s.restore);
	const page = (await s.call("GET", "/", { headers: { accept: "text/html" } })).text;
	assert.match(page, /<div class="description"><p>I know <strong>bricks<\/strong>\.<\/p><ul><li><a href="https:\/\/example\.com\/sets" rel="nofollow ugc[^"]*">sets<\/a> \(example\.com\)<\/li><\/ul><\/div>/);
	assert.match(page, /<meta property="og:description" content="I know bricks\. - sets Tell your agent/);
	assert.match((await s.call("GET", "/index.md")).text, /> I know bricks\. - sets \(https:\/\/example\.com\/sets\)/);
	assert.equal((await s.call("GET", "/.well-known/agent-card.json")).data.description, "I know **bricks**.\n\n- [sets](https://example.com/sets)");
});

test("an AI agent's card, pairing response and replies carry no person markers", async (t) => {
	const s = setup({ AGENT_DESCRIPTION: "Answers." }); t.after(s.restore);
	const card = (await s.call("GET", "/.well-known/agent-card.json")).data;
	assert.equal(card.description, "Answers.");
	assert.ok(!(card.capabilities.extensions || []).some((e: any) => e.uri === "https://a2a.exposed/ext/person/v1"));
});
