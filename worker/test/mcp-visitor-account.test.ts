// Visitor chat on a hosted agent: visitors sign in with the platform's issuer (scope `visitor`), against a stub issuer.
// Run: npm test
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as A from "../src/a2a.ts";
import * as M from "../src/mcp.ts";
import { dispatch } from "../src/index.ts";
import { hostedTenantContext } from "../src/tenancy.ts";
import { d1 } from "./d1.ts";

const BASE = "https://agent.example.com";
const ISSUER = "https://idp.example";
const CALLBACK = "https://chat.example.net/callback";
const JANE = `visitor_${"a".repeat(64)}`, TOM = `visitor_${"b".repeat(64)}`;

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const signJwt = (payload: Record<string, unknown>) => {
	const data = [{ alg: "RS256", kid: "k1", typ: "JWT" }, payload].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".");
	return `${data}.${crypto.createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url")}`;
};

async function setup(t: TestContext, o: { config?: Record<string, string>; env?: Record<string, string>; methods?: string[] } = {}) {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const ctx = hostedTenantContext({ DB, TENANCY: "host", VISITOR_SIGN_IN: "1", ...o.env } as any, {
		id: "ten_1", db: DB, publicUrl: BASE, ownerTokenHash: await A.sha256("owner-secret"), config: { AGENT_NAME: "Test Agent", ...o.config },
		approval: { issuer: ISSUER, clientId: "client-1", clientSecret: "client-secret", allowedSubjects: ["owner-1"], methods: o.methods ?? ["oidc"], label: "Example ID" },
	});
	let claims: Record<string, unknown> = {};
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: any) => {
		const u = new URL(String(input?.url ?? input));
		if (u.origin === ISSUER && u.pathname === "/.well-known/openid-configuration")
			return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` });
		if (u.origin === ISSUER && u.pathname === "/jwks") return Response.json({ keys: [jwk] });
		if (u.origin === ISSUER && u.pathname === "/token") return Response.json({ id_token: signJwt(claims) });
		throw new Error(`unexpected fetch ${u}`);
	}) as any;
	t.after(() => { globalThis.fetch = original; });
	let ip = 0;
	const call = async (method: string, path: string, r: { form?: Record<string, string>; json?: any; headers?: Record<string, string> } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": `198.51.100.${++ip % 250}`, ...r.headers };
		let body: string | undefined;
		if (r.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(r.form).toString(); }
		if (r.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(r.json); }
		const pending: Promise<unknown>[] = [];
		const res = await dispatch(new Request(BASE + path, { method, headers, body }), ctx, { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any);
		await Promise.allSettled(pending);
		const text = await res.text();
		let data: any = text;
		try { data = JSON.parse(text); } catch { /* html */ }
		return { status: res.status, headers: res.headers, data, text };
	};
	const owner = (method: string, path: string, json?: any) => call(method, path, { json, headers: { authorization: "Bearer owner-secret" } });
	const cookies = (h: Headers) => h.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !c.endsWith("=")).join("; ");
	const field = (text: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1] || "";
	const request = async (scope = "chat") => {
		const reg = await call("POST", "/oauth/register", { json: { client_name: "Chat App", redirect_uris: [CALLBACK] } });
		const verifier = crypto.randomBytes(32).toString("base64url");
		return { verifier, q: { response_type: "code", client_id: reg.data.client_id, redirect_uri: CALLBACK, state: "st", code_challenge: await M.s256(verifier), code_challenge_method: "S256", scope, resource: `${BASE}/mcp` } as Record<string, string> };
	};
	/** Sign in at the issuer and come back to the page that asks for a name. */
	const signIn = async (q: Record<string, string>, over: Record<string, unknown>, decision = "signin", answer = "code=c", before = () => {}) => {
		const page = await call("GET", `/oauth/authorize?${new URLSearchParams(q)}`);
		const go = await call("POST", "/oauth/authorize", { form: { ...q, csrf: field(page.text, "csrf"), decision }, headers: { origin: BASE, cookie: cookies(page.headers) } });
		assert.equal(go.status, 302, go.text);
		const loc = new URL(go.headers.get("location")!), now = Math.floor(Date.now() / 1000);
		claims = { iss: ISSUER, aud: "client-1", exp: now + 300, iat: now, nonce: loc.searchParams.get("nonce"), ...over };
		before();
		const back = await call("GET", `/oauth/authorize/oidc/callback?${answer}&state=${loc.searchParams.get("state")}`, { headers: { cookie: cookies(go.headers) } });
		return { page, loc, back };
	};
	const confirm = (q: Record<string, string>, back: { text: string; headers: Headers }, over: Record<string, string> = {}) =>
		call("POST", "/oauth/authorize", { form: { ...q, csrf: field(back.text, "csrf"), oidc_confirm: field(back.text, "oidc_confirm"), decision: "chat", visitor_name: field(back.text, "visitor_name"), ...over }, headers: { origin: BASE, cookie: cookies(back.headers) } });
	const visit = async (sub = JANE, name = "Jane Doe") => {
		const { q, verifier } = await request();
		const { back } = await signIn(q, { sub, name, visitor: true });
		assert.equal(back.status, 200, back.text);
		const done = await confirm(q, back);
		assert.equal(done.status, 302, done.text);
		const tok = await call("POST", "/oauth/token", { form: { grant_type: "authorization_code", code: new URL(done.headers.get("location")!).searchParams.get("code")!, client_id: q.client_id, redirect_uri: CALLBACK, code_verifier: verifier } });
		assert.equal(tok.status, 200, tok.text);
		return tok.data as { access_token: string; refresh_token: string; scope: string };
	};
	const send = async (v: { access_token: string }, text = "Hello") => {
		const r = await call("POST", "/mcp", { json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { text } } }, headers: { authorization: `Bearer ${v.access_token}` } });
		assert.equal(r.status, 200, r.text);
		return r.data.result.isError ? r.data.result.structuredContent.error.code as string : "sent";
	};
	const pending = async () => (await owner("GET", "/owner/pairing")).data.pending as any[];
	const decide = async (action: "approve" | "deny") => {
		const r = await owner("POST", `/owner/pairing/${(await pending())[0].userCode}/${action}`);
		assert.equal(r.status, 200, r.text);
		return r.data;
	};
	const visitors = () => (DB.db.prepare("SELECT label FROM peers WHERE source = 'visitor' AND revoked_at IS NULL ORDER BY label").all() as any[]).map((r) => r.label);
	return { DB, ctx, call, owner, request, signIn, confirm, visit, send, pending, decide, visitors };
}

test("policy: hosted chat needs the platform's visitor sign-in; people start open, agents on ask", async (t) => {
	const policy = async (o: Parameters<typeof setup>[1]) => (await (await setup(t, o)).owner("GET", "/owner/mcp")).data.visitors;
	assert.equal(await policy({}), "ask");
	assert.equal(await policy({ config: { AGENT_KIND: "person" } }), "open");
	assert.equal(await policy({ config: { AGENT_KIND: "person", MCP_VISITORS: "ask" } }), "ask");
	assert.equal(await policy({ config: { MCP_VISITORS: "open" } }), "open");
	assert.equal(await policy({ env: { VISITOR_SIGN_IN: "" }, config: { MCP_VISITORS: "open" } }), "off");
	assert.equal(await policy({ methods: ["password"], config: { MCP_VISITORS: "open" } }), "off", "no issuer to sign in with");
});

test("sign-in: the visitor goes to the issuer, comes back to a prefilled name, and the owner approves once", async (t) => {
	const s = await setup(t);
	const { q, verifier } = await s.request();
	const { page, loc, back } = await s.signIn(q, { sub: JANE, name: "Jane Doe", visitor: true });
	assert.match(page.text, /Continue with Example ID/);
	assert.doesNotMatch(page.text, /name="visitor_name"/, "no name without a sign-in");
	assert.equal(loc.searchParams.get("scope"), "openid visitor");
	assert.match(back.text, /name="visitor_name" value="Jane Doe"/);
	for (const p of [page, back]) {
		assert.match(p.text, /Your email and account ID are not shared/);
		assert.match(p.text, /The owner can also see your network \(IP\) address and country/);
	}
	assert.match(back.text, /You're signed in with Example ID/);
	assert.doesNotMatch(back.text, /visitor_a/, "the pseudonym is not shown");
	assert.equal((await s.confirm(q, back, { oidc_confirm: "" })).status, 400);
	const empty = await s.confirm(q, back, { visitor_name: "" });
	assert.equal(empty.status, 400);
	assert.match(empty.text, /name="oidc_confirm" value="[^"]+"/, "a missing name does not spend the sign-in");
	assert.match(empty.text, /You're signed in with Example ID/);
	const done = await s.confirm(q, back);
	assert.equal(done.status, 302, done.text);
	assert.equal((await s.confirm(q, back)).status, 400, "single use");
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: "authorization_code", code: new URL(done.headers.get("location")!).searchParams.get("code")!, client_id: q.client_id, redirect_uri: CALLBACK, code_verifier: verifier } });
	assert.equal(tok.data.scope, "chat");
	assert.deepEqual((await s.pending()).map((p) => [p.clientName, p.visitor]), [["Jane Doe", { app: "Chat App", signedIn: true }]]);
	assert.equal(await s.send(tok.data), "approval_pending");
	await s.decide("approve");
	assert.equal(await s.send(tok.data), "sent");
	assert.equal(JSON.stringify(s.DB.db.prepare("SELECT * FROM visitor_accounts").all()).includes(JANE), false, "stored hashed");
});

test("sign-in: a visitor who cancels can sign in again or go back to the app", async (t) => {
	const s = await setup(t);
	for (const [answer, claims, text] of [["error=access_denied", {}, /Sign-in was cancelled\. Nothing was shared/], ["error=server_error", {}, /Sign-in didn&#39;t finish\. Nothing was shared/], ["code=c", { sub: "owner-1" }, /Sign-in didn&#39;t finish\. Nothing was shared/]] as const) {
		const { q } = await s.request();
		const { back } = await s.signIn(q, claims, "signin", answer);
		assert.equal(back.status, 400);
		assert.match(back.text, text);
		assert.doesNotMatch(back.text, /name="visitor_name"|name="oidc_confirm"/, "no name without a sign-in");
		const post = (decision: string) => s.call("POST", "/oauth/authorize", { form: { ...q, csrf: /name="csrf" value="([^"]*)"/.exec(back.text)![1], decision },
			headers: { origin: BASE, cookie: back.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") } });
		assert.equal(new URL((await post("signin")).headers.get("location")!).origin, ISSUER);
		const app = new URL((await post("deny")).headers.get("location")!);
		assert.deepEqual([app.origin + app.pathname, app.searchParams.get("error"), app.searchParams.get("state")], [CALLBACK, "access_denied", "st"]);
	}
	const { q } = await s.request();
	const page = await s.call("GET", `/oauth/authorize?${new URLSearchParams(q)}`);
	const go = await s.call("POST", "/oauth/authorize", { form: { ...q, csrf: /name="csrf" value="([^"]*)"/.exec(page.text)![1], decision: "signin" }, headers: { origin: BASE, cookie: page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") } });
	const stranger = await s.call("GET", `/oauth/authorize/oidc/callback?error=access_denied&state=${new URL(go.headers.get("location")!).searchParams.get("state")}`);
	assert.match(stranger.text, /<h1>Chat with Test Agent<\/h1>.*started in another browser/s);
	assert.doesNotMatch(stranger.text, /<form/, "another browser gets no form");
	const reload = await s.call("GET", `/oauth/authorize/oidc/callback?code=c&state=${new URL(go.headers.get("location")!).searchParams.get("state")}`);
	assert.match(reload.text, /<h1>Chat with Test Agent<\/h1>.*was already used/s, "a used sign-in keeps the visitor's wording");
	assert.doesNotMatch(reload.text, /MCP client|approved/);
	// the issuer settings went away while the visitor was signing in
	const gate = s.ctx.gates.approvalOidc;
	const { back } = await s.signIn((await s.request()).q, {}, "signin", "code=c", () => { (s.ctx.gates as any).approvalOidc = { ...gate, clientId: "" }; });
	assert.match(back.text, /isn&#39;t available right now\. Nothing was shared/);
	assert.doesNotMatch(back.text, /another browser|not configured/);
	// the owner turned visitor chat off while the visitor was signing in
	(s.ctx.gates as any).approvalOidc = gate;
	const late = await s.signIn((await s.request()).q, { sub: JANE, name: "Jane", visitor: true }, "signin", "code=c", () => { (s.ctx as any).MCP_VISITORS = "off"; });
	assert.equal(late.back.status, 400);
	assert.match(late.back.text, /This connection can&#39;t be finished any more\. Nothing was shared\. Start again from your app\./);
});

test("sign-in: a proof belongs to one connection", async (t) => {
	const s = await setup(t);
	const a = await s.request(), b = await s.request();
	const { back } = await s.signIn(a.q, { sub: JANE, name: "Jane", visitor: true });
	const other = await s.confirm(b.q, back);
	assert.equal(other.status, 400);
	assert.match(other.text, /for another connection/);
});

test("sign-in: a visitor's token never approves the owner's inbox, and an owner's token never signs in a visitor", async (t) => {
	const s = await setup(t);
	const inbox = await s.request("inbox");
	for (const over of [{ sub: "owner-1", visitor: true }, { sub: JANE, visitor: true }, { sub: JANE }])
		assert.equal((await s.signIn(inbox.q, over, "oidc")).back.status, 400);
	const chat = await s.request();
	for (const over of [{ sub: "owner-1" }, { sub: "owner-1", visitor: true }, { sub: JANE }])
		assert.equal((await s.signIn(chat.q, over)).back.status, 400);
	const owner = await s.signIn(inbox.q, { sub: "owner-1" }, "oidc");
	assert.match(owner.back.text, /Confirm connection/);
	const crossed = await s.confirm(chat.q, owner.back, { visitor_name: "Jane" });
	assert.equal(crossed.status, 400, "an owner confirmation is not a visitor's");
	assert.equal(s.DB.db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get()!.n, 0);
});

test("one account is one visitor: a second app needs no second approval and disconnecting one keeps the other", async (t) => {
	const s = await setup(t);
	const claude = await s.visit(), chatgpt = await s.visit();
	assert.equal((await s.pending()).length, 1, "one request for the account");
	await s.decide("approve");
	assert.deepEqual([await s.send(claude), await s.send(chatgpt)], ["sent", "sent"]);
	assert.deepEqual(s.visitors(), ["visitor-Jane-Doe"]);
	await s.call("POST", "/oauth/revoke", { form: { token: claude.access_token } });
	assert.equal(await s.send(chatgpt), "sent");
	const again = await s.visit();
	assert.deepEqual([(await s.pending()).length, await s.send(again)], [0, "sent"]);
	assert.deepEqual(s.visitors(), ["visitor-Jane-Doe"]);
});

test("open: accounts write at once, share limits across apps, and a removed account stays out", async (t) => {
	const s = await setup(t, { config: { AGENT_KIND: "person" } });
	const jane = await s.visit(), phone = await s.visit(), tom = await s.visit(TOM, "Tom");
	assert.deepEqual([await s.send(jane), await s.send(phone), await s.send(jane), await s.send(phone)], ["sent", "sent", "sent", "too_many_unanswered"]);
	assert.equal(await s.send(tom), "sent");
	assert.deepEqual(s.visitors(), ["visitor-Jane-Doe", "visitor-Tom"]);
	assert.equal((await s.owner("DELETE", "/owner/peers/visitor-Jane-Doe")).status, 200);
	assert.equal(await s.send(phone), "visitor_ended");
	const back = await s.visit(JANE, "Somebody Else");
	assert.equal(await s.send(back), "visitor_ended", "a new sign-in and name do not help");
	assert.deepEqual(s.visitors(), ["visitor-Tom"]);
	// after a week they can ask, and only the owner lets them in
	s.DB.db.prepare("UPDATE peers SET revoked_at = ? WHERE label = 'visitor-Jane-Doe'").run(new Date(Date.now() - 8 * 86400_000).toISOString());
	assert.equal(await s.send(back), "approval_pending");
	await s.decide("approve");
	assert.equal(await s.send(back), "sent");
});

test("a declined account stays declined in a new sign-in", async (t) => {
	const s = await setup(t);
	const jane = await s.visit();
	await s.decide("deny");
	assert.equal(await s.send(jane), "visitor_denied");
	const again = await s.visit();
	assert.equal(await s.send(again), "visitor_ended");
	assert.equal((await s.pending()).length, 0);
});

test("two apps that ask at once file one request, and a decline also stops an app that was let in", async (t) => {
	const s = await setup(t);
	const claude = await s.visit(), chatgpt = await s.visit();
	const [first] = s.DB.db.prepare("SELECT * FROM device_requests").all() as any[];
	s.DB.db.prepare("DELETE FROM device_requests").run();
	assert.deepEqual(await Promise.all([s.send(claude), s.send(chatgpt)]), ["approval_pending", "approval_pending"]);
	assert.equal((await s.pending()).length, 1);
	await s.decide("approve");
	assert.deepEqual([await s.send(claude), await s.send(chatgpt)], ["sent", "sent"]);
	// a request left over from before the approval
	const cols = Object.keys(first);
	s.DB.db.prepare(`INSERT INTO device_requests (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => first[c]));
	await s.decide("deny");
	assert.deepEqual([await s.send(claude), await s.send(chatgpt)], ["visitor_ended", "visitor_ended"]);
	assert.deepEqual(s.visitors(), []);
	assert.equal(await s.send(await s.visit()), "visitor_ended", "a new sign-in doesn't get around it");
});

