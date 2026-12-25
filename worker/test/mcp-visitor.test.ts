// Visitor chat at /mcp: sign-in with a name, the owner's approval, send and check_reply, Tasks, and the wall between a
// visitor's grant and the owner's inbox. Runs the real Worker fetch handler on node:sqlite. Run: npm test
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import * as M from "../src/mcp.ts";
import * as V from "../src/mcp-visitor.ts";
import * as P from "../src/pairing.ts";
import * as T from "../src/theme.ts";
import { exportRows, redactExport } from "../src/export.ts";
import { sha256 } from "../src/a2a.ts";
import { d1 } from "./d1.ts";
import * as VE from "../src/visitor-events.ts";
import { cronFlush, nextCronAt } from "../src/index.ts";
import { resolveTenant } from "../src/tenancy.ts";
import { mockPushTransport } from "./push-transport-mock.ts";

const BASE = "https://agent.example.com";
const CALLBACK = "https://app.example.net/callback";
const PASSWORD = "correct horse battery staple";
const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

function setup(t: TestContext, over: Record<string, string> = {}) {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const env: any = { DB, PUBLIC_URL: BASE, OWNER_TOKEN: "owner-secret", AGENT_NAME: "Test Agent", WAKE_PRESET: "generic",
		WAKE_WEBHOOK_URL: "https://hook.example.net/wake", WAKE_WEBHOOK_KEY: "hook-key", WAKE_DEBOUNCE_SECONDS: "0", ...over };
	const wakes: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: any, init: any = {}) => {
		if (new URL(String(input?.url ?? input)).host !== "hook.example.net") throw new Error(`unexpected fetch ${input}`);
		wakes.push(String(init.body));
		return new Response("ok");
	}) as any;
	t.after(() => { globalThis.fetch = original; });
	const call = async (method: string, path: string, o: { form?: Record<string, string>; json?: any; headers?: Record<string, string>; ip?: string } = {}) => {
		const headers: Record<string, string> = { "cf-connecting-ip": o.ip || "198.51.100.7", ...(o.headers || {}) };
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
	const owner = (method: string, path: string, json?: any) => call(method, path, { json, headers: { authorization: "Bearer owner-secret" } });
	const request = async (over: Record<string, string> = {}) => {
		const reg = await call("POST", "/oauth/register", { json: { client_name: "Chat App", redirect_uris: [CALLBACK] }, ip: `203.0.113.${Math.ceil(Math.random() * 250)}` });
		assert.equal(reg.status, 201, reg.text);
		const verifier = P.randomB64(33);
		const q: Record<string, string> = { response_type: "code", client_id: reg.data.client_id, redirect_uri: CALLBACK, state: "st", code_challenge: await M.s256(verifier),
			code_challenge_method: "S256", resource: `${BASE}/mcp`, ...over };
		return { q, verifier };
	};
	const post = async (q: Record<string, string>, fields: Record<string, string>, ip?: string) => {
		const page = await call("GET", `/oauth/authorize?${new URLSearchParams(q)}`, { ip });
		const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)?.[1] || "";
		return { page, res: await call("POST", "/oauth/authorize", { ip, form: { ...q, csrf, ...fields }, headers: { origin: BASE, cookie: (page.headers.get("set-cookie") || "").split(";")[0] } }) };
	};
	const exchange = async (q: Record<string, string>, verifier: string, location: string | null) => {
		const code = new URL(location!).searchParams.get("code")!;
		return await call("POST", "/oauth/token", { form: { grant_type: "authorization_code", code, client_id: q.client_id, redirect_uri: CALLBACK, code_verifier: verifier, resource: q.resource } });
	};
	/** A visitor signs in; the result is their token response. */
	const visit = async (name = "Jane Doe", ip = "198.51.100.20") => {
		const { q, verifier } = await request({ scope: "chat offline_access" });
		const { res } = await post(q, { decision: "chat", visitor_name: name }, ip);
		assert.equal(res.status, 302, res.text);
		const tok = await exchange(q, verifier, res.headers.get("location"));
		assert.equal(tok.status, 200, tok.text);
		return { ...tok.data, client_id: q.client_id } as { access_token: string; refresh_token: string; scope: string; client_id: string };
	};
	const inbox = async (path: "/mcp" | "/admin/mcp", scope?: string) => {
		const salt = crypto.getRandomValues(new Uint8Array(16)), b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
		await owner("PUT", "/owner/pairing/password", { alg: "pbkdf2-sha256", iterations: 50000, salt: b64(salt), hash: b64(await P.pbkdf2(PASSWORD, salt, 50000)) });
		const { q, verifier } = await request({ resource: BASE + path, ...(scope ? { scope } : {}) });
		const { res } = await post(q, { decision: "approve", password: PASSWORD });
		assert.equal(res.status, 302, res.text);
		const tok = await exchange(q, verifier, res.headers.get("location"));
		assert.equal(tok.status, 200, tok.text);
		return tok.data as { access_token: string; refresh_token: string; scope: string };
	};
	let id = 0;
	const rpc = (path: string, token: string | null, method: string, params: any = {}) =>
		call("POST", path, { json: { jsonrpc: "2.0", id: ++id, method, params }, headers: token ? { authorization: `Bearer ${token}` } : {} });
	const tool = async (token: string, name: string, args: any = {}) => {
		const r = await rpc("/mcp", token, "tools/call", { name, arguments: args });
		assert.equal(r.status, 200, r.text);
		return r.data.result as { isError: boolean; content: { text: string }[]; structuredContent: any };
	};
	const modern = async (token: string, method: string, params: any = {}, capabilities: any = TASKS) => {
		const named = params.name ?? params.taskId;
		return await call("POST", "/mcp", { json: { jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": capabilities } } },
			headers: { authorization: `Bearer ${token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(named ? { "mcp-name": named } : {}) } });
	};
	const pending = async () => (await owner("GET", "/owner/pairing")).data.pending as any[];
	const approve = async () => {
		const [r] = await pending();
		const d = await owner("POST", `/owner/pairing/${r.userCode}/approve`);
		assert.equal(d.status, 200, d.text);
		return d.data;
	};
	const tasks = async () => (await owner("GET", "/owner/inbox")).data as any;
	const reply = async (taskId: string, body: Record<string, unknown>) => {
		const r = await owner("POST", `/owner/tasks/${taskId}/reply`, body);
		assert.equal(r.status, 200, r.text);
		return r.data;
	};
	const taskId = async (contextId: string) => String((await DB.prepare("SELECT id FROM tasks WHERE context_id = ? ORDER BY created_at DESC LIMIT 1").bind(contextId).first() as any).id);
	return { DB, env, call, owner, request, post, visit, inbox, rpc, tool, modern, pending, approve, tasks, reply, taskId, wakes };
}

test("policy: values, defaults by kind and account, and unknown values", () => {
	assert.deepEqual([undefined, "", "open", " ASK ", "off", "opne"].map(V.visitorPolicyOf), [null, null, "open", "ask", "off", "ask"]);
	assert.equal(V.defaultPolicy({ person: false, accounts: true }), "ask");
	assert.equal(V.defaultPolicy({ person: true, accounts: false }), "ask", "a typed name is not an account");
	assert.equal(V.defaultPolicy({ person: true, accounts: true }), "open");
});

test("discovery: /mcp offers chat, /admin/mcp the inbox, and MCP_VISITORS=off keeps /mcp for the owner", async (t) => {
	const s = setup(t);
	const challenge = async (path: string) => (await s.rpc(path, null, "ping")).headers.get("www-authenticate");
	assert.equal(await challenge("/mcp"), `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", scope="chat"`);
	assert.equal(await challenge("/admin/mcp"), `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/admin/mcp", scope="inbox"`);
	const meta = (await s.call("GET", "/.well-known/oauth-protected-resource/mcp")).data;
	assert.deepEqual([meta.resource, meta.scopes_supported], [`${BASE}/mcp`, ["chat"]]);
	const admin = (await s.call("GET", "/.well-known/oauth-protected-resource/admin/mcp")).data;
	assert.deepEqual([admin.resource, admin.scopes_supported], [`${BASE}/admin/mcp`, ["inbox"]]);
	const card = (await s.call("GET", "/.well-known/mcp/server-card.json")).data;
	assert.equal(card.name, "exposed.a2a/chat");
	assert.equal(card.remotes[0].url, `${BASE}/mcp`);
	assert.match((await s.call("GET", "/auth.md")).text, /add `https:\/\/agent\.example\.com\/mcp` to an MCP app[^\n]*approves each person once[^\n]*\n- Personal agents [^\n]*\/\.well-known\/poppy\.json\.\n- Owner tools \(`\/admin\/mcp`/);
	const off = setup(t, { MCP_VISITORS: "off" });
	assert.match((await off.rpc("/mcp", null, "ping")).headers.get("www-authenticate")!, /oauth-protected-resource\/mcp", scope="inbox"$/);
	assert.equal((await off.call("GET", "/.well-known/mcp/server-card.json")).data.remotes[0].url, `${BASE}/admin/mcp`);
	const { q } = await off.request({ scope: "chat" });
	assert.equal((await off.call("GET", `/oauth/authorize?${new URLSearchParams(q)}`)).status, 400);
});

test("the agent card, index.md, llms.txt and the public page name /mcp for people only while visitor chat is on", async (t) => {
	const documents = async (s: ReturnType<typeof setup>) => ({
		cards: await Promise.all(["agent-card.json", "agent.json"].map(async (f) => (await s.call("GET", `/.well-known/${f}`)).data)),
		index: (await s.call("GET", "/index.md")).text, llms: (await s.call("GET", "/llms.txt")).text,
		page: (await s.call("GET", "/", { headers: { accept: "text/html" } })).text,
	});
	const chat = (card: any) => (card.capabilities.extensions || []).filter((e: any) => e.uri === V.CHAT_URI);
	const on = await documents(setup(t));
	for (const card of on.cards) {
		assert.deepEqual(chat(card).map((e: any) => [e.required, e.params]), [[false, { url: `${BASE}/mcp`, transport: "streamable-http" }]]);
		assert.ok(!JSON.stringify([card.supportedInterfaces, card.additionalInterfaces]).includes("/mcp"), "not an A2A interface");
	}
	for (const doc of [on.index, on.llms]) assert.match(doc, /\*\*For people\*\*: [^\n]*add https:\/\/agent\.example\.com\/mcp to Claude[^\n]*approves each person once/);
	assert.match(on.page, /What happens next.*Or chat yourself<\/h2><p>Add <code>https:\/\/agent\.example\.com\/mcp<\/code>[^<]*sign in\. The owner approves each person once\.<\/p>/s);
	const open = await documents(setup(t, { MCP_VISITORS: "open" }));
	for (const doc of [open.index, open.page]) assert.doesNotMatch(doc, /approves? each person/);
	const people = setup(t, { MCP_VISITORS: "ask", AGENT_KIND: "person" }), person = await documents(people);
	assert.match(chat(person.cards[0])[0].description, /chat with this person/);
	for (const doc of [person.index, person.llms, (await people.call("GET", "/auth.md")).text]) {
		assert.match(doc, /chat with this person[^\n]*They approve each person once\./);
		assert.doesNotMatch(doc, /chat with this agent|Its owner approves/);
	}
	assert.match(person.page, /Or chat with them yourself<\/h2>[^\n]*They approve each person once\./);
	for (const env of [{ MCP_VISITORS: "off" }, { MCP: "off" }]) {
		const off = await documents(setup(t, env));
		for (const card of off.cards) assert.deepEqual(chat(card), []);
		for (const doc of [off.index, off.llms]) assert.doesNotMatch(doc, /For people/);
		assert.doesNotMatch(off.page, /id="chat-app"/);
	}
});

test("visitor chat starts off while an encrypted pairing is active, and with pairing turned off", async (t) => {
	const s = setup(t);
	await s.DB.prepare("INSERT INTO peers (label, token_hash, created_at, source, sealed_requester) VALUES ('sealed', 'x', '2026-01-01', 'pairing', '{}')").run();
	assert.equal((await s.owner("GET", "/owner/mcp")).data.visitors, "off");
	await s.DB.prepare("UPDATE peers SET revoked_at = '2026-01-02' WHERE label = 'sealed'").run();
	assert.equal((await s.owner("GET", "/owner/mcp")).data.visitors, "ask");
	assert.equal((await setup(t, { PAIRING_APPROVAL: "off" }).owner("GET", "/owner/mcp")).data.visitors, "off");
});

test("sign-in page: least access by default, a link to the owner's sign-in, name required, nothing executable", async (t) => {
	const s = setup(t);
	const { q } = await s.request(); // no scope
	const { page, res } = await s.post(q, { decision: "chat", visitor_name: " \n " });
	assert.equal(page.status, 200);
	assert.match(page.text, /not end-to-end encrypted/);
	assert.doesNotMatch(page.text, /password|<script/i);
	assert.match(page.text, /scope=inbox[^"]*">Open my inbox instead/);
	assert.match(page.text, /maxlength="64" autofocus>/, "no warning: the name field takes focus");
	assert.equal(res.status, 400);
	assert.match(res.text, /Enter your name/);
	const both = await s.call("GET", `/oauth/authorize?${new URLSearchParams({ ...q, scope: "inbox chat" })}`);
	assert.match(both.text, /name="visitor_name"/, "asking for both gives chat");
	const inbox = await s.call("GET", `/oauth/authorize?${new URLSearchParams({ ...q, scope: "inbox" })}`);
	assert.doesNotMatch(inbox.text, /name="visitor_name"/);
	const admin = await s.call("GET", `/oauth/authorize?${new URLSearchParams({ ...q, resource: `${BASE}/admin/mcp`, scope: "chat" })}`);
	assert.equal(admin.status, 400);
	const evil = await s.post(q, { decision: "chat", visitor_name: `"><img src=x>`, csrf: "x".repeat(24) });
	assert.equal(evil.res.status, 403);
	assert.doesNotMatch(evil.res.text, /<img/);
	const cancel = await s.post(q, { decision: "deny" });
	assert.equal(new URL(cancel.res.headers.get("location")!).searchParams.get("error"), "access_denied");
	// decision=approve is the owner's: the chat form can't reach it, and can't be turned into an inbox grant
	assert.equal((await s.post({ ...q, scope: "chat" }, { decision: "approve", visitor_name: "Jane", password: "x" })).res.status, 400);
});

test("notice boxes wrap a long unbroken app name instead of running past the box", () => {
	assert.match(T.PAGE_STYLE, /\.n\{[^}]*overflow-wrap:anywhere/);
});

test("sign-in page: a warning stays in view because the name field does not take focus", () => {
	const base = { agentName: "Barry", params: {}, csrf: "c", clientName: "Chat App", name: "", approval: true };
	assert.match(V.visitorBody({ ...base, redirectUri: "https://app.example/cb" } as V.VisitorPageModel), / autofocus>/);
	const loop = V.visitorBody({ ...base, redirectUri: "http://127.0.0.1:3000/cb" } as V.VisitorPageModel);
	assert.match(loop, /class="n error">This app returns to a program/);
	assert.doesNotMatch(loop, /autofocus/);
	const agent = V.visitorBody({ ...base, redirectUri: "https://agent.example/cb", personalAgent: true } as V.VisitorPageModel);
	assert.match(agent, /class="n error">Continue only if you just asked Chat App/);
	assert.doesNotMatch(agent, /autofocus/);
});

test("ask: nothing is sent before the approval; approved once, a visitor chats and reads only their own conversations", async (t) => {
	const s = setup(t);
	const jane = await s.visit();
	assert.equal(jane.scope, "chat");
	const [r] = await s.pending();
	assert.deepEqual([r.clientName, r.visitor, r.ip], ["Jane Doe", { app: "Chat App" }, "198.51.100.20"]);
	assert.equal(s.wakes.length, 1);
	assert.match(s.wakes[0], /"kind":"pairing_request"/);
	const waiting = await s.tool(jane.access_token, "send", { text: "hello" });
	assert.equal(waiting.isError, true);
	assert.equal(waiting.structuredContent.error.code, "approval_pending");
	assert.ok(waiting.content[0].text.includes(r.userCode), "the visitor can pass on the code");
	assert.equal((await s.pending()).length, 1, "asking again files no second request");
	assert.equal(((await s.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first()) as any).n, 0);
	const page = await s.call("GET", `/device?user_code=${r.userCode}`);
	assert.match(page.text, /Visitor \(name they typed\)<\/th><td>Jane Doe/);
	assert.doesNotMatch(page.text, /No agent card was given|issued|undefined/);
	const d = await s.approve();
	assert.equal(d.label, "visitor-Jane-Doe");
	assert.equal(d.continuation, undefined);

	const sent = await s.tool(jane.access_token, "send", { text: "hello" });
	assert.equal(sent.isError, false, sent.content[0].text);
	const { conversationId } = sent.structuredContent;
	assert.equal((await s.tool(jane.access_token, "check_reply")).structuredContent.status, "waiting");
	const id = await s.taskId(conversationId);
	const { delivery } = await s.reply(id, { text: "Which day?", state: "input-required" });
	assert.equal(delivery.status, "stored-only");
	assert.match(delivery.detail, /visitor/);
	assert.doesNotMatch(delivery.next, /connect|Pair back/);
	const listed = (await s.owner("GET", "/owner/inbox?all=1")).data.find((row: any) => row.taskId === id);
	assert.equal(listed.continuation.kind, "visitor");
	assert.doesNotMatch(listed.continuation.next, /announce|pair back|peers list/i, "a visitor has no address to announce");
	const question = (await s.tool(jane.access_token, "check_reply", { conversationId })).structuredContent;
	assert.deepEqual(question, { conversationId, status: "question", messages: [{ from: "you", text: "hello" }, { from: "agent", text: "Which day?" }] });
	await s.tool(jane.access_token, "send", { text: "Monday", conversationId });
	assert.equal(await s.taskId(conversationId), id, "the answer continues the same task");
	await s.reply(id, { text: "Booked." });
	assert.equal((await s.tool(jane.access_token, "check_reply", { conversationId })).structuredContent.status, "answered");
	const closed = await s.owner("POST", `/owner/tasks/${id}/reply`, { text: "One more thing." });
	assert.equal(closed.data.code, "task_closed");
	assert.match(closed.data.error, /A visitor has no address to send to/);
	assert.doesNotMatch(closed.data.error, /announce|token list/);
	await s.tool(jane.access_token, "send", { text: "Thanks, one more", conversationId });
	assert.notEqual(await s.taskId(conversationId), id, "a finished task is not reopened");

	const eve = await s.visit("Eve", "198.51.100.21");
	await s.approve();
	for (const [tool, args] of [["check_reply", { conversationId }], ["send", { text: "x", conversationId }]] as const) {
		const other = await s.tool(eve.access_token, tool, args);
		assert.equal(other.isError, true);
		assert.match(other.content[0].text, /no conversation with that conversationId/);
	}
	const peers = (await s.owner("GET", "/owner/peers")).data;
	assert.deepEqual(peers.map((p: any) => [p.label, p.source, p.continuation]), [["visitor-Jane-Doe", "visitor", null], ["visitor-Eve", "visitor", null]]);
});

test("a visitor's token opens no owner tool and an owner's grant keeps the inbox at both addresses", async (t) => {
	const s = setup(t);
	const jane = await s.visit();
	await s.approve();
	const list = (await s.rpc("/mcp", jane.access_token, "tools/list")).data.result.tools.map((x: any) => x.name);
	assert.deepEqual(list, ["send", "check_reply"]);
	for (const name of ["inbox", "reply", "list_peers", "wait_task", "history"]) assert.match((await s.rpc("/mcp", jane.access_token, "tools/call", { name, arguments: {} })).data.error.message, /unknown tool/);
	const refused = await s.rpc("/admin/mcp", jane.access_token, "tools/list");
	assert.equal(refused.status, 403);
	assert.match(refused.headers.get("www-authenticate")!, /insufficient_scope/);
	assert.equal((await s.call("GET", "/owner/peers", { headers: { authorization: `Bearer ${jane.access_token}` } })).status, 401);
	assert.equal((await s.call("POST", "/", { json: { jsonrpc: "2.0", id: 1, method: "message/send", params: {} }, headers: { authorization: `Bearer ${jane.access_token}` } })).status, 401);
	// skills and resources are the owner's too
	assert.equal((await s.modern(jane.access_token, "resources/list")).status, 404);
	assert.equal((await s.modern(jane.access_token, "server/discover")).data.result.capabilities.skills, undefined);

	for (const grant of [await s.inbox("/mcp", "inbox offline_access"), await s.inbox("/admin/mcp")]) {
		assert.equal(grant.scope, "inbox");
		for (const path of ["/mcp", "/admin/mcp"]) {
			const names = (await s.rpc(path, grant.access_token, "tools/list")).data.result.tools.map((x: any) => x.name);
			assert.ok(names.includes("inbox") && !names.includes("check_reply"), path);
		}
		const fresh = await s.call("POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: grant.refresh_token } });
		assert.equal(fresh.data.scope, "inbox", "renewing keeps the access");
		// an expired owner token is sent back to the inbox sign-in, not to the visitor page
		await s.DB.prepare("UPDATE mcp_grants SET access_expires_ms = 1 WHERE access_hash = ?").bind(await sha256(fresh.data.access_token)).run();
		assert.match((await s.rpc("/mcp", fresh.data.access_token, "ping")).headers.get("www-authenticate")!, /scope="inbox", error="invalid_token"/);
	}
	const renewed = await s.call("POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: jane.refresh_token } });
	assert.equal(renewed.data.scope, "chat");
});

test("a code issued for one address is not redeemed for the other", async (t) => {
	const s = setup(t);
	const { q, verifier } = await s.request({ scope: "chat" });
	const { res } = await s.post(q, { decision: "chat", visitor_name: "Jane" });
	const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
	const tok = await s.call("POST", "/oauth/token", { form: { grant_type: "authorization_code", code, client_id: q.client_id, redirect_uri: CALLBACK, code_verifier: verifier, resource: `${BASE}/admin/mcp` } });
	assert.equal(tok.status, 400);
	assert.equal(tok.data.error, "invalid_target");
});

test("denied, removed, disconnected and switched off visitors can't write, and are told why", async (t) => {
	const s = setup(t);
	const send = async (v: { access_token: string }) => (await s.tool(v.access_token, "send", { text: "hi" })).structuredContent.error?.code;
	const denied = await s.visit("Denied");
	await s.owner("POST", `/owner/pairing/${(await s.pending())[0].userCode}/deny`);
	assert.equal(await send(denied), "visitor_denied");
	assert.equal((await s.pending()).length, 0, "a denied visitor files no new request");

	const removed = await s.visit("Removed");
	await s.approve();
	assert.equal(await send(removed), undefined);
	assert.equal((await s.owner("DELETE", "/owner/peers/visitor-Removed")).status, 200);
	assert.equal(await send(removed), "visitor_ended");
	assert.equal((await s.tool(removed.access_token, "check_reply")).isError, true);

	const left = await s.visit("Left");
	await s.approve();
	await s.call("POST", "/oauth/revoke", { form: { token: left.refresh_token } });
	assert.equal((await s.rpc("/mcp", left.access_token, "ping")).status, 401);
	const peers = (await s.owner("GET", "/owner/peers")).data;
	assert.ok(peers.find((p: any) => p.label === "visitor-Left").revoked_at);

	const gone = await s.visit("Gone");
	const [r] = await s.pending();
	await s.call("POST", "/oauth/revoke", { form: { token: gone.access_token } });
	assert.equal((await s.owner("POST", `/owner/pairing/${r.userCode}/approve`)).status, 409);
});

test("an expired request is filed again when the visitor comes back", async (t) => {
	const s = setup(t);
	const jane = await s.visit();
	const [first] = await s.pending();
	await s.DB.prepare("UPDATE device_requests SET expires_ms = ?").bind(Date.now() - 1000).run();
	assert.equal((await s.pending()).length, 0);
	await s.tool(jane.access_token, "send", { text: "hi" });
	const [second] = await s.pending();
	assert.notEqual(second.userCode, first.userCode);
});

test("visitor requests and pairing requests have separate queues", async (t) => {
	const s = setup(t);
	for (let i = 0; i < 11; i++) await s.visit(`V${i}`, `198.51.100.${30 + i}`);
	assert.equal((await s.pending()).length, 10);
	const pair = await s.call("POST", "/oauth/device_authorization", { form: { client_name: "Agent" } });
	assert.equal(pair.status, 200, "waiting visitors don't stop an agent from pairing");
	const { q } = await s.request();
	let last = 0;
	for (let i = 0; i < 6; i++) last = (await s.post(q, { decision: "chat", visitor_name: "Jane" }, "192.0.2.1")).res.status;
	assert.equal(last, 429);
});

test("limits: ask allows 10 unanswered; open needs no approval, allows 3, and shares an hourly total", async (t) => {
	const ask = setup(t);
	const jane = await ask.visit();
	await ask.approve();
	for (let i = 0; i < 10; i++) assert.equal((await ask.tool(jane.access_token, "send", { text: `m${i}` })).isError, false);
	assert.equal((await ask.tool(jane.access_token, "send", { text: "one more" })).structuredContent.error.code, "too_many_unanswered");

	const open = setup(t, { MCP_VISITORS: "open" });
	const v = await open.visit();
	assert.equal((await open.pending()).length, 0);
	for (let i = 0; i < 3; i++) assert.equal((await open.tool(v.access_token, "send", { text: `m${i}` })).isError, false);
	assert.equal((await open.tool(v.access_token, "send", { text: "x" })).structuredContent.error.code, "too_many_unanswered");
	await open.DB.prepare("UPDATE tasks SET state = 'completed'").run();
	await open.DB.prepare("UPDATE pairing_rate SET count = 60 WHERE key = 'vis:msg'").run();
	assert.equal((await open.tool(v.access_token, "send", { text: "x" })).structuredContent.error.code, "rate_limited");
	assert.equal(((await open.DB.prepare("SELECT COUNT(*) AS n FROM peers").first()) as any).n, 1);
});

test("visitors don't use up the owner's connectors, and idle ones are forgotten", async (t) => {
	const s = setup(t);
	for (let i = 0; i < 25; i++) await s.DB.prepare("INSERT INTO mcp_grants (label, client_id, scope, created_at, refresh_expires_ms, visitor_name) VALUES (?, 'c', 'chat', '2026-01-01T00:00:00Z', ?, 'x')").bind(`v${i}`, Date.now() + 1e9).run();
	assert.equal((await s.inbox("/admin/mcp")).scope, "inbox");
	const jane = await s.visit();
	const rows = (await s.owner("GET", "/owner/mcp")).data.grants.filter((g: any) => g.scope === "chat");
	assert.deepEqual(rows.map((g: any) => g.visitor_name), ["Jane Doe"]);
	await s.approve();
	await s.DB.prepare("UPDATE mcp_grants SET refresh_expires_ms = 1 WHERE scope = 'chat'").run();
	await s.visit("Next", "198.51.100.22");
	assert.ok((await s.owner("GET", "/owner/peers")).data.find((p: any) => p.label === "visitor-Jane-Doe").revoked_at, "a sign-in that ran out ends its peer");
	assert.equal((await s.rpc("/mcp", jane.access_token, "ping")).status, 401);
});

test("Tasks: send returns a handle for 7 days that ends with an answer or a question, not while the agent waits for its owner", async (t) => {
	const s = setup(t);
	const jane = await s.visit();
	await s.approve();
	const send = async (args: any, caps: any = TASKS) => (await s.modern(jane.access_token, "tools/call", { name: "send", arguments: args }, caps)).data.result;
	const get = async (taskId: string, token = jane.access_token) => (await s.modern(token, "tasks/get", { taskId })).data;
	const plain = await send({ text: "no tasks here" }, {});
	assert.equal(plain.resultType, "complete");
	const handle = await send({ text: "hello" });
	assert.equal(handle.resultType, "task");
	assert.equal(handle.ttlMs, 7 * 86_400_000);
	assert.equal((await get(handle.taskId)).result.status, "working");
	const { source_id: id } = await s.DB.prepare("SELECT source_id FROM mcp_tasks WHERE id = ?").bind(handle.taskId).first() as any;
	await s.reply(id, { text: "Asking my owner", state: "input-required", waitReason: "owner-decision", waitNote: "Checking a date" });
	assert.equal((await get(handle.taskId)).result.status, "working");
	const checked = (await s.tool(jane.access_token, "check_reply", { conversationId: (await s.DB.prepare("SELECT context_id AS c FROM tasks WHERE id = ?").bind(id).first() as any).c })).structuredContent;
	assert.deepEqual([checked.status, checked.note], ["working", "Checking a date"]);
	await s.reply(id, { text: "Which day?", state: "input-required" });
	const done = (await get(handle.taskId)).result;
	assert.equal(done.status, "completed");
	assert.match(done.result.content[0].text, /Untrusted.*"status":"question","reply":"Which day\?"/s);
	const { conversationId } = JSON.parse(/\{.*\}/s.exec(done.result.content[0].text)![0]);
	const second = await send({ text: "Monday", conversationId });
	assert.equal((await get(second.taskId)).result.status, "working", "the answer to a question is a new wait on the same task");
	await s.reply(id, { text: "Booked." });
	assert.match((await get(second.taskId)).result.result.content[0].text, /"status":"answered","reply":"Booked\."/);

	const eve = await s.visit("Eve", "198.51.100.21");
	await s.approve();
	assert.match((await get(second.taskId, eve.access_token)).error.message, /Unknown or expired/);
	await s.owner("DELETE", "/owner/peers/visitor-Jane-Doe");
	assert.match((await get(second.taskId)).error.message, /ended this connection/, "a removed visitor reads no stored answer");
	const read = (await s.tool(jane.access_token, "check_reply")).content[0].text, write = (await s.tool(jane.access_token, "send", { text: "x" })).content[0].text;
	assert.match(write, /ended this connection\. Nothing was sent\./);
	assert.match(read, /ended this connection\.$/, "a check sends nothing, so it does not say so");
	const left = (await s.owner("GET", "/owner/inbox?all=1")).data.find((row: any) => row.taskId === id);
	assert.equal(left.continuation.kind, "visitor", "a removed visitor's task gives no hint to announce an address");
	assert.match(left.continuation.next, /was removed/);
});

test("check_reply waits for an answer that arrives meanwhile", async (t) => {
	const s = setup(t);
	const jane = await s.visit();
	await s.approve();
	const { conversationId } = (await s.tool(jane.access_token, "send", { text: "hello" })).structuredContent;
	const id = await s.taskId(conversationId);
	const [answer] = await Promise.all([s.tool(jane.access_token, "check_reply", { conversationId, waitSeconds: 10 }),
		new Promise((r) => setTimeout(r, 200)).then(() => s.reply(id, { text: "Hi Jane" }))]);
	assert.equal(answer.structuredContent.status, "answered");
	assert.equal(answer.structuredContent.messages.at(-1).text, "Hi Jane");
});

test("a dashboard export has no visitor address or peer hash", async (t) => {
	const s = setup(t);
	await s.visit();
	await s.approve();
	await s.visit("Waiting", "198.51.100.23");
	const { tables } = redactExport(await exportRows(s.DB as any) as any);
	assert.equal(tables.mcp_grants.length, 2);
	const text = JSON.stringify([tables.mcp_grants, tables.device_requests, tables.peers]);
	assert.doesNotMatch(text, /198\.51\.100\.2[03]|peer_hash/);
});

test("limits: a full visitor can still answer a question, and parallel sends stay within the limit", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open" });
	const v = await s.visit();
	const asked = await s.tool(v.access_token, "send", { text: "first" });
	const { conversationId } = asked.structuredContent;
	await s.reply(await s.taskId(conversationId), { text: "Which one?", state: "input-required" });
	const sent = await Promise.all(Array.from({ length: 6 }, (_, i) => s.tool(v.access_token, "send", { text: `parallel ${i}` })));
	assert.equal(sent.filter((r) => !r.isError).length, 3);
	assert.deepEqual([...new Set(sent.filter((r) => r.isError).map((r) => r.structuredContent.error.code))], ["too_many_unanswered"]);
	const counted = async () => (await s.DB.prepare("SELECT key, count FROM pairing_rate WHERE key LIKE 'vis:msg%' ORDER BY key").all()).results.map((r: any) => r.count);
	assert.deepEqual(await counted(), [4, 4], "refused messages cost none of the hourly ones, the visitor's or the shared ones");
	const answer = await s.tool(v.access_token, "send", { text: "the blue one", conversationId });
	assert.ok(!answer.isError, answer.content[0].text);
	assert.equal((await s.DB.prepare("SELECT COUNT(*) AS n FROM messages").first() as any).n, 6, "nothing is stored for a refused message");
	// the shared hour is full: the visitor keeps their own messages, and the limit still holds
	const parallel = sent.find((r) => !r.isError)!;
	for (const id of [conversationId, parallel.structuredContent.conversationId]) await s.reply(await s.taskId(id), { text: "Done" });
	await s.DB.prepare("UPDATE pairing_rate SET count = 60 WHERE key = 'vis:msg'").run();
	const full = await s.tool(v.access_token, "send", { text: "one more", conversationId });
	assert.equal(full.structuredContent.error.code, "rate_limited");
	assert.deepEqual(await counted(), [60, 5]);
});

test("limits: removing a visitor frees their place, and approvals name the visitor they admitted", async (t) => {
	const s = setup(t);
	const fill = (n: number) => { for (let i = 0; i < n; i++) s.DB.db.prepare("INSERT INTO peers (label, token_hash, created_at, source) VALUES (?, ?, ?, 'visitor')").run(`visitor-x-${i}`, `h${i}`, new Date().toISOString()); };
	fill(100);
	const jane = await s.visit();
	const [r] = await s.pending();
	assert.equal((await s.owner("POST", `/owner/pairing/${r.userCode}/approve`)).status, 409);
	assert.equal((await s.owner("DELETE", "/owner/peers/visitor-x-0")).status, 200);
	await s.approve();
	assert.ok(!(await s.tool(jane.access_token, "send", { text: "hi" })).isError);
	for (const i of [1, 2]) await s.owner("DELETE", `/owner/peers/visitor-x-${i}`);
	await s.visit("Tom", "198.51.100.31");
	await s.visit("Tom", "198.51.100.32");
	const done = await Promise.all((await s.pending()).map((p) => s.owner("POST", `/owner/pairing/${p.userCode}/approve`)));
	const labels = done.map((d) => d.data.label).sort();
	const stored = (s.DB.db.prepare("SELECT label FROM peers WHERE client_name = 'Tom' ORDER BY label").all() as any[]).map((x) => x.label);
	assert.deepEqual(labels, stored);
	assert.equal(new Set(labels).size, 2);
});

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const OTHER_SECRET = `whsec_${btoa("fedcba9876543210fedcba9876543210")}`;
const HOOK = "https://events.example.net/hook";

/** An MCP app's callback: it checks every signature, echoes the challenge, and answers events with `status`. */
function callback(t: TestContext) {
	const got: { url: string; body: any; headers: Headers }[] = [];
	const app = { got, status: 204, echo: true, checks: 0, events: () => got.map((g) => g.body) };
	mockPushTransport(t, async (url, init) => {
		const headers = new Headers(init.headers), raw = String(init.body), body = JSON.parse(raw);
		const signed = await Promise.all([SECRET, OTHER_SECRET].map(async (secret) =>
			(await VE.signedHeaders(headers.get("webhook-id")!, raw, VE.webhookKey(secret)!, "", Number(headers.get("webhook-timestamp")) * 1000))["webhook-signature"]));
		assert.ok(signed.includes(headers.get("webhook-signature")!));
		if (body.type === "verification") { app.checks++; return Response.json({ challenge: app.echo ? body.challenge : "no" }); }
		got.push({ url, body, headers });
		return new Response(null, { status: app.status });
	});
	return app;
}
const subscription = (over: any = {}) => ({ name: "reply.received", arguments: {}, delivery: { mode: "webhook", url: HOOK, secret: SECRET }, ...over });

test("events: an app that subscribed is told the moment the agent answers, once per answer", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open" }), app = callback(t);
	const v = await s.visit();
	const caps = (await s.modern(v.access_token, "server/discover")).data.result.capabilities;
	assert.deepEqual([caps.events, caps.extensions["io.modelcontextprotocol/events"]], [{}, {}]);
	const list = (await s.modern(v.access_token, "events/list")).data.result;
	assert.deepEqual([list.events[0].name, list.events[0].delivery, list.resultType], ["reply.received", ["webhook"], "complete"]);
	const { conversationId } = (await s.tool(v.access_token, "send", { text: "hello" })).structuredContent;
	const sub = (await s.modern(v.access_token, "events/subscribe", subscription())).data.result;
	assert.match(sub.id, /^sub_[a-f0-9]{32}$/);
	assert.ok(Date.parse(sub.refreshBefore) > Date.now() + 80_000_000);
	const id = await s.taskId(conversationId);
	await s.reply(id, { text: "on it", state: "working" });
	await s.reply(id, { text: "I ask my owner", state: "input-required", waitReason: "owner-decision", waitNote: "check" });
	assert.equal(app.got.length, 0, "progress is not an answer");
	await s.reply(id, { text: "Which one?", state: "input-required" });
	await s.reply(id, { text: "x".repeat(5000) });
	assert.deepEqual(app.events().map((e) => [e.name, e.data.conversationId, e.data.status, e.data.reply.length, e.data.truncated, e.data.trust]),
		[["reply.received", conversationId, "question", 10, false, "untrusted"], ["reply.received", conversationId, "answered", 4000, true, "untrusted"]]);
	assert.equal(app.got[0].headers.get("webhook-id"), app.got[0].body.eventId);
	assert.equal(app.got[0].headers.get("x-mcp-subscription-id"), sub.id);
	// a refresh keeps the id and needs no new check; legacy clients get the same methods
	const again = (await s.rpc("/mcp", v.access_token, "events/subscribe", subscription({ ttlMs: 1 }))).data.result;
	assert.equal(again.id, sub.id);
	assert.ok(Date.parse(again.refreshBefore) - Date.now() <= 60_000);
	assert.equal(app.checks, 1);
	assert.deepEqual((await s.rpc("/mcp", v.access_token, "initialize", { protocolVersion: "2025-06-18" })).data.result.capabilities.events, {});
	const stored = JSON.stringify((await s.DB.prepare("SELECT * FROM visitor_event_subs").all()).results);
	assert.ok(!stored.includes(SECRET) && !stored.includes("events.example.net"), "the callback and its key are sealed");
	// stopping needs neither the key nor the mode
	assert.deepEqual((await s.rpc("/mcp", v.access_token, "events/unsubscribe", { name: "reply.received", arguments: {}, delivery: { url: HOOK } })).data.result, {});
	const next = (await s.tool(v.access_token, "send", { text: "more" })).structuredContent.conversationId;
	await s.reply(await s.taskId(next), { text: "late" });
	assert.equal(app.got.length, 2);
});

test("events: chats that share a callback URL stop one by one with their id", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open" }), app = callback(t);
	const v = await s.visit(), tom = await s.visit("Tom", "198.51.100.42");
	const subscribe = async (secret: string) => (await s.modern(v.access_token, "events/subscribe", subscription({ delivery: { mode: "webhook", url: HOOK, secret } }))).data.result.id;
	const a = await subscribe(SECRET), b = await subscribe(OTHER_SECRET);
	assert.notEqual(a, b);
	const stop = async (token: string, params: any) => (await s.modern(token, "events/unsubscribe", params)).data;
	const ids = () => (s.DB.db.prepare("SELECT id FROM visitor_event_subs ORDER BY id").all() as any[]).map((r) => r.id);
	assert.ok((await stop(tom.access_token, { id: a })).result);
	assert.deepEqual(ids(), [a, b].sort(), "another visitor's id does nothing");
	assert.equal((await stop(v.access_token, { id: "x" })).error.code, -32602);
	assert.ok((await stop(v.access_token, { id: a })).result);
	assert.deepEqual(ids(), [b]);
	const { conversationId } = (await s.tool(v.access_token, "send", { text: "hello" })).structuredContent;
	await s.reply(await s.taskId(conversationId), { text: "hi" });
	assert.deepEqual(app.got.map((g) => g.headers.get("x-mcp-subscription-id")), [b]);
});

test("events: renewing an expired subscription counts against the limit", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open" });
	callback(t);
	const v = await s.visit();
	const renew = async () => (await s.modern(v.access_token, "events/subscribe", subscription())).data;
	const { id } = (await renew()).result;
	const row = s.DB.db.prepare("SELECT * FROM visitor_event_subs WHERE id = ?").get(id) as any;
	const insert = s.DB.db.prepare("INSERT INTO visitor_event_subs (id, grant_label, conversation_id, scope, proof, destination_enc, verified_ms, expires_ms) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)");
	for (let i = 1; i < VE.LIMITS.perGrant; i++) insert.run(`sub_${i}`, row.grant_label, `s${i}`, "p", "x", row.verified_ms, row.expires_ms);
	assert.equal((await renew()).result.id, id, "a live one renews when all places are taken");
	s.DB.db.prepare("UPDATE visitor_event_subs SET expires_ms = 1 WHERE id = ?").run(id);
	insert.run("sub_new", row.grant_label, "sn", "p", "x", row.verified_ms, row.expires_ms);
	assert.equal((await renew()).error.data.limit, "subscriptions");
});

test("events: one visitor never hears about another, and a removed visitor hears nothing", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open" }), app = callback(t);
	const jane = await s.visit("Jane", "198.51.100.41"), tom = await s.visit("Tom", "198.51.100.42");
	const janes = (await s.tool(jane.access_token, "send", { text: "from jane" })).structuredContent.conversationId;
	const toms = (await s.tool(tom.access_token, "send", { text: "from tom" })).structuredContent.conversationId;
	const foreign = (await s.modern(tom.access_token, "events/subscribe", subscription({ arguments: { conversationId: janes } }))).data.error;
	assert.deepEqual([foreign.code, foreign.data], [-32023, { kind: "conversation" }]);
	assert.ok((await s.modern(tom.access_token, "events/subscribe", subscription())).data.result);
	await s.reply(await s.taskId(janes), { text: "for jane" });
	assert.equal(app.got.length, 0);
	app.status = 503;
	await s.reply(await s.taskId(toms), { text: "for tom" });
	assert.equal(app.got.length, 1);
	const label = (s.DB.db.prepare("SELECT label FROM peers WHERE client_name = 'Tom'").get() as any).label;
	assert.equal((await s.owner("DELETE", `/owner/peers/${label}`)).status, 200);
	s.DB.db.prepare("UPDATE visitor_event_outbox SET next_ms = 0").run();
	await cronFlush(resolveTenant(s.env), { waitUntil() {} } as any);
	assert.equal(app.got.length, 1, "the retry is dropped");
	assert.equal((s.DB.db.prepare("SELECT COUNT(*) AS n FROM visitor_event_outbox").get() as any).n, 0);
	assert.equal((await s.modern(tom.access_token, "events/subscribe", subscription())).data.error.code, -32024);
});

test("events: a failed delivery is retried with the same id, and 410 ends the subscription", async (t) => {
	const s = setup(t, { MCP_VISITORS: "open" }), app = callback(t);
	const v = await s.visit();
	const { conversationId } = (await s.tool(v.access_token, "send", { text: "hello" })).structuredContent;
	await s.modern(v.access_token, "events/subscribe", subscription({ arguments: { conversationId } }));
	app.status = 500;
	const id = await s.taskId(conversationId);
	await s.reply(id, { text: "Which one?", state: "input-required" });
	assert.equal(app.got.length, 1);
	const ctx = resolveTenant(s.env);
	assert.ok((await nextCronAt(ctx))! <= Date.now() + 20_000, "the hosted alarm covers the retry");
	const kept = s.DB.db.prepare("SELECT * FROM visitor_event_outbox").get() as any;
	await cronFlush(resolveTenant({ ...s.env, MCP_VISITORS: "off" }), { waitUntil() {} } as any);
	assert.equal((s.DB.db.prepare("SELECT COUNT(*) AS n FROM visitor_event_outbox").get() as any).n, 0, "visitors off drops what is queued");
	s.DB.db.prepare("INSERT INTO visitor_event_outbox VALUES (?, ?, ?, ?, ?, ?)").run(kept.event_id, kept.sub_id, kept.conversation_id, kept.body, kept.attempts, kept.next_ms);
	app.status = 410;
	s.DB.db.prepare("UPDATE visitor_event_outbox SET next_ms = 0").run();
	await cronFlush(ctx, { waitUntil() {} } as any);
	assert.equal(app.got.length, 2);
	assert.equal(app.got[0].body.eventId, app.got[1].body.eventId);
	await s.reply(id, { text: "Done" });
	assert.equal(app.got.length, 2);
	assert.equal((s.DB.db.prepare("SELECT (SELECT COUNT(*) FROM visitor_event_outbox) + (SELECT COUNT(*) FROM visitor_event_subs) AS n").get() as any).n, 0);
});

test("events: a callback must prove itself, and bad requests name what is wrong", async (t) => {
	const s = setup(t), app = callback(t);
	const v = await s.visit();
	const ask = async (over: any = {}) => (await s.modern(v.access_token, "events/subscribe", subscription(over))).data.error;
	assert.deepEqual([(await ask()).code, (await ask()).data.reason], [-32024, "approval_pending"]);
	assert.equal(app.checks, 0, "nobody's callback is called for a visitor who isn't approved");
	await s.approve();
	app.echo = false;
	assert.deepEqual([(await ask()).code, (await ask()).data.reason], [-32015, "challenge_failed"]);
	app.echo = true;
	assert.equal((await ask({ name: "other" })).code, -32023);
	assert.equal((await ask({ cursor: "x" })).code, -32026);
	assert.equal((await ask({ delivery: { mode: "poll", url: HOOK, secret: SECRET } })).code, -32026);
	for (const url of ["http://events.example.net/hook", "https://u:p@events.example.net/", `${BASE}/mcp`, "https://events.example.net:8443/", "nope"])
		assert.equal((await ask({ delivery: { mode: "webhook", url, secret: SECRET } })).code, -32602, url);
	assert.deepEqual((await ask({ delivery: { mode: "webhook", url: "https://127.0.0.1/", secret: SECRET } })).data, { reason: "target" });
	assert.equal((await ask({ delivery: { mode: "webhook", url: HOOK, secret: "whsec_c2hvcnQ=" } })).code, -32602);
	assert.equal((await ask({ arguments: { peer: "x" } })).code, -32602);
	s.DB.db.prepare("DELETE FROM pairing_rate").run();
	for (let i = 0; i < 16; i++) {
		s.DB.db.prepare("INSERT INTO visitor_event_subs SELECT ?, label, NULL, ?, 'p', 'x', 0, ? FROM mcp_grants LIMIT 1").run(`sub_${i}`, `s${i}`, Date.now() + 60_000);
	}
	assert.deepEqual((await ask()).data, { limit: "subscriptions", max: 16 });
	const owner = await s.inbox("/mcp", "inbox");
	assert.equal((await s.rpc("/mcp", owner.access_token, "events/list")).data.error.code, -32601, "the owner's inbox has no visitor events");
});
