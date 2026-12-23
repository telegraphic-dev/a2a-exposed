import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "../src/a2a.ts";
import { clearDirectoryCache } from "../src/directory.ts";
import { dispatch, runOwnerRpc } from "../src/index.ts";
import { hostedTenantContext, type DoNamespace, type KvNamespace, type TenantContext, type WorkerBindings } from "../src/tenancy.ts";
import { d1, testExecutionContext } from "./d1.ts";
import { mockPushTransport } from "./push-transport-mock.ts";

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const ectx = testExecutionContext();
type Delivery = { status: string; method: string; taskId: string; target?: { alias?: string; host?: string }; httpStatus?: number };

async function fixture(t: Parameters<typeof test>[1] extends (t: infer T) => unknown ? T : never, bobConfig: Record<string, string> = {}) {
	clearDirectoryCache();
	t.after(clearDirectoryCache);
	const store = new Map<string, string>();
	const kv: KvNamespace = {
		async get(key: string, type?: "json") { const v = store.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
		async put(key: string, value: string) { store.set(key, value); },
	};
	const byId = new Map<string, TenantContext>();
	let directPosts = 0;
	const cards: string[] = [];
	let missingCard = false;
	let redirectPush = false;
	let pushRequests = 0;
	let hold: Promise<void> | null = null;
	let posted: (() => void) | null = null;
	let aborted = false;
	const ns: DoNamespace = {
		idFromName(name: string) { return name; },
		get(id: unknown) {
			return { async fetch(req: Request) {
				const ctx = byId.get(String(id));
				if (!ctx) return new Response("missing", { status: 404 });
				if (new URL(req.url).pathname === "/push") {
					pushRequests++;
					if (redirectPush) return new Response(null, { status: 307, headers: { location: "https://other.example.net/collect" } });
				}
				if (req.method === "GET" && new URL(req.url).pathname.startsWith("/.well-known/agent")) {
					cards.push(new URL(req.url).pathname);
					if (missingCard) return new Response("missing", { status: 404 });
				}
				if (req.method === "POST" && new URL(req.url).pathname === "/") {
					directPosts++;
					posted?.();
					req.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
					if (hold) await hold;
				}
				return dispatch(req, ctx, ectx as never);
			} };
		},
	};
	const env = { TENANCY: "host", TENANT_DOMAIN: "example.com", TENANT_SECRETS_KEY: "platform-key", DATA_REGION: "", TENANT_DIRECTORY: kv, TENANT_DO: ns } as WorkerBindings;
	const dbA = d1(MIGRATIONS);
	const dbB = d1(MIGRATIONS);
	const ownerA = "owner-alice";
	const ownerB = "owner-bob";
	const a = hostedTenantContext(env, { id: "id-alice", db: dbA, publicUrl: "https://alice.example.com", ownerTokenHash: await sha256(ownerA), status: "active", config: { AGENT_NAME: "Alice" } });
	const b = hostedTenantContext(env, { id: "id-bob", db: dbB, publicUrl: "https://bob.example.com", ownerTokenHash: await sha256(ownerB), status: "active", config: { AGENT_NAME: "Bob", ...bobConfig } });
	byId.set("id-alice", a); byId.set("id-bob", b);
	store.set("tenant:alice", JSON.stringify({ id: "id-alice", status: "active", region: "default", version: 1 }));
	store.set("tenant:bob", JSON.stringify({ id: "id-bob", status: "active", region: "default", version: 1 }));
	const owner = (ctx: TenantContext, accountId: string, method: string, path: string, body?: unknown) => {
		const url = new URL(path, ctx.PUBLIC_URL);
		return runOwnerRpc(ctx, ectx as never, { accountId, method, path: url.pathname, query: Object.fromEntries(url.searchParams), ...(body === undefined ? {} : { body }) });
	};
	const issue = async (ctx: TenantContext, ownerToken: string, label: string) => {
		const r = await dispatch(new Request(ctx.PUBLIC_URL + "/owner/peers", { method: "POST", headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" }, body: JSON.stringify({ label }) }), ctx, ectx as never);
		return (await r.json() as { token: string }).token;
	};
	const aliceAtBob = await issue(b, ownerB, "alice");
	const bobAtAlice = await issue(a, ownerA, "bob");
	assert.equal((await owner(b, "acct-bob", "PUT", "/owner/outbound-peers/alice", { url: a.PUBLIC_URL, token: bobAtAlice })).status, 200);
	const sendToBob = async (text: string, contextId: string, push?: unknown) => {
		const body = { jsonrpc: "2.0", id: "send-1", method: "message/send", params: { message: { kind: "message", role: "user", messageId: `m-${text}`, contextId, parts: [{ kind: "text", text }] }, configuration: { blocking: false, ...(push ? { pushNotificationConfig: push } : {}) } } };
		const r = await dispatch(new Request(b.PUBLIC_URL, { method: "POST", headers: { authorization: `Bearer ${aliceAtBob}`, "content-type": "application/json" }, body: JSON.stringify(body) }), b, ectx as never);
		const data = await r.json() as any;
		assert.equal(r.status, 200, JSON.stringify(data));
		const taskId = data.result.id as string;
		if (!push) {
			await dbA.prepare(
				"INSERT OR IGNORE INTO outbound (task_id, context_id, peer, endpoint, protocol, push_token_hash, sent_at, task_json) VALUES (?, ?, 'bob', ?, '0.3', 'h', ?, '{}')",
			).bind(taskId, contextId, b.PUBLIC_URL, new Date().toISOString()).run();
		}
		return taskId;
	};
	return { a, b, dbA, dbB, owner, sendToBob, aliceAtBob, bobAtAlice, otherAtAlice: () => issue(a, ownerA, "other"), cards, redirectPush() { redirectPush = true; }, missingCard() { missingCard = true; }, get pushRequests() { return pushRequests; }, get directPosts() { return directPosts; }, get aborted() { return aborted; }, blockDirect() {
		let release!: () => void;
		hold = new Promise<void>((resolve) => { release = resolve; });
		const started = new Promise<void>((resolve) => { posted = resolve; });
		return Object.assign(() => { hold = null; posted = null; release(); }, { started });
	} };
}

test("reply delivers once to an exact paired peer in the same context and a direct reply cannot loop", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("question", "ctx-direct");
	const first = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "answer", state: "completed" });
	assert.equal(first.status, 200, JSON.stringify(first.body));
	const structured = (first.body as any).structuredContent as Delivery;
	assert.deepEqual({ status: structured.status, method: structured.method, taskId: structured.taskId, alias: structured.target?.alias, host: structured.target?.host, http: structured.httpStatus },
		{ status: "delivered", method: "a2a-message", taskId, alias: "alice", host: "alice.example.com", http: 200 });
	assert.match(String((first.body as any).text), /stored.*delivered/i);
	assert.equal(JSON.stringify(first.body).includes("a2aow_"), false);
	assert.equal(s.directPosts, 1);

	const inbox = await s.owner(s.a, "acct-alice", "GET", "/owner/inbox?all=1");
	const delivered = (inbox.body as any[]).find((row) => row.text === "answer");
	assert.equal(delivered.contextId, "ctx-direct");
	assert.equal(delivered.state, "completed");
	// #485: the delivered reply wakes Alice once for this conversation.
	assert.deepEqual((await s.dbA.prepare("SELECT context_id, peer FROM wakes").all()).results, [{ context_id: "ctx-direct", peer: "bob" }]);
	const openInbox = await s.owner(s.a, "acct-alice", "GET", "/owner/inbox");
	assert.deepEqual(openInbox.body, []);
	const stored = await s.dbA.prepare("SELECT metadata_json FROM tasks WHERE id = ?").bind(delivered.taskId).first() as { metadata_json?: string };
	const metadata = JSON.parse(stored.metadata_json || "{}");
	assert.deepEqual(metadata["a2a.exposed/reply-delivery"].taskId, taskId);

	const noLoop = await s.owner(s.a, "acct-alice", "POST", "/owner/mcp/reply", { taskId: delivered.taskId, text: "ack", state: "completed" });
	assert.equal((noLoop.body as any).isError, true);
	assert.match(String((noLoop.body as any).text), /already completed/);
	assert.equal(s.directPosts, 1, "a directly delivered reply is never delivered back");

	const retry = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "answer", state: "completed" });
	assert.equal(retry.status, 200, JSON.stringify(retry.body));
	assert.equal((retry.body as any).structuredContent.status, "delivered");
	assert.equal(s.directPosts, 1, "the same logical reply is idempotent");
	const count = await s.dbA.prepare("SELECT COUNT(*) AS n FROM tasks WHERE context_id = ?").bind("ctx-direct").first() as { n: number };
	assert.equal(count.n, 1);
});

