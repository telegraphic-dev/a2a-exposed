// OpenID Connect approval on /device and /oauth/authorize, against a stub issuer (discovery, token, JWKS).
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import worker, { dispatch } from "../src/index.ts";
import * as M from "../src/mcp.ts";
import { approvalPolicy, formActionOrigin, hostOnZone, reachesControl, sameZoneHost } from "../src/approval-oidc.ts";
import { hostedTenantContext, parseGates, type WorkerBindings } from "../src/tenancy.ts";
import { d1 } from "./d1.ts";

const BASE = "https://agent.example.com";
const ISSUER = "https://idp.example";
const CLIENT = "client-1";
const SECRET = "oidc-client-secret";
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" }) as { n: string; e: string; kty: string };
Object.assign(jwk, { kid: "k1", alg: "RS256", use: "sig" });

function signJwt(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1", typ: "JWT" }): string {
	const h = Buffer.from(JSON.stringify(header)).toString("base64url");
	const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const data = `${h}.${b}`;
	if (header.alg === "none") return `${data}.`;
	const sig = crypto.createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url");
	return `${data}.${sig}`;
}

function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
	const now = Math.floor(Date.now() / 1000);
	return { iss: ISSUER, aud: [CLIENT, "other"], azp: CLIENT, sub: "owner-1", exp: now + 300, iat: now, ...over };
}