test("an approved account that comes back takes a free place, and keeps its approval while there is none", async (t) => {
	const s = await setup(t);
	const jane = await s.visit();
	await s.decide("approve");
	assert.equal(await s.send(jane), "sent");
	await s.call("POST", "/oauth/revoke", { form: { token: jane.access_token } });
	for (let i = 0; i < 100; i++) s.DB.db.prepare("INSERT INTO peers (label, token_hash, created_at, source) VALUES (?, ?, ?, 'visitor')").run(`visitor-x-${i}`, `h${i}`, new Date().toISOString());
	const back = await s.visit();
	assert.equal(await s.send(back), "visitors_full");
	assert.equal((await s.pending()).length, 0, "the owner isn't asked again");
	assert.equal((await s.owner("DELETE", "/owner/peers/visitor-x-0")).status, 200);
	assert.deepEqual([await s.send(back), await s.send(await s.visit())], ["sent", "sent"], "a second app shares the place");
});

test("open: letting an account in never undoes a removal made at the same moment", async (t) => {
	const s = await setup(t, { config: { MCP_VISITORS: "open" } });
	const claude = await s.visit(), chatgpt = await s.visit();
	assert.deepEqual(s.visitors(), [], "nobody has written yet");
	// hold Claude's admission just before it claims the account: ChatGPT gets in and the owner removes the account
	const prepare = s.DB.prepare;
	let raced = false;
	(s.DB as any).prepare = function (sql: string) {
		const stmt: any = prepare.call(s.DB, sql);
		if (raced || !sql.startsWith("INSERT INTO visitor_accounts (subject, peer_label")) return stmt;
		raced = true;
		return { bind: (...args: any[]) => ({ run: async () => {
			assert.equal(await s.send(chatgpt), "sent");
			const label = (s.DB.db.prepare("SELECT peer_label FROM visitor_accounts").get() as any).peer_label;
			assert.equal((await s.owner("DELETE", `/owner/peers/${label}`)).status, 200);
			return stmt.bind(...args).run();
		} }) };
	};
	assert.equal(await s.send(claude), "visitor_ended");
	assert.ok(raced);
	assert.deepEqual(s.visitors(), [], "no peer is left behind");
	assert.deepEqual([await s.send(claude), await s.send(chatgpt)], ["visitor_ended", "visitor_ended"]);
});