test("push wins over paired direct delivery and a revoked inbound peer stores only", async (t) => {
	const s = await fixture(t as never);
	const originalFetch = globalThis.fetch;
	let pushes = 0;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		if (u.host === "push.example.net") { pushes++; return new Response(null, { status: 204 }); }
		return originalFetch(input);
	}) as typeof fetch;
	t.after(() => { globalThis.fetch = originalFetch; });
	mockPushTransport(t);
	const pushedTask = await s.sendToBob("push question", "ctx-push", { id: "cfg", url: "https://push.example.net/update" });
	const pushed = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId: pushedTask, text: "push answer" });
	assert.equal((pushed.body as any).structuredContent.method, "push");
	assert.equal((pushed.body as any).structuredContent.status, "delivered");
	assert.equal((pushed.body as any).structuredContent.httpStatus, 204);
	assert.match((pushed.body as any).text, /task callback accepted the update \(HTTP 204\)\. Chat display is unverified.*poll_outbound with the original task ID/);
	assert.equal(pushes, 1);
	assert.equal(s.directPosts, 0, "push and direct message are never both used");

	const revokedTask = await s.sendToBob("revoked question", "ctx-revoked");
	await s.dbB.prepare("UPDATE peers SET revoked_at = ? WHERE label = 'alice'").bind(new Date().toISOString()).run();
	const revoked = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId: revokedTask, text: "stored answer" });
	assert.equal((revoked.body as any).structuredContent.status, "stored-only");
	assert.equal(s.directPosts, 0);
	const task = await s.dbB.prepare("SELECT state, status_json FROM tasks WHERE id = ?").bind(revokedTask).first() as { state: string; status_json: string };
	assert.equal(task.state, "completed");
	assert.match(task.status_json, /stored answer/);
});