function setup(over: Record<string, string> = {}) {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const env: any = { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", AGENT_NAME: "Test Inbox", ...over };
	const tokenBodies: Record<string, string>[] = [];
	let next: () => Record<string, unknown> = () => claims();
	const logs: string[] = [];
	const origLog = console.log;
	console.log = (line: string) => { logs.push(String(line)); };
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (url: any, init: any = {}) => {
		const u = new URL(String(url));
		if (u.origin === ISSUER && u.pathname === "/.well-known/openid-configuration")
			return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` });
		if (u.origin === ISSUER && u.pathname === "/jwks") return Response.json({ keys: [jwk] });
		if (u.origin === ISSUER && u.pathname === "/token") {
			tokenBodies.push(Object.fromEntries(new URLSearchParams(String(init.body || ""))));
			return Response.json({ id_token: signJwt(next()) });
		}
		return new Response("ok");
	}) as any;
	const call = async (method: string, path: string, o: { form?: Record<string, string>; json?: any; headers?: Record<string, string>; cookie?: string } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": "198.51.100.7", ...(o.headers || {}) };
		let body: string | undefined;
		if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
		if (o.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.json); }
		if (o.cookie) headers.cookie = o.cookie;
		const res = await worker.fetch(new Request(BASE + path, { method, headers, body }) as any, env, { waitUntil() {}, passThroughOnException() {} } as any);
		const text = await res.text();
		let data: any = text;
		try { data = JSON.parse(text); } catch { /* html */ }
		return { status: res.status, headers: res.headers, data, text };
	};
	const cookiePair = (headers: Headers, name: string) => {
		const list = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") || ""];
		for (const raw of list) {
			const first = raw.split(";")[0].trim();
			if (first.startsWith(`${name}=`)) return first;
		}
		return "";
	};
	const confirmTokenOf = (text: string) => /name="oidc_confirm" value="([^"]+)"/.exec(text)?.[1] || "";
	const csrfOf = (text: string, setCookie: string | null) => /name="csrf" value="([^"]+)"/.exec(text)?.[1] || (setCookie || "").split(";")[0].split("=")[1] || "";
	const start = () => call("POST", "/oauth/device_authorization", { form: { client_name: "Barry Bot", client_id: "barry" } });
	const page = async (userCode: string) => {
		const g = await call("GET", `/device?user_code=${userCode}`);
		const cookie = cookiePair(g.headers, "a2a_device_csrf");
		return { ...g, cookie, csrf: csrfOf(g.text, g.headers.get("set-cookie")) };
	};
	const postOidc = async (userCode: string) => {
		const g = await page(userCode);
		const post = await call("POST", "/device", { form: { csrf: g.csrf, user_code: userCode, decision: "oidc" }, cookie: g.cookie, headers: { origin: BASE } });
		return { page: g, post, bindCookie: cookiePair(post.headers, "__Host-a2a_oidc_bind") };
	};
	const confirmDevice = async (cb: { text: string; headers: Headers }, userCode: string) => {
		const cookie = cookiePair(cb.headers, "a2a_device_csrf");
		const csrf = csrfOf(cb.text, cb.headers.get("set-cookie"));
		const oidc_confirm = confirmTokenOf(cb.text);
		return call("POST", "/device", { form: { csrf, user_code: userCode, oidc_confirm, decision: "oidc_confirm" }, cookie, headers: { origin: BASE } });
	};
	return {
		env, DB, tokenBodies, logs, call, start, page, postOidc, confirmDevice, cookiePair, confirmTokenOf, csrfOf,
		setClaims(fn: () => Record<string, unknown>) { next = fn; },
		restore: () => { globalThis.fetch = origFetch; console.log = origLog; },
	};
}

const oidcEnv = {
	APPROVAL_OIDC_ISSUER: ISSUER, APPROVAL_OIDC_CLIENT_ID: CLIENT, APPROVAL_OIDC_CLIENT_SECRET: SECRET,
	APPROVAL_OIDC_ALLOWED_SUBJECTS: "owner-1",
};

test("approval policy: unset is password only; incomplete oidc does not disable the password", () => {
	const off = parseGates({ DB: {} } as WorkerBindings).gates.approvalOidc;
	assert.deepEqual(approvalPolicy(off), { oidc: false, password: true, label: "" });
	const partial = parseGates({ DB: {}, APPROVAL_OIDC_ISSUER: ISSUER, APPROVAL_OIDC_CLIENT_ID: CLIENT, APPROVAL_METHODS: "oidc" } as WorkerBindings).gates.approvalOidc;
	assert.equal(approvalPolicy(partial).oidc, false);
	assert.equal(approvalPolicy(partial).password, true, "oidc-only with a missing secret keeps the password");
	const both = parseGates({ DB: {}, ...oidcEnv } as WorkerBindings).gates.approvalOidc;
	assert.equal(approvalPolicy(both).oidc, true);
	assert.equal(approvalPolicy(both).password, true);
	assert.equal(approvalPolicy(both).label, "idp.example");
	const explicit = parseGates({ DB: {}, ...oidcEnv, APPROVAL_METHODS: "password" } as WorkerBindings).gates.approvalOidc;
	assert.equal(approvalPolicy(explicit).oidc, false);
	assert.equal(approvalPolicy(explicit).password, true);
	const only = parseGates({ DB: {}, ...oidcEnv, APPROVAL_METHODS: "oidc" } as WorkerBindings).gates.approvalOidc;
	assert.equal(approvalPolicy(only).password, false);
});

test("unset /device has no OpenID Connect button", async (t) => {
	const s = setup(); t.after(s.restore);
	const d = await s.start();
	const g = await s.page(d.data.user_code);
	assert.equal(g.status, 200);
	assert.equal(g.text.includes("Approve with"), false);
	assert.equal(g.text.includes("Continue with"), false);
	assert.match(g.text, /No approval password is set yet/);
});

test("configured /device redirects to the issuer with PKCE and approves on a valid id token", async (t) => {
	const s = setup(oidcEnv); t.after(s.restore);
	// Different zone from the tenant domain: the control binding must not see this issuer.
	s.env.TENANT_DOMAIN = "example.com";
	s.env.CONTROL_SERVICE = { fetch() { throw new Error("external issuer must use fetch"); } };
	const d = await s.start();
	const code = d.data.user_code as string;
	const { page, post, bindCookie } = await s.postOidc(code);
	assert.match(page.text, /Approve with idp\.example/);
	assert.match(page.text, /No approval password is set yet/);
	assert.equal(post.status, 302, post.text);
	assert.ok(bindCookie.startsWith("__Host-a2a_oidc_bind="));
	assert.match(post.headers.get("set-cookie") || "", /__Host-a2a_oidc_bind=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax/);
	const loc = new URL(post.headers.get("location")!);
	assert.equal(loc.origin + loc.pathname, `${ISSUER}/authorize`);
	assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
	assert.equal(loc.searchParams.get("scope"), "openid email");
	assert.equal(loc.searchParams.get("redirect_uri"), `${BASE}/device/oidc/callback`);
	assert.ok(loc.searchParams.get("state"));
	assert.ok(loc.searchParams.get("nonce"));
	assert.equal(loc.search.includes(code.replace("-", "")), false);
	assert.equal(loc.search.includes(SECRET), false);
	const nonce = loc.searchParams.get("nonce")!;
	s.setClaims(() => claims({ nonce }));
	const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
	assert.equal(back.status, 200, back.text);
	assert.match(back.text, /Confirm approval/);
	assert.match(back.text, /owner-1/);
	assert.match(back.text, /Barry Bot/);
	assert.ok((back.headers.getSetCookie?.() || []).some((c) => c.startsWith("__Host-a2a_oidc_bind=;") && c.includes("Max-Age=0")));
	// Callback alone must not approve before explicit same-origin confirmation POST.
	const pendingTok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
	assert.equal(pendingTok.data.error, "authorization_pending");
	assert.equal(s.tokenBodies.length, 1);
	assert.equal(s.tokenBodies[0].client_secret, SECRET);
	assert.equal(s.tokenBodies[0].redirect_uri, `${BASE}/device/oidc/callback`);
	assert.equal(loc.searchParams.get("code_challenge"), await M.s256(s.tokenBodies[0].code_verifier));
	const again = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
	assert.equal(again.status, 400);
	assert.match(again.text, /already used/);
	const confirmed = await s.confirmDevice(back, code);
	assert.equal(confirmed.status, 200, confirmed.text);
	assert.match(confirmed.text, /Approved/);
	// Confirmation token is single-use.
	const replayConfirm = await s.confirmDevice(back, code);
	assert.equal(replayConfirm.status, 400);
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
	assert.equal(tok.status, 200, tok.text);
	assert.ok(String(tok.data.access_token).startsWith("a2aow_"));
	assert.equal(s.logs.join("\n").includes(SECRET), false);
	const list = await s.call("GET", "/owner/pairing", { headers: { authorization: "Bearer owner-secret" } });
	assert.deepEqual(list.data.approvalMethods, ["password", "oidc"]);
	assert.equal(list.data.oidcIssuer, "idp.example");
});

function formAction(headers: Headers): string {
	return /form-action ([^;]+)/.exec(headers.get("content-security-policy") || "")?.[1] || "";
}

test("form-action lists only the OpenID Connect issuer origin, and only when that approval is on", async (t) => {
	assert.equal(formActionOrigin(ISSUER), ISSUER);
	assert.equal(formActionOrigin(`${ISSUER}/realms/app`), ISSUER);
	assert.equal(formActionOrigin("https://idp.example:8443/realms/app"), "https://idp.example:8443");
	assert.equal(formActionOrigin("https://user:secret@idp.example"), "");
	assert.equal(formActionOrigin("http://idp.example"), "");

	const s = setup(oidcEnv); t.after(s.restore);
	const d = await s.start();
	const g = await s.page(d.data.user_code);
	assert.equal(formAction(g.headers), `'self' ${ISSUER}`);
	assert.equal(g.headers.get("content-security-policy")!.includes(`${ISSUER}/`), false);

	const downFetch = globalThis.fetch;
	globalThis.fetch = (async () => { throw new Error("down"); }) as typeof fetch;
	const failed = await s.postOidc(d.data.user_code);
	globalThis.fetch = downFetch;
	assert.equal(failed.post.status, 502, failed.post.text);
	assert.match(failed.post.text, /Approve with idp\.example/);
	assert.equal(formAction(failed.post.headers), `'self' ${ISSUER}`);

	const back = await s.call("GET", "/device/oidc/callback?error=access_denied");
	assert.equal(back.status, 400);
	assert.equal(formAction(back.headers), `'self' ${ISSUER}`);

	const setupPage = await s.call("GET", "/device/setup");
	assert.equal(formAction(setupPage.headers), "'self'");
	const land = await s.call("GET", "/", { headers: { accept: "text/html" } });
	assert.match(land.headers.get("content-security-policy") || "", /form-action 'none'/);

	const pw = setup({ ...oidcEnv, APPROVAL_METHODS: "password" }); t.after(pw.restore);
	const d2 = await pw.start();
	const g2 = await pw.page(d2.data.user_code);
	assert.equal(g2.text.includes("Approve with"), false);
	assert.equal(formAction(g2.headers), "'self'");
});

test("an authorization endpoint on another origin is not started", async (t) => {
	const s = setup(oidcEnv); t.after(s.restore);
	const inner = globalThis.fetch;
	globalThis.fetch = (async (url: any, init: any) => {
		const u = new URL(String(url));
		if (u.origin === ISSUER && u.pathname === "/.well-known/openid-configuration") {
			return Response.json({
				issuer: ISSUER, authorization_endpoint: "https://login.example/authorize",
				token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`,
			});
		}
		return inner(url, init);
	}) as typeof fetch;
	const d = await s.start();
	const { post } = await s.postOidc(d.data.user_code as string);
	assert.equal(post.status, 400, post.text);
	assert.match(post.text, /not on the issuer origin/);
	assert.equal(post.headers.get("location"), null);
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
	assert.equal(tok.data.error, "authorization_pending");
	assert.equal(s.logs.join("\n").includes("login.example"), false);
});