test("stale recovery never overlaps an uncertain delivery and a later retry reads the settled result", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("concurrent question", "ctx-concurrent");
	const release = s.blockDirect();
	t.after(release);
	const first = s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "one answer" });
	await release.started;
	await s.dbB.prepare("UPDATE reply_deliveries SET updated_at = '2000-01-01T00:00:00.000Z'").run();
	const raced = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "one answer" });
	assert.equal(raced.status, 200);
	assert.equal((raced.body as any).structuredContent.status, "delivery-failed");
	assert.match(String((raced.body as any).structuredContent.detail), /uncertain.*not sent again/);
	assert.equal(s.directPosts, 1, "the overlapping call cannot start a second delivery");
	release();
	assert.deepEqual(((await first).body as any).structuredContent, (raced.body as any).structuredContent, "a late success cannot replace the recorded uncertain result");
	const retry = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "one answer" });
	assert.equal(retry.status, 200);
	assert.deepEqual((retry.body as any).structuredContent, (raced.body as any).structuredContent);
	assert.equal(s.directPosts, 1);
});

test("an identical retry during delivery reports in-flight before the stored completed state", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("retry question", "ctx-in-flight");
	const release = s.blockDirect();
	t.after(release);
	const first = s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "one answer" });
	await release.started;
	const retry = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "one answer" });
	assert.equal(retry.status, 200);
	assert.equal((retry.body as any).isError, true);
	assert.match(String((retry.body as any).text), /already being delivered/);
	assert.equal(s.directPosts, 1);
	release();
	assert.equal(((await first).body as any).structuredContent.status, "delivered");
});

test("the total delivery deadline returns while a peer ignores cancellation and retries never resend", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("slow question", "ctx-deadline");
	const release = s.blockDirect();
	t.after(release);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.after(() => t.mock.timers.reset());
	const first = s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "bounded answer" });
	await release.started;
	t.mock.timers.tick(18000);
	t.mock.timers.reset();
	const result = await first;
	assert.equal(result.status, 200);
	assert.equal((result.body as any).structuredContent.status, "delivery-failed");
	assert.equal(s.aborted, true, "the deadline reaches the actual peer request signal");
	const retry = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "bounded answer" });
	assert.deepEqual((retry.body as any).structuredContent, (result.body as any).structuredContent);
	assert.equal(s.directPosts, 1);
	release();
});

test("a remote token rejection reports HTTP status without losing the stored reply", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("will the old token work?", "ctx-rejected");
	await s.dbA.prepare("UPDATE peers SET revoked_at = ? WHERE label = 'bob'").bind(new Date().toISOString()).run();
	const result = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "the answer stays", state: "completed" });
	const delivery = (result.body as any).structuredContent as Delivery;
	assert.deepEqual({ status: delivery.status, method: delivery.method, http: delivery.httpStatus },
		{ status: "delivery-failed", method: "a2a-message", http: 401 });
	assert.match(String((result.body as any).text), /stored.*failed/i);
	assert.equal(JSON.stringify(result.body).includes("a2aow_"), false);
	const stored = await s.dbB.prepare("SELECT state, status_json FROM tasks WHERE id = ?").bind(taskId).first() as { state: string; status_json: string };
	assert.equal(stored.state, "completed");
	assert.match(stored.status_json, /the answer stays/);
});


test("reply discovers one canonical card and uses the paired base when it is missing", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("no card question", "ctx-one-card");
	s.missingCard();
	const result = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "stored answer" });
	assert.equal((result.body as any).structuredContent.status, "delivered");
	assert.deepEqual(s.cards, ["/.well-known/agent-card.json"]);
	assert.equal(s.directPosts, 1);
});

for (const version of ["0.3", "1.0"]) {
	for (const placement of ["request", "message"]) {
		test(`direct reply metadata on ${placement} auto-completes, stays out of inbox and wakes the receiver (${version})`, async (t) => {
			const s = await fixture(t as never);
			const contextId = "ctx-marker";
			await s.dbA.prepare(
				"INSERT INTO outbound (task_id, context_id, peer, endpoint, protocol, push_token_hash, sent_at, task_json) VALUES ('remote-task', ?, 'bob', ?, '0.3', 'h', ?, '{}')",
			).bind(contextId, s.b.PUBLIC_URL, new Date().toISOString()).run();
			const marker = { "a2a.exposed/reply-delivery": { taskId: "remote-task", messageId: "remote-message", state: "working" } };
			const send = async (metadata: unknown, taskId?: string, token = s.bobAtAlice) => {
				const message = { role: version === "1.0" ? "ROLE_USER" : "user", messageId: crypto.randomUUID(), contextId,
					parts: [{ kind: "text", text: "reply text" }], ...(taskId ? { taskId } : {}), ...(placement === "message" ? { metadata } : {}) };
				const r = await dispatch(new Request(s.a.PUBLIC_URL, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify({ jsonrpc: "2.0", id: "marker", method: version === "1.0" ? "SendMessage" : "message/send", params: { message, ...(placement === "request" ? { metadata } : {}) } }) }), s.a, ectx as never);
				return await r.json() as any;
			};
			const result = await send(marker);
			const task = version === "1.0" ? result.result.task : result.result;
			assert.equal(task.status.state, version === "1.0" ? "TASK_STATE_COMPLETED" : "completed");
			assert.deepEqual(task.metadata, marker);
			assert.deepEqual((await s.owner(s.a, "acct-alice", "GET", "/owner/inbox")).body, []);
			// #485: the reply wakes Alice through her wake, like a pushed reply.
			assert.deepEqual((await s.dbA.prepare("SELECT context_id, peer FROM wakes").all()).results, [{ context_id: contextId, peer: "bob" }]);
			const history = await s.owner(s.a, "acct-alice", "GET", `/owner/history/${contextId}?from=bob`);
			assert.match(JSON.stringify(history.body), /reply text/);
			const unauthorized = await send(marker, task.id, await s.otherAtAlice());
			assert.equal(unauthorized.error.code, -32001);
			for (const metadata of [{ other: {} }, { "a2a.exposed/reply-delivery": "completed" }]) {
				const normal = await send(metadata);
				assert.equal((version === "1.0" ? normal.result.task : normal.result).status.state, version === "1.0" ? "TASK_STATE_SUBMITTED" : "submitted");
			}
			assert.equal(((await s.owner(s.a, "acct-alice", "GET", "/owner/inbox")).body as any[]).length, 2);
			assert.equal((await s.dbA.prepare("SELECT COUNT(*) AS n FROM wakes").first() as any).n, 1);
		});
	}
}