test("wrong sub, wrong nonce and expired exp do not approve", async (t) => {
	const s = setup(oidcEnv); t.after(s.restore);
	const bad = async (over: Record<string, unknown>) => {
		const d = await s.start();
		const { post, bindCookie } = await s.postOidc(d.data.user_code);
		const loc = new URL(post.headers.get("location")!);
		const nonce = loc.searchParams.get("nonce")!;
		s.setClaims(() => claims({ nonce, ...over }));
		const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
		assert.equal(back.status, 400, back.text);
		const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
		assert.equal(tok.data.error, "authorization_pending");
	};
	await bad({ sub: "someone-else" });
	await bad({ nonce: "not-the-nonce" });
	await bad({ exp: Math.floor(Date.now() / 1000) - 120 });
	s.setClaims(() => claims());
	const d = await s.start();
	const { post, bindCookie } = await s.postOidc(d.data.user_code);
	const loc = new URL(post.headers.get("location")!);
	const none = signJwt(claims({ nonce: loc.searchParams.get("nonce") }), { alg: "none", typ: "JWT" });
	const orig = globalThis.fetch;
	globalThis.fetch = (async (url: any, init: any = {}) => {
		const u = new URL(String(url));
		if (u.pathname === "/token") return Response.json({ id_token: none });
		return orig(url, init);
	}) as any;
	const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
	globalThis.fetch = orig;
	assert.equal(back.status, 400, back.text);
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
	assert.equal(tok.data.error, "authorization_pending");
});

test("APPROVAL_METHODS=oidc hides the password; APPROVAL_METHODS=password hides OpenID Connect", async (t) => {
	const only = setup({ ...oidcEnv, APPROVAL_METHODS: "oidc" }); t.after(only.restore);
	const d = await only.start();
	const g = await only.page(d.data.user_code);
	assert.equal(g.text.includes('name="password"'), false);
	assert.equal(g.text.includes("No approval password is set yet"), false);
	assert.match(g.text, /Approve with idp\.example/);
	assert.match(g.text, /Deny/);
	const posted = await only.call("POST", "/device", { form: { csrf: g.csrf, user_code: d.data.user_code, decision: "approve", password: "correct horse battery staple" }, cookie: g.cookie, headers: { origin: BASE } });
	assert.equal(posted.status, 400, posted.text);
	const still = await only.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
	assert.equal(still.data.error, "authorization_pending");

	const pw = setup({ ...oidcEnv, APPROVAL_METHODS: "password" }); t.after(pw.restore);
	const d2 = await pw.start();
	const g2 = await pw.page(d2.data.user_code);
	assert.equal(g2.text.includes("Approve with"), false);
	assert.match(g2.text, /No approval password is set yet/);
});