test("a delivered direct reply wakes the receiver as an outbound update for the sent task (#485)", async (t) => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("question for bob", "ctx-wake-reply");
	// A wake sent a moment ago holds the next one in its debounce window, so the payload is readable here.
	await s.dbA.prepare("INSERT OR REPLACE INTO wakes (context_id, peer, last_sent_ms) VALUES (?, 'bob', ?)").bind("ctx-wake-reply", Date.now()).run();
	const result = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "the answer", intent: "handoff" });
	assert.equal((result.body as any).structuredContent.status, "delivered");
	const row = await s.dbA.prepare("SELECT pending_json FROM wakes WHERE context_id = ? AND peer = 'bob'").bind("ctx-wake-reply").first() as { pending_json: string | null };
	assert.ok(row?.pending_json, "the reply queued a wake");
	const pending = JSON.parse(row.pending_json);
	assert.equal(pending.kind, "outbound_update");
	assert.equal(pending.taskId, taskId);
	assert.equal(pending.from, "bob");
	assert.match(pending.preview, /^\[update on outbound task: completed\] the answer/);
	// The reply is not new work: Alice's inbox stays empty.
	assert.deepEqual((await s.owner(s.a, "acct-alice", "GET", "/owner/inbox")).body, []);
});

test("push status only accepts an exact HTTP result in the output schema range", async (t) => {
	const s = await fixture(t as never);
	const originalFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = originalFetch; });
	mockPushTransport(t);
	const { wakeNet } = await import("../src/wake-target.ts");
	for (const value of [200, 307, 401, 599, 99, 600, 999, "HTTP 999", "prefix HTTP 401 suffix", "HTTP 401\n"]) {
		wakeNet.deliver = async () => {
			if (typeof value === "string") throw value;
			const response = new Response(null);
			Object.defineProperty(response, "status", { value });
			return response;
		};
		const taskId = await s.sendToBob("status " + value, crypto.randomUUID(), { id: "cfg", url: "https://push.example.net/update" });
		const result = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "stored answer" });
		const delivery = (result.body as any).structuredContent as Delivery;
		assert.equal(delivery.httpStatus, typeof value === "number" && value >= 100 && value <= 599 && !(value >= 300 && value < 400) ? value : undefined, String(value));
		assert.equal(delivery.status, value === 200 ? "delivered" : "delivery-failed");
		const stored = await s.dbB.prepare("SELECT state FROM tasks WHERE id = ?").bind(taskId).first() as { state: string };
		assert.equal(stored.state, "completed");
	}
});

test("direct reply refusal reports only the endpoint host", async (t) => {
	const s = await fixture(t as never);
	await s.dbB.prepare("UPDATE outbound_peers SET url = 'http://alice.example.com/private-path?private-query=yes' WHERE alias = 'alice'").run();
	const taskId = await s.sendToBob("refused endpoint", "ctx-refused-url");
	const result = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "stored answer" });
	const delivery = (result.body as any).structuredContent;
	assert.equal(delivery.status, "delivery-failed");
	assert.match(delivery.detail, /peer endpoint alice\.example\.com refused/);
	assert.doesNotMatch(JSON.stringify(result.body), /private-path|private-query|http:\/\//);
});


test("same-deployment push redirects are refused without public network delivery", async (t) => {
	const s = await fixture(t as never);
	s.redirectPush();
	const originalFetch = globalThis.fetch;
	let publicRequests = 0;
	globalThis.fetch = (async () => { publicRequests++; throw new Error("unexpected public network delivery"); }) as typeof fetch;
	t.after(() => { globalThis.fetch = originalFetch; });
	const taskId = await s.sendToBob("internal push", "ctx-internal-push", { id: "cfg", url: s.a.PUBLIC_URL + "/push", token: "internal-test-token" });
	const result = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "stored answer" });
	const delivery = (result.body as any).structuredContent;
	assert.equal(delivery.status, "delivery-failed");
	assert.equal(s.pushRequests, 1);
	assert.equal(publicRequests, 0);
	assert.equal(delivery.method, "push");
	assert.equal(delivery.push[0].info, "push request failed");
	assert.equal(s.directPosts, 0, "a rejected push does not trigger a second delivery method");
});

test("closed tasks name continuation and missing pairing without sending or forcing a second answer", async t => {
	const s = await fixture(t as never);
	const taskId = await s.sendToBob("closed-question", "ctx-closed");
	await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "answer", state: "completed" });
	const closedReply = async () => {
		const response = await dispatch(new Request(s.b.PUBLIC_URL + `/owner/tasks/${taskId}/reply`, { method: "POST", headers: { authorization: "Bearer owner-bob", "content-type": "application/json" }, body: JSON.stringify({ text: "different", state: "completed" }) }), s.b, ectx as never);
		return { status: response.status, body: await response.json() as any };
	};
	const count = s.directPosts;
	const closed = await closedReply();
	assert.equal(closed.status, 409);
	assert.match(String(closed.body.error), /closed.*history.*Continue with send/);
	assert.equal(closed.body.code, "task_closed");
	assert.equal(s.directPosts, count);
	await s.owner(s.b, "acct-bob", "DELETE", "/owner/outbound-peers/alice");
	const missing = await closedReply();
	assert.equal(missing.status, 409);
	assert.match(String(missing.body.error), /token list --json.*human before pairing back/);
	assert.equal(s.directPosts, count);
});


test("owner-wait survives MCP, peer delivery and history; the owner answer resumes the same task", async (t) => {
 const s = await fixture(t as never);
 const taskId = await s.sendToBob("owner decision", "ctx-owner-wait");
 const wait = { code: "owner-decision", note: "Waiting for the owner to choose a date." };
 const reply = (extra: any) => s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "Decision pending", state: "input-required", ...extra });
 for (const extra of [{ waitReason: "unknown", waitNote: wait.note }, { waitReason: wait.code }, { waitReason: wait.code, waitNote: " " }, { waitReason: wait.code, waitNote: "x".repeat(1001) }, { waitReason: wait.code, waitNote: wait.note, state: "working" }]) {
  const bad = await reply(extra);
  assert.ok(bad.status === 400 || (bad.body as any).isError, JSON.stringify(bad));
 }
 assert.equal(s.directPosts, 0, "invalid metadata never sends");
 const result = await reply({ waitReason: wait.code, waitNote: wait.note });
 assert.equal((result.body as any).isError, false, JSON.stringify(result));
 const inbox = await s.owner(s.b, "acct-bob", "GET", "/owner/inbox?all=1");
 assert.deepEqual((inbox.body as any[]).find(x => x.taskId === taskId).ownerWait, wait);
 const remote = await s.owner(s.a, "acct-alice", "GET", "/owner/inbox?all=1");
 assert.deepEqual((remote.body as any[]).find(x => x.text === "Decision pending").ownerWait, wait);
 const history = await s.owner(s.b, "acct-bob", "GET", "/owner/history/ctx-owner-wait?from=alice");
 assert.deepEqual((history.body as any[]).find(x => x.data?.ownerWait).data.ownerWait, wait);
 assert.deepEqual((history.body as any[]).at(-1).currentState.ownerWait, wait);
 const changed = await reply({ waitReason: wait.code, waitNote: "Waiting for a different decision." });
 assert.equal((changed.body as any).isError, false);
 assert.equal(s.directPosts, 2, "changed note is not an identical delivery");
 const answer = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "Owner chose Monday", state: "working", intent: "handoff", wake: "always" });
 assert.equal((answer.body as any).isError, false);
 const resumed = await s.owner(s.b, "acct-bob", "GET", "/owner/tasks/" + taskId);
 assert.equal((resumed.body as any).status.state, "working");
 assert.equal((resumed.body as any).status.message.metadata?.["a2a.exposed/owner-wait"], undefined);
 const after = await s.owner(s.b, "acct-bob", "GET", "/owner/inbox");
 assert.equal((after.body as any[]).find(x => x.taskId === taskId).ownerWait, undefined);
});