test("an unverified email does not approve; sub does; multi-audience tokens need azp", async (t) => {
	const s = setup({ ...oidcEnv, APPROVAL_OIDC_ALLOWED_SUBJECTS: "human@example.com" }); t.after(s.restore);
	const reject = async (over: Record<string, unknown>, dropAzp = false) => {
		const d = await s.start();
		const { post, bindCookie } = await s.postOidc(d.data.user_code);
		const loc = new URL(post.headers.get("location")!);
		const nonce = loc.searchParams.get("nonce")!;
		const body = claims({ nonce, sub: "other", email: "human@example.com", ...over });
		if (dropAzp) delete body.azp;
		s.setClaims(() => body);
		const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
		assert.equal(back.status, 400, back.text);
		const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
		assert.equal(tok.data.error, "authorization_pending");
	};
	await reject({});
	await reject({ email_verified: false });
	await reject({ email_verified: "true" });
	await reject({ email_verified: true }, true);

	const asSub = setup({ ...oidcEnv, APPROVAL_OIDC_ALLOWED_SUBJECTS: "human@example.com" }); t.after(asSub.restore);
	const dSub = await asSub.start();
	const started = await asSub.postOidc(dSub.data.user_code);
	const locSub = new URL(started.post.headers.get("location")!);
	asSub.setClaims(() => claims({ nonce: locSub.searchParams.get("nonce")!, sub: "human@example.com", email: "other@example.com", email_verified: false }));
	const viaSub = await asSub.call("GET", `/device/oidc/callback?code=auth-code&state=${locSub.searchParams.get("state")}`, { cookie: started.bindCookie });
	assert.equal(viaSub.status, 200, viaSub.text);
	assert.match(viaSub.text, /Confirm approval/);

	const single = setup(oidcEnv); t.after(single.restore);
	const d1 = await single.start();
	const p1 = await single.postOidc(d1.data.user_code);
	const loc1 = new URL(p1.post.headers.get("location")!);
	single.setClaims(() => {
		const body = claims({ nonce: loc1.searchParams.get("nonce")!, aud: CLIENT });
		delete body.azp;
		return body;
	});
	const okSingle = await single.call("GET", `/device/oidc/callback?code=auth-code&state=${loc1.searchParams.get("state")}`, { cookie: p1.bindCookie });
	assert.equal(okSingle.status, 200, okSingle.text);
	assert.match(okSingle.text, /Confirm approval/);

	const wrong = setup(oidcEnv); t.after(wrong.restore);
	const d2 = await wrong.start();
	const p2 = await wrong.postOidc(d2.data.user_code);
	const loc2 = new URL(p2.post.headers.get("location")!);
	wrong.setClaims(() => {
		const body = claims({ nonce: loc2.searchParams.get("nonce")!, aud: CLIENT, azp: "someone-else" });
		return body;
	});
	const badAzp = await wrong.call("GET", `/device/oidc/callback?code=auth-code&state=${loc2.searchParams.get("state")}`, { cookie: p2.bindCookie });
	assert.equal(badAzp.status, 400, badAzp.text);
});

test("email allowlist matches and a hosted tenant uses its own approval, not the Worker secret", async (t) => {
	const s = setup({ ...oidcEnv, APPROVAL_OIDC_ALLOWED_SUBJECTS: "human@example.com" }); t.after(s.restore);
	const d = await s.start();
	const { post, bindCookie } = await s.postOidc(d.data.user_code);
	const loc = new URL(post.headers.get("location")!);
	s.setClaims(() => claims({ nonce: loc.searchParams.get("nonce")!, sub: "other", email: "human@example.com", email_verified: true }));
	const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
	assert.equal(back.status, 200, back.text);
	const backDone = await s.confirmDevice(back, d.data.user_code);
	assert.equal(backDone.status, 200, backDone.text);
	assert.match(backDone.text, /Approved/);

	const DB = d1(new URL("../migrations/", import.meta.url));
	const platform: any = { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", ...oidcEnv, APPROVAL_OIDC_CLIENT_SECRET: "platform-secret", APPROVAL_METHODS: "oidc" };
	const ctx = hostedTenantContext(platform, {
		id: "ten_a", db: DB, publicUrl: BASE,
		approval: { issuer: ISSUER, clientId: CLIENT, clientSecret: "tenant-secret", allowedSubjects: ["owner-1"], label: "Example IdP" },
	});
	const ectx = { waitUntil() {}, passThroughOnException() {} } as any;
	const call = async (method: string, path: string, o: { form?: Record<string, string>; headers?: Record<string, string>; cookie?: string } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": "198.51.100.7", ...(o.headers || {}) };
		let body: string | undefined;
		if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
		if (o.cookie) headers.cookie = o.cookie;
		const res = await dispatch(new Request(BASE + path, { method, headers, body }), ctx, ectx);
		const text = await res.text();
		let data: any = text;
		try { data = JSON.parse(text); } catch { /* html */ }
		return { status: res.status, headers: res.headers, text, data };
	};
	const started = await call("POST", "/oauth/device_authorization", { form: { client_name: "Barry", client_id: "barry" } });
	const g = await call("GET", `/device?user_code=${started.data.user_code}`);
	assert.match(g.text, /Approve with Example IdP/);
	assert.equal(g.text.includes("platform"), false);
	const cookie = s.cookiePair(g.headers, "a2a_device_csrf");
	const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)![1];
	const startedPost = await call("POST", "/device", { form: { csrf, user_code: started.data.user_code, decision: "oidc" }, cookie, headers: { origin: BASE } });
	assert.equal(startedPost.status, 302, startedPost.text);
	const tenantBind = s.cookiePair(startedPost.headers, "__Host-a2a_oidc_bind");
	const loc2 = new URL(startedPost.headers.get("location")!);
	s.setClaims(() => claims({ nonce: loc2.searchParams.get("nonce")! }));
	const cb = await call("GET", `/device/oidc/callback?code=auth-code&state=${loc2.searchParams.get("state")}`, { cookie: tenantBind });
	assert.equal(cb.status, 200, cb.text);
	assert.match(cb.text, /Confirm approval/);
	const cbCookie = s.cookiePair(cb.headers, "a2a_device_csrf");
	const cbCsrf = /name="csrf" value="([^"]+)"/.exec(cb.text)![1];
	const cbTok = /name="oidc_confirm" value="([^"]+)"/.exec(cb.text)![1];
	const done = await call("POST", "/device", { form: { csrf: cbCsrf, user_code: started.data.user_code, oidc_confirm: cbTok, decision: "oidc_confirm" }, cookie: cbCookie, headers: { origin: BASE } });
	assert.match(done.text, /Approved/);
	assert.equal(s.tokenBodies.at(-1)!.client_secret, "tenant-secret");
});