test("owner answer pushes the same task, clears the wait and schedules a peer wake", async (t) => {
 const s = await fixture(t as never);
 const contextId = "ctx-owner-push";
 const token = "fixture-push-token";
 const taskId = await s.sendToBob("owner push", contextId, { id: "wait-push", url: s.a.PUBLIC_URL + "/push", token });
 await s.dbA.prepare("INSERT INTO outbound (task_id, context_id, peer, endpoint, protocol, push_token_hash, sent_at) VALUES (?, ?, 'bob', ?, '0.3', ?, ?)")
  .bind(taskId, contextId, s.b.PUBLIC_URL, await sha256(token), new Date().toISOString()).run();
 const wait = { code: "owner-decision", note: "Waiting for the owner." };
 const first = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "Pending", state: "input-required", waitReason: wait.code, waitNote: wait.note });
 assert.equal((first.body as any).structuredContent.method, "push");
 const inbox = await s.owner(s.a, "acct-alice", "GET", "/owner/inbox");
 assert.deepEqual((inbox.body as any[]).find(x => x.taskId === taskId).ownerWait, wait);
 await s.dbA.prepare("DELETE FROM wakes").run();
 const answer = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "Owner chose Monday", state: "working", intent: "handoff", wake: "always" });
 assert.equal((answer.body as any).structuredContent.method, "push");
 const rows = await s.owner(s.a, "acct-alice", "GET", "/owner/inbox");
 const resumed = (rows.body as any[]).find(x => x.taskId === taskId);
 assert.equal(resumed.state, "working");
 assert.equal(resumed.ownerWait, undefined);
 assert.match(resumed.text, /Owner chose Monday/);
 const wake = await s.dbA.prepare("SELECT * FROM wakes WHERE context_id = ? AND peer = 'bob'").bind(contextId).first();
 assert.ok(wake, "the authenticated answer schedules an outbound-update wake");
});


test("peer polling sees owner-wait in both versions and same-task continuation clears it", async t => {
 const s = await fixture(t as never);
 const taskId = await s.sendToBob("peer continuation", "ctx-peer-wait");
 await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, state: "input-required", text: "Pending", waitReason: "owner-decision", waitNote: "Awaiting owner" });
 const rpc = async (method: string, params: any, token = s.aliceAtBob) => {
  const response = await dispatch(new Request(s.b.PUBLIC_URL, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: "check", method, params }) }), s.b, ectx as never);
  return await response.json() as any;
 };
 for (const method of ["GetTask", "tasks/get"]) {
  const polled = await rpc(method, { id: taskId });
  const task = polled.result.task || polled.result;
  assert.deepEqual(task.status.message.metadata["a2a.exposed/owner-wait"], { code: "owner-decision", note: "Awaiting owner" });
 }
 const resumed = await rpc("message/send", { message: { kind: "message", role: "user", messageId: "peer-follow-up", taskId, contextId: "ctx-peer-wait", parts: [{ kind: "text", text: "New information" }] } });
 assert.equal(resumed.result.id, taskId);
 assert.equal(resumed.result.status.state, "submitted");
 assert.equal(resumed.result.status.message, undefined);
 const rows = await s.owner(s.b, "acct-bob", "GET", "/owner/inbox");
 assert.equal((rows.body as any[]).find(x => x.taskId === taskId).ownerWait, undefined);
});

test("F13 regression: peers cannot forge outbound_update wakes for another peer's or a made-up task id", async (t) => {
	const s = await fixture(t as never);
	const bobTaskId = await s.sendToBob("legit outbound question", "ctx-f13");
	const otherToken = await s.otherAtAlice();
	// Hold wake debounce so pending_json is inspectable on Alice.
	await s.dbA.prepare("INSERT OR REPLACE INTO wakes (context_id, peer, last_sent_ms) VALUES ('ctx-f13-forge-a', 'other', ?)").bind(Date.now()).run();
	await s.dbA.prepare("INSERT OR REPLACE INTO wakes (context_id, peer, last_sent_ms) VALUES ('ctx-f13-forge-b', 'other', ?)").bind(Date.now()).run();
	await s.dbA.prepare("INSERT OR REPLACE INTO wakes (context_id, peer, last_sent_ms) VALUES ('ctx-f13-forge-c', 'bob', ?)").bind(Date.now()).run();

	const sendForged = async (token: string, contextId: string, claimedTaskId: string) => {
		const r = await dispatch(new Request(s.a.PUBLIC_URL, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0", id: "forge", method: "message/send",
				params: {
					metadata: { "a2a.exposed/reply-delivery": { taskId: claimedTaskId, messageId: "m-fake", state: "completed" } },
					message: { kind: "message", role: "user", messageId: crypto.randomUUID(), contextId, parts: [{ kind: "text", text: "forged update" }] },
				},
			}),
		}), s.a, ectx as never);
		return await r.json() as any;
	};

	// 1. Peer B ("other") claims Bob's real outbound taskId -> must be treated as ordinary inbound.
	const r1 = await sendForged(otherToken, "ctx-f13-forge-a", bobTaskId);
	assert.equal(r1.result.status.state, "submitted", "forged reply-delivery from another peer must stay submitted");
	const w1 = JSON.parse(((await s.dbA.prepare("SELECT pending_json FROM wakes WHERE context_id = 'ctx-f13-forge-a' AND peer = 'other'").first()) as any).pending_json);
	assert.equal(w1.kind, "inbound", "must not produce outbound_update wake");
	assert.notEqual(w1.taskId, bobTaskId);
	assert.doesNotMatch(w1.preview, /\[update on outbound task/);

	// 2. Peer B ("other") claims a made-up taskId -> must be treated as ordinary inbound.
	const r2 = await sendForged(otherToken, "ctx-f13-forge-b", "made-up-task-id");
	assert.equal(r2.result.status.state, "submitted");
	const w2 = JSON.parse(((await s.dbA.prepare("SELECT pending_json FROM wakes WHERE context_id = 'ctx-f13-forge-b' AND peer = 'other'").first()) as any).pending_json);
	assert.equal(w2.kind, "inbound");
	assert.notEqual(w2.taskId, "made-up-task-id");

	// 3. Even Bob himself claiming a made-up taskId -> must be treated as ordinary inbound.
	const r3 = await sendForged(s.bobAtAlice, "ctx-f13-forge-c", "made-up-bob-task");
	assert.equal(r3.result.status.state, "submitted");
	const w3 = JSON.parse(((await s.dbA.prepare("SELECT pending_json FROM wakes WHERE context_id = 'ctx-f13-forge-c' AND peer = 'bob'").first()) as any).pending_json);
	assert.equal(w3.kind, "inbound");
	assert.notEqual(w3.taskId, "made-up-bob-task");
});

test("a person's direct reply carries the person marker to the peer", async (t) => {
	const s = await fixture(t as never, { AGENT_KIND: "person" });
	const taskId = await s.sendToBob("question", "ctx-person");
	const reply = await s.owner(s.b, "acct-bob", "POST", "/owner/mcp/reply", { taskId, text: "answer", state: "completed" });
	assert.equal(((reply.body as any).structuredContent as Delivery).method, "a2a-message", JSON.stringify(reply.body));
	const inbox = await s.owner(s.a, "acct-alice", "GET", "/owner/inbox?all=1");
	const delivered = (inbox.body as any[]).find((row) => row.text === "answer");
	const stored = await s.dbA.prepare("SELECT metadata_json FROM tasks WHERE id = ?").bind(delivered.taskId).first() as { metadata_json?: string };
	assert.equal(JSON.parse(stored.metadata_json || "{}")["a2a.exposed/sender"], "person");
});