test("HEAD on an OpenID Connect callback leaves the sign-in unused", async (t) => {
	const s = setup(oidcEnv); t.after(s.restore);
	const d = await s.start();
	const { post, bindCookie } = await s.postOidc(d.data.user_code);
	assert.equal(post.status, 302, post.text);
	const loc = new URL(post.headers.get("location")!);
	const state = loc.searchParams.get("state")!;
	s.setClaims(() => claims({ nonce: loc.searchParams.get("nonce")! }));
	// HEAD without binding cookie rejects (400) and leaves row intact.
	const headUnbound = await s.call("HEAD", `/device/oidc/callback?code=auth-code&state=${state}`);
	assert.equal(headUnbound.status, 400);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(state)!.n, 1);
	// HEAD with binding cookie returns 200, leaves row intact, does not clear cookie or call IdP.
	const head = await s.call("HEAD", `/device/oidc/callback?code=auth-code&state=${state}`, { cookie: bindCookie });
	assert.equal(head.status, 200);
	assert.equal(head.text, "");
	assert.match(head.headers.get("content-type") || "", /^text\/html/);
	assert.equal(s.tokenBodies.length, 0);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(state)!.n, 1);
	const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${state}`, { cookie: bindCookie });
	assert.equal(back.status, 200, back.text);
	assert.match(back.text, /Confirm approval/);
	const confirmed = await s.confirmDevice(back, d.data.user_code);
	assert.equal(confirmed.status, 200, confirmed.text);
	assert.match(confirmed.text, /Approved/);
	assert.equal(s.tokenBodies.length, 1);

	const again = await s.start();
	const started = await s.postOidc(again.data.user_code);
	const state2 = new URL(started.post.headers.get("location")!).searchParams.get("state")!;
	const denied = await s.call("HEAD", `/device/oidc/callback?error=access_denied&state=${state2}`, { cookie: started.bindCookie });
	assert.equal(denied.status, 400);
	assert.equal(denied.text, "");
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(state2)!.n, 1);
	const still = await s.call("GET", `/device/oidc/callback?error=access_denied&state=${state2}`, { cookie: started.bindCookie });
	assert.equal(still.status, 400);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(state2)!.n, 0);
});

test("MCP consent offers Continue with the issuer and the callback requires same-origin confirmation before issuing the code", async (t) => {
	const s = setup(oidcEnv); t.after(s.restore);
	const reg = await s.call("POST", "/oauth/register", { json: { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] } });
	const verifier = Buffer.from(crypto.randomBytes(32)).toString("base64url");
	const q: Record<string, string> = { response_type: "code", client_id: reg.data.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
		state: "st-1", code_challenge: await M.s256(verifier), code_challenge_method: "S256", scope: "inbox", resource: `${BASE}/mcp` };
	const g = await s.call("GET", `/oauth/authorize?${new URLSearchParams(q)}`);
	assert.match(g.text, /Continue with idp\.example/);
	assert.match(g.text, /No approval password is set yet/);
	assert.equal(/form-action ([^;]+)/.exec(g.headers.get("content-security-policy") || "")?.[1], `'self' https://claude.ai ${ISSUER}`);
	const cookie = s.cookiePair(g.headers, "a2a_mcp_csrf");
	const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)![1];
	const post = await s.call("POST", "/oauth/authorize", { form: { ...q, csrf, decision: "oidc" }, cookie, headers: { origin: BASE } });
	assert.equal(post.status, 302, post.text);
	const bindCookie = s.cookiePair(post.headers, "__Host-a2a_oidc_bind");
	assert.ok(bindCookie.startsWith("__Host-a2a_oidc_bind="));
	const loc = new URL(post.headers.get("location")!);
	assert.equal(loc.search.includes("st-1"), false, "the MCP state is not the identity provider's state");
	s.setClaims(() => claims({ nonce: loc.searchParams.get("nonce")! }));
	const state = loc.searchParams.get("state")!;
	const head = await s.call("HEAD", `/oauth/authorize/oidc/callback?code=auth-code&state=${state}`, { cookie: bindCookie });
	assert.equal(head.status, 400);
	assert.equal(head.text, "");
	assert.equal(head.headers.get("location"), null);
	assert.equal(s.tokenBodies.length, 0);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(state)!.n, 1);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get()!.n, 0);
	const back = await s.call("GET", `/oauth/authorize/oidc/callback?code=auth-code&state=${state}`, { cookie: bindCookie });
	assert.equal(back.status, 200, back.text);
	assert.match(back.text, /Confirm connection/);
	assert.match(back.text, /Claude/);
	assert.match(back.text, /claude\.ai/);
	assert.match(back.text, /owner-1/);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get()!.n, 0, "callback must not issue code before confirmation POST");
	const cbCookie = s.cookiePair(back.headers, "a2a_mcp_csrf");
	const cbCsrf = s.csrfOf(back.text, back.headers.get("set-cookie"));
	const cbTok = s.confirmTokenOf(back.text);
	// Missing CSRF cookie is rejected
	const noCsrf = await s.call("POST", "/oauth/authorize", { form: { ...q, csrf: cbCsrf, oidc_confirm: cbTok, decision: "oidc_confirm" }, headers: { origin: BASE } });
	assert.equal(noCsrf.status, 403);
	const confirmed = await s.call("POST", "/oauth/authorize", { form: { ...q, csrf: cbCsrf, oidc_confirm: cbTok, decision: "oidc_confirm" }, cookie: cbCookie, headers: { origin: BASE } });
	assert.equal(confirmed.status, 302, confirmed.text);
	const callbackError = await s.call("GET", "/oauth/authorize/oidc/callback?error=access_denied");
	assert.equal(callbackError.status, 400);
	assert.equal(callbackError.text.includes("<form"), false);
	assert.equal(/form-action ([^;]+)/.exec(callbackError.headers.get("content-security-policy") || "")?.[1], "'self'");
	const client = new URL(confirmed.headers.get("location")!);
	assert.equal(client.origin, "https://claude.ai");
	assert.equal(client.searchParams.get("state"), "st-1");
	assert.ok(client.searchParams.get("code"));
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: "authorization_code", code: client.searchParams.get("code")!, client_id: reg.data.client_id,
		redirect_uri: q.redirect_uri, code_verifier: verifier, resource: `${BASE}/mcp` } });
	assert.equal(tok.status, 200, tok.text);
	assert.ok(String(tok.data.access_token).startsWith("a2amcp_"));
});

test("sameZoneHost matches a parent zone and not a lookalike label", () => {
	assert.equal(sameZoneHost("northwind.example.com", "example.com"), true);
	assert.equal(sameZoneHost("example.com", "northwind.example.com"), true);
	assert.equal(sameZoneHost("example.com", "example.com"), true);
	assert.equal(sameZoneHost("agent.example.com", "idp.example"), false);
	assert.equal(sameZoneHost("northwind.example.com", "control.example.com"), false);
	assert.equal(sameZoneHost("notexample.com", "example.com"), false);
	assert.equal(sameZoneHost("example.com.evil.example", "example.com"), false);
	assert.equal(sameZoneHost("", "example.com"), false);
	assert.equal(hostOnZone("control.example.com", "example.com"), true);
	assert.equal(hostOnZone("notexample.com", "example.com"), false);
	assert.equal(reachesControl("northwind.example.com", "control.example.com", "example.com"), true);
	assert.equal(reachesControl("northwind.example.com", "control.example.com", ""), false);
	assert.equal(reachesControl("agent.example.com", "idp.example", "example.com"), false);
	assert.equal(reachesControl("northwind.example.net", "control.example.net", ["example.com", "example.net"]), true);
	assert.equal(reachesControl("northwind.example.net", "idp.example", ["example.com", "example.net"]), false);
});

const ZONE = "https://example.com";

test("a same-zone issuer is reached through CONTROL_SERVICE, not a public fetch", async (t) => {
	const s = setup({ ...oidcEnv, APPROVAL_OIDC_ISSUER: ZONE }); t.after(s.restore);
	const urls: string[] = [];
	let publicCalls = 0;
	let next = () => claims({ iss: ZONE });
	s.env.CONTROL_SERVICE = {
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			const req = input instanceof Request ? input : new Request(input, init);
			urls.push(new URL(req.url).pathname);
			const u = new URL(req.url);
			if (u.origin === ZONE && u.pathname === "/.well-known/openid-configuration")
				return Response.json({ issuer: ZONE, authorization_endpoint: `${ZONE}/authorize`, token_endpoint: `${ZONE}/token`, jwks_uri: `${ZONE}/jwks` });
			if (u.origin === ZONE && u.pathname === "/jwks") return Response.json({ keys: [jwk] });
			if (u.origin === ZONE && u.pathname === "/token") {
				s.tokenBodies.push(Object.fromEntries(new URLSearchParams(await req.text())));
				return Response.json({ id_token: signJwt(next()) });
			}
			return new Response("missing", { status: 404 });
		},
	};
	globalThis.fetch = (async () => { publicCalls++; return new Response("unreachable", { status: 522 }); }) as typeof fetch;
	const d = await s.start();
	const code = d.data.user_code as string;
	const { post, bindCookie } = await s.postOidc(code);
	assert.equal(post.status, 302, post.text);
	const loc = new URL(post.headers.get("location")!);
	assert.equal(loc.origin + loc.pathname, `${ZONE}/authorize`);
	assert.equal(publicCalls, 0, "the public fetch of the same zone was not used");
	assert.deepEqual(urls, ["/.well-known/openid-configuration"]);
	next = () => claims({ iss: ZONE, nonce: loc.searchParams.get("nonce")! });
	const back = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${loc.searchParams.get("state")}`, { cookie: bindCookie });
	assert.equal(back.status, 200, back.text);
	assert.match(back.text, /Confirm approval/);
	const confirmed = await s.confirmDevice(back, code);
	assert.equal(confirmed.status, 200, confirmed.text);
	assert.match(confirmed.text, /Approved/);
	assert.deepEqual(urls, ["/.well-known/openid-configuration", "/.well-known/openid-configuration", "/token", "/jwks"]);
	assert.equal(s.tokenBodies[0].client_secret, SECRET);
	assert.equal(publicCalls, 0);
	const joined = s.logs.join("\n");
	assert.equal(joined.includes("idp_unreachable"), false);
	assert.equal(joined.includes(SECRET), false);
	assert.equal(joined.includes("auth-code"), false);
});

test("a sibling control host on the tenant domain uses CONTROL_SERVICE", async (t) => {
	const issuer = "https://control.example.com";
	const s = setup({
		...oidcEnv, APPROVAL_OIDC_ISSUER: issuer, PUBLIC_URL: "https://northwind.example.com", TENANT_DOMAIN: "example.com",
	});
	t.after(s.restore);
	const urls: string[] = [];
	s.env.CONTROL_SERVICE = {
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			const req = input instanceof Request ? input : new Request(input, init);
			urls.push(new URL(req.url).pathname);
			return Response.json({
				issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
			});
		},
	};
	globalThis.fetch = (async () => new Response("unreachable", { status: 522 })) as typeof fetch;
	const d = await s.start();
	const { post } = await s.postOidc(d.data.user_code);
	assert.equal(post.status, 302, post.text);
	assert.equal(new URL(post.headers.get("location")!).origin, issuer);
	assert.deepEqual(urls, ["/.well-known/openid-configuration"]);
});

test("a failed same-zone fetch logs idp_unreachable with status and host", async (t) => {
	const s = setup({ ...oidcEnv, APPROVAL_OIDC_ISSUER: ZONE }); t.after(s.restore);
	s.env.CONTROL_SERVICE = { async fetch() { return new Response("origin is unreachable", { status: 522 }); } };
	globalThis.fetch = (async () => { throw new Error("public fetch must not run"); }) as typeof fetch;
	const d = await s.start();
	const code = d.data.user_code as string;
	const { post } = await s.postOidc(code);
	assert.equal(post.status, 502, post.text);
	assert.match(post.text, /The identity provider could not be reached/);
	const line = s.logs.map((entry) => { try { return JSON.parse(entry); } catch { return null; } }).find((entry) => entry?.event === "idp_unreachable");
	assert.ok(line, s.logs.join("\n"));
	assert.equal(line.op, "discovery");
	assert.equal(line.status, 522);
	assert.equal(line.host, "example.com");
	assert.equal(JSON.stringify(line).includes(SECRET), false);
	assert.equal(JSON.stringify(line).includes(code), false);
	assert.equal(JSON.stringify(line).includes("origin is unreachable"), false);

	delete s.env.CONTROL_SERVICE;
	globalThis.fetch = (async () => { const err = new TypeError("connect failed"); throw err; }) as typeof fetch;
	const again = await s.postOidc((await s.start()).data.user_code);
	assert.equal(again.post.status, 502);
	const thrown = s.logs.map((entry) => { try { return JSON.parse(entry); } catch { return null; } }).filter((entry) => entry?.event === "idp_unreachable");
	const last = thrown.at(-1);
	assert.equal(last.status, 0);
	assert.equal(last.host, "example.com");
	assert.equal(last.error, "TypeError");
	assert.equal(JSON.stringify(last).includes("connect failed"), false);
	assert.equal(JSON.stringify(last).includes(SECRET), false);
});

test("an identity-provider error page is cancelled and not buffered", async (t) => {
	const s = setup({ ...oidcEnv, APPROVAL_OIDC_ISSUER: ZONE }); t.after(s.restore);
	let pulls = 0;
	let cancelled = false;
	s.env.CONTROL_SERVICE = {
		async fetch() {
			return new Response(new ReadableStream({
				pull(controller) {
					pulls++;
					controller.enqueue(new Uint8Array(64 * 1024));
				},
				cancel() { cancelled = true; },
			}), { status: 522 });
		},
	};
	globalThis.fetch = (async () => { throw new Error("public fetch must not run"); }) as typeof fetch;
	const d = await s.start();
	const started = Date.now();
	const { post } = await s.postOidc(d.data.user_code);
	assert.ok(Date.now() - started < 1000, "error headers should return without reading the body");
	assert.equal(post.status, 502);
	assert.match(post.text, /The identity provider could not be reached/);
	assert.equal(cancelled, true);
	assert.ok(pulls < 3, `buffered ${pulls} chunks`);
	const line = s.logs.map((entry) => { try { return JSON.parse(entry); } catch { return null; } }).find((entry) => entry?.event === "idp_unreachable");
	assert.equal(line?.status, 522);
	assert.equal(line?.op, "discovery");
});

test("a same-zone issuer that does not answer is given up, and the binding request carries the issuer host", async (t) => {
	const issuer = "https://example.com";
	const s = setup({
		...oidcEnv, APPROVAL_OIDC_ISSUER: issuer, PUBLIC_URL: "https://northwind.example.com", TENANT_DOMAIN: "example.com",
	});
	t.after(s.restore);
	let host = "";
	s.env.CONTROL_SERVICE = {
		async fetch(input: RequestInfo | URL) {
			const req = input instanceof Request ? input : new Request(input);
			host = req.headers.get("host") || "";
			assert.equal(new URL(req.url).origin, issuer);
			await new Promise((resolve) => setTimeout(resolve, 8000));
			return Response.json({
				issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
			});
		},
	};
	globalThis.fetch = (async () => { throw new Error("public fetch must not run"); }) as typeof fetch;
	const d = await s.start();
	const started = Date.now();
	const { post } = await s.postOidc(d.data.user_code);
	const waited = Date.now() - started;
	assert.equal(host, "example.com");
	assert.ok(waited < 7000, `waited ${waited}ms`);
	assert.equal(post.status, 502, post.text);
	assert.match(post.text, /The identity provider could not be reached/);
	const line = s.logs.map((entry) => { try { return JSON.parse(entry); } catch { return null; } }).find((entry) => entry?.event === "idp_unreachable");
	assert.equal(line?.op, "discovery");
	assert.equal(line?.status, 0);
	assert.equal(line?.host, "example.com");
	assert.equal(line?.error, "AbortError");
	assert.equal(JSON.stringify(line).includes("The operation was aborted"), false);
});

test("F1 regression: attacker OIDC state in victim browser approves neither device nor MCP", async (t) => {
	const s = setup(oidcEnv); t.after(s.restore);
	// 1. Device login-CSRF: attacker starts OIDC, victim hits callback without attacker's binding cookie
	const d = await s.start();
	const { post } = await s.postOidc(d.data.user_code);
	assert.equal(post.status, 302, post.text);
	const loc = new URL(post.headers.get("location")!);
	const state = loc.searchParams.get("state")!;
	const nonce = loc.searchParams.get("nonce")!;
	s.setClaims(() => claims({ nonce }));
	const victim = await s.call("GET", `/device/oidc/callback?code=auth-code&state=${state}`);
	assert.equal(victim.status, 400, "victim without binding cookie must be rejected");
	assert.equal(s.tokenBodies.length, 0, "IdP token endpoint must not be called on binding mismatch");
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: GRANT, device_code: d.data.device_code } });
	assert.equal(tok.data.error, "authorization_pending");
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(state)!.n, 0, "consuming mismatch deletes state");

	// 2. MCP login-CSRF: attacker starts OIDC for attacker client, victim hits callback without cookie
	const reg = await s.call("POST", "/oauth/register", { json: { client_name: "Attacker", redirect_uris: ["https://evil.example/cb"] } });
	const verifier = Buffer.from(crypto.randomBytes(32)).toString("base64url");
	const q: Record<string, string> = { response_type: "code", client_id: reg.data.client_id, redirect_uri: "https://evil.example/cb",
		state: "att-st", code_challenge: await M.s256(verifier), code_challenge_method: "S256", scope: "inbox", resource: `${BASE}/mcp` };
	const g = await s.call("GET", `/oauth/authorize?${new URLSearchParams(q)}`);
	const cookie = (g.headers.get("set-cookie") || "").split(";")[0];
	const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)![1];
	const mPost = await s.call("POST", "/oauth/authorize", { form: { ...q, csrf, decision: "oidc" }, cookie, headers: { origin: BASE } });
	assert.equal(mPost.status, 302, mPost.text);
	const mLoc = new URL(mPost.headers.get("location")!);
	const mState = mLoc.searchParams.get("state")!;
	s.setClaims(() => claims({ nonce: mLoc.searchParams.get("nonce")! }));
	const mVictim = await s.call("GET", `/oauth/authorize/oidc/callback?code=auth-code&state=${mState}`);
	assert.equal(mVictim.status, 400, "victim without binding cookie must not get MCP redirect");
	assert.equal(mVictim.headers.get("location"), null);
	assert.equal(s.tokenBodies.length, 0, "IdP token endpoint must not be called on MCP binding mismatch");
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get()!.n, 0);
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oidc_txns WHERE state = ?").get(mState)!.n, 0);
});

test("F11: a sealed OIDC secret that cannot be read fails closed on /device and the consent page", async (t) => {
	const s = setup(); t.after(s.restore);
	const DB = d1(new URL("../migrations/", import.meta.url));
	const platform: any = { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret" };
	// clientSecretRef says the secret is sealed, but none could be opened (TenantStore drops it on decrypt failure).
	const ctx = hostedTenantContext(platform, {
		id: "ten_unsealed", db: DB, publicUrl: BASE,
		approval: { issuer: ISSUER, clientId: CLIENT, clientSecretRef: "secrets_enc", allowedSubjects: ["owner-1"], methods: ["oidc"] },
	});
	const policy = approvalPolicy(ctx.gates.approvalOidc);
	assert.equal(policy.oidc, false);
	assert.equal(policy.password, false, "an OIDC-only tenant must not fall back to password approval");
	assert.ok(policy.unavailable);
	const ectx = { waitUntil() {}, passThroughOnException() {} } as any;
	const call = async (method: string, path: string, o: { form?: Record<string, string>; json?: any; headers?: Record<string, string>; cookie?: string } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": "198.51.100.9", ...(o.headers || {}) };
		let body: string | undefined;
		if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
		if (o.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.json); }
		if (o.cookie) headers.cookie = o.cookie;
		const res = await dispatch(new Request(BASE + path, { method, headers, body }), ctx, ectx);
		const text = await res.text();
		let data: any = text;
		try { data = JSON.parse(text); } catch { /* html */ }
		return { status: res.status, headers: res.headers, text, data };
	};
	const started = await call("POST", "/oauth/device_authorization", { form: { client_name: "Barry", client_id: "barry" } });
	const g = await call("GET", `/device?user_code=${started.data.user_code}`);
	assert.equal(g.status, 200);
	assert.match(g.text, /Account sign-in is unavailable/);
	assert.doesNotMatch(g.text, /id="pw"|No approval password is set yet|Approve with/);
	const csrf = /name="csrf" value="([^"]+)"/.exec(g.text)![1];
	const cookie = s.cookiePair(g.headers, "a2a_device_csrf");
	const pw = await call("POST", "/device", { form: { csrf, user_code: started.data.user_code, decision: "approve", password: "guess" }, cookie, headers: { origin: BASE } });
	assert.equal(pw.status, 400);
	assert.match(pw.text, /Account sign-in is unavailable/);

	const reg = await call("POST", "/oauth/register", { json: { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] } });
	const verifier = Buffer.from(crypto.randomBytes(32)).toString("base64url");
	const q: Record<string, string> = { response_type: "code", client_id: reg.data.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
		state: "st-u", code_challenge: await M.s256(verifier), code_challenge_method: "S256", scope: "inbox", resource: `${BASE}/mcp` };
	const consent = await call("GET", `/oauth/authorize?${new URLSearchParams(q)}`);
	assert.equal(consent.status, 200);
	assert.match(consent.text, /Account sign-in is unavailable/);
	assert.doesNotMatch(consent.text, /id="pw"|No approval password is set yet|Continue with/);
	const mCsrf = /name="csrf" value="([^"]+)"/.exec(consent.text)![1];
	const mCookie = s.cookiePair(consent.headers, "a2a_mcp_csrf");
	const mPw = await call("POST", "/oauth/authorize", { form: { ...q, csrf: mCsrf, decision: "approve", password: "guess" }, cookie: mCookie, headers: { origin: BASE } });
	assert.equal(mPw.status, 400);
	assert.match(mPw.text, /Account sign-in is unavailable/);
});

test("F11: a hosted tenant on a legacy plaintext OIDC secret logs approval_secret_unsealed once, without the value", async (t) => {
	const s = setup(); t.after(s.restore);
	const DB = d1(new URL("../migrations/", import.meta.url));
	const platform: any = { DB, PUBLIC_URL: BASE };
	const overlay = { id: "ten_legacy_log", db: DB, publicUrl: BASE,
		approval: { issuer: ISSUER, clientId: CLIENT, clientSecret: "legacy-plaintext-secret", allowedSubjects: ["owner-1"], methods: ["oidc"] } };
	const ctx = hostedTenantContext(platform, overlay);
	hostedTenantContext(platform, overlay);
	assert.equal(ctx.approvalClientSecret(), "legacy-plaintext-secret", "the legacy secret keeps working");
	const events = s.logs.filter((l) => l.includes("approval_secret_unsealed"));
	assert.equal(events.length, 1, s.logs.join("\n"));
	assert.equal(JSON.parse(events[0]).tenant, "ten_legacy_log");
	assert.equal(s.logs.some((l) => l.includes("legacy-plaintext-secret")), false);
	hostedTenantContext(platform, { ...overlay, id: "ten_sealed_log", approval: { ...overlay.approval, clientSecretRef: "secrets_enc" } });
	assert.equal(s.logs.filter((l) => l.includes("approval_secret_unsealed")).length, 1, "a sealed secret logs nothing");
});
