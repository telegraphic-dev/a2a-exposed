// Fixes from the v0.2.0 from-scratch test: Node guidance, update notice, Cloudflare error codes, card propagation,
// --config-dir / url, the web password-setup link, pairing requests in the inbox, token revoke, re-pairing with
// --replace, expired resumes and friendly 401s. No network: everything listens on 127.0.0.1 (real Worker code on
// node:sqlite where it matters).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "../lib/config.mjs";
import { cfErrorCode, describeHttp } from "../lib/a2a.mjs";
import { checkNode, NODE_HELP, verifyCard, wakeCredentialFor } from "../lib/deploy.mjs";
import { nextStep } from "../lib/status.mjs";
import * as U from "../lib/update.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "a2a-exposed.mjs");

function sandbox(t, cfg = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-fix-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	if (Object.keys(cfg).length) fs.writeFileSync(path.join(dir, "config.env"), Object.entries(cfg).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(A2A_|PEER_|CF_|CLOUDFLARE_)|WAKE_/.test(k)));
	Object.assign(env, { A2A_CONFIG_DIR: dir, A2A_POLL_SCALE: "0.05", A2A_NO_UPDATE_CHECK: "1" });
	const cli = (args, { input = "", extraEnv = {} } = {}) => new Promise((resolve) => {
		const ch = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "", stderr = "";
		ch.stdout.on("data", (d) => (stdout += d));
		ch.stderr.on("data", (d) => (stderr += d));
		ch.on("close", (status) => resolve({ status, stdout, stderr }));
		ch.stdin.end(input);
	});
	const config = () => { try { return parseEnv(fs.readFileSync(path.join(dir, "config.env"), "utf8")); } catch { return {}; } };
	const peers = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, "peers.json"), "utf8")); } catch { return {}; } };
	return { dir, env, cli, config, peers };
}

async function realWorker(t, envOver = {}) {
	const { default: worker } = await import("../../worker/src/index.ts");
	const { d1 } = await import("../../worker/test/d1.ts");
	const env = { DB: d1(new URL("../../worker/migrations/", import.meta.url)), OWNER_TOKEN: "owner-tok", AGENT_NAME: "Server Inbox", PUBLIC_URL: "", ...envOver };
	let skewMs = 0;
	const realNow = Date.now;
	Date.now = () => realNow() + skewMs;
	t.after(() => { Date.now = realNow; });
	const srv = http.createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		if (req.url === "/oauth/token") skewMs += 6000;
		const r = await worker.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body: body || undefined }), { ...env }, { waitUntil() {}, passThroughOnException() {} });
		const h = Object.fromEntries(r.headers);
		res.writeHead(r.status, h);
		res.end(Buffer.from(await r.arrayBuffer()));
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	return { url: `http://127.0.0.1:${srv.address().port}`, env };
}
const jsonLines = (s) => s.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ------------------------------------------------------------------ F1: Node guidance
test("checkNode: an old Node is refused with ways to get Node 22 (mise first, then nvm, fnm, installer)", () => {
	assert.throws(() => checkNode("20.19.2"), (e) => /Node 20\.19\.2 found; the a2a-exposed CLI requires Node 22\.18\+/.test(e.message) && e.message.includes(NODE_HELP));
	assert.throws(() => checkNode("v22.17.9"), /22\.18\+/);
	checkNode("22.18.0"); checkNode("24.1.0");
	for (const re of [/mise exec node@22\.23\.0 -- npx -y a2a-exposed@latest/, /mise use node@22\.23\.0/, /telegraphic-dev\/mise-skill/, /nvm install 22/, /fnm install 22/, /nodejs\.org/])
		assert.match(NODE_HELP, re);
});

// ------------------------------------------------------------------ F3: update notice
test("update notice: version compare, 24 h cache, opt-outs, no notice from a checkout", (t) => {
	assert.ok(U.newer("0.3.0", "0.2.0") && U.newer("0.10.0", "0.9.9") && U.newer("1.0.0", "1.0.0-rc.1"));
	assert.ok(!U.newer("0.2.0", "0.2.0") && !U.newer("0.1.9", "0.2.0"));
	assert.equal(U.notice("0.2.0", { latest: "0.2.0" }), "");
	assert.equal(U.notice("0.2.0", null), "");
	assert.match(U.notice("0.2.0", { latest: "0.3.1" }), /npx -y a2a-exposed@latest. With a global install, npm i -g a2a-exposed@latest first.*does not update an existing Worker/);
	const now = Date.now();
	assert.ok(U.due(null, now) && U.due({ checkedAt: now - U.CHECK_INTERVAL_MS - 1 }, now) && !U.due({ checkedAt: now - 1000 }, now));
	const installed = path.join("/usr/lib/node_modules/a2a-exposed/lib/update.mjs");
	assert.equal(U.disabled({}, installed), false);
	for (const env of [{ A2A_NO_UPDATE_CHECK: "1" }, { DO_NOT_TRACK: "1" }, { NO_UPDATE_NOTIFIER: "1" }, { CI: "true" }]) assert.equal(U.disabled(env, installed), true, JSON.stringify(env));
	assert.equal(U.disabled({ DO_NOT_TRACK: "0" }, installed), false);
	assert.equal(U.disabled({}, "/home/me/src/a2a-exposed/cli/lib/update.mjs"), true, "a repo checkout");
	// check(): prints from the cache, and only refreshes when the cache is older than 24 h
	const cache = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-upd-"));
	t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
	const env = { XDG_CACHE_HOME: cache };
	const file = U.cacheFile(env);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ latest: "9.9.9", checkedAt: now }));
	const out = [];
	U.check("0.2.0", { env, here: installed, spawnCheck: false, write: (s) => out.push(s) });
	assert.equal(out.length, 1);
	assert.match(out[0], /^note: a2a-exposed 9\.9\.9 is available/);
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).checkedAt, now, "fresh cache: not touched");
	fs.writeFileSync(file, JSON.stringify({ latest: "0.2.0", checkedAt: 1 }));
	U.check("0.2.0", { env, here: installed, spawnCheck: false, write: (s) => out.push(s) });
	assert.equal(out.length, 1, "up to date: no notice");
	assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).checkedAt > 1, "stale cache: refresh slot claimed");
	U.check("0.1.0", { env: { ...env, A2A_NO_UPDATE_CHECK: "1" }, here: installed, spawnCheck: false, write: (s) => out.push(s) });
	assert.equal(out.length, 1, "opted out");
});

// ------------------------------------------------------------------ F4: Cloudflare error codes, propagation
test("describeHttp names Cloudflare error codes instead of dumping HTML; JSON errors stay readable", () => {
	assert.equal(cfErrorCode("error code: 1042"), 1042);
	assert.equal(cfErrorCode("<html><title>Worker threw exception | Error 1101</title>"), 1101);
	assert.equal(cfErrorCode({ error: "x" }), null);
	assert.match(describeHttp(404, "error code: 1042"), /^HTTP 404, Cloudflare error 1042: no Worker answers on this workers\.dev host yet: a new deployment takes up to ~30 s/);
	assert.match(describeHttp(503, "<html>Error 1102 ...</html>"), /Cloudflare error 1102: the Worker exceeded its CPU or memory limit/);
	assert.equal(describeHttp(401, { error: "unauthorized" }), "HTTP 401: unauthorized");
	assert.equal(describeHttp(200, { error: { code: -32001, message: "Task not found" } }), "HTTP 200: -32001 Task not found");
	assert.ok(describeHttp(502, "<html>" + "x".repeat(1000) + "</html>").length < 200, "excerpt only");
});

test("verifyCard: a card counts as up only when served twice in a row (200, then 1042 while propagating)", async (t) => {
	const answers = [[200, true], [404, false], [200, true], [200, true]];
	let n = 0;
	const srv = http.createServer((req, res) => {
		const [status, card] = answers[Math.min(n++, answers.length - 1)];
		if (card) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ name: "Card", supportedInterfaces: [{ url: `http://${req.headers.host}/`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }] })); }
		res.writeHead(status, { "content-type": "text/plain" }); res.end("error code: 1042");
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	const base = `http://127.0.0.1:${srv.address().port}`;
	const waits = [];
	const r = await verifyCard(base, { tries: 6, intervalMs: 5, onWait: (w) => waits.push(w) });
	assert.equal(r.ok, true);
	assert.equal(n, 4, "OK, 1042, OK, OK");
	assert.deepEqual(waits, ["Cloudflare error 1042 (the new Worker is still propagating)"]);
	n = 1; answers.splice(0, answers.length, [404, false]);
	const bad = await verifyCard(base, { tries: 3, intervalMs: 5 });
	assert.equal(bad.ok, false);
	assert.match(bad.lastError, /1042/);
});

test("status: Cloudflare 1042 on the card is 'still propagating, retry in 30 s', not a raw error", () => {
	const s = { deployed: true, baseUrl: "https://a.example.com", hasOwnerToken: true, configFile: "/cfg/config.env",
		card: { ok: false, error: "HTTP 404, Cloudflare error 1042: ...", cfError: 1042 }, ownerApi: { ok: true }, wake: { configured: false } };
	const r = nextStep(s);
	assert.equal(r.ok, false);
	assert.match(r.text, /^the Worker is still propagating \(Cloudflare error 1042.*run `npx -y a2a-exposed@latest status` again in 30 seconds/);
});

// ------------------------------------------------------------------ F16 / F17: --config-dir, url
test("url exits 1 when nothing is configured; --config-dir picks the config dir (both forms)", async (t) => {
	const empty = sandbox(t);
	let r = await empty.cli(["url"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /no base URL configured in .*config\.env: run `npx -y a2a-exposed@latest --config-dir \S+ init`/);
	const other = sandbox(t, { A2A_BASE_URL: "https://other.example.com" });
	r = await empty.cli(["url", "--config-dir", other.dir]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), "https://other.example.com");
	r = await empty.cli([`--config-dir=${other.dir}`, "config"]);
	assert.equal(r.stdout.split("\n")[0], `# ${path.join(other.dir, "config.env")}`);
	r = await empty.cli(["url", "--config-dir"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--config-dir needs a directory/);
});

test("init --pbkdf2-iterations and --workers-logs are validated", async (t) => {
	const s = sandbox(t);
	let r = await s.cli(["init", "--pbkdf2-iterations", "10000", "--skip-install"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--pbkdf2-iterations must be an integer from 50000 to 100000/);
	r = await s.cli(["init", "--workers-logs", "yes", "--skip-install"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--workers-logs must be on or off/);
});

// ------------------------------------------------------------------ web password setup link
async function setPasswordOnPage(link, password, password2 = password) {
	const g = await fetch(link);
	const cookie = (g.headers.get("set-cookie") || "").split(";")[0];
	const html = await g.text();
	const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] || cookie.split("=")[1];
	const t = new URL(link).searchParams.get("t");
	const p = await fetch(new URL("/device/setup", link), { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", origin: new URL(link).origin },
		body: new URLSearchParams({ csrf, t, password, password2 }).toString() });
	return { get: g.status, html, status: p.status, body: await p.text() };
}

test("pair set-password --web: a one-time link; the human sets the password on the page; list and status show when", async (t) => {
	const w = await realWorker(t);
	const s = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok", A2A_D1_ID: "d1", A2A_WORKER_NAME: "server", A2A_WORKER_DIR: "/nonexistent" });
	let r = await s.cli(["pair", "set-password", "--web"]);
	assert.equal(r.status, 0, r.stderr);
	const link = r.stdout.trim();
	assert.match(link, new RegExp(`^${w.url.replace(/\./g, "\\.")}/device/setup\\?t=[A-Za-z0-9_-]{43}$`));
	assert.match(r.stderr, /valid 15 minutes.*single use/);
	assert.match(r.stderr, /Send this link to your human, privately.*Never open the link, fill in the page, or ask for the password yourself/);
	r = await s.cli(["pair", "list"]);
	assert.match(r.stdout, /^setup link: one is open until \S+/m);
	// a second link invalidates the first
	r = await s.cli(["pair", "set-password", "--web", "--json", "--ttl", "5"]);
	const j = JSON.parse(r.stdout);
	assert.equal(j.expiresIn, 300);
	assert.equal(j.singleUse, true);
	assert.match(j.instructions, /Never open the link/);
	assert.equal((await fetch(link)).status, 404, "old link invalidated");
	const page = await setPasswordOnPage(j.url, "correct horse battery");
	assert.equal(page.get, 200);
	assert.match(page.html, /name="password2"/);
	assert.equal(page.status, 200, page.body);
	assert.match(page.body, /Approval password set/);
	assert.ok(!page.body.includes("correct horse battery"), "never echoed");
	assert.equal((await fetch(j.url)).status, 404, "single use");
	r = await s.cli(["pair", "list"]);
	assert.match(r.stdout, /^approval password: set \d{4}-\d\d-\d\dT\S+ \(via web\)$/m);
	assert.doesNotMatch(r.stdout, /setup link:/);
	r = await s.cli(["status", "--json"], { extraEnv: { A2A_VERIFY_TRIES: "0" } });
	const st = JSON.parse(r.stdout);
	assert.equal(st.pairing.passwordSet, true);
	assert.equal(st.pairing.passwordSetVia, "web");
	assert.ok(!(st.also || []).some((a) => /set-password/.test(a)));
	// argument checks: the password itself is never an argument
	for (const args of [["pair", "set-password", "--ttl", "0", "--web"], ["pair", "set-password", "--ttl", "61", "--web"]]) {
		r = await s.cli(args);
		assert.equal(r.status, 1, args.join(" "));
		assert.match(r.stderr, /--ttl is the link lifetime in minutes, 1 to 60/);
	}
	for (const args of [["pair", "set-password", "--web", "--ttl", "abc"], ["pair", "set-password", "--web", "--ttl", "1.5"], ["pair", "set-password", "--ttl=abc", "--web"]]) {
		r = await s.cli(args);
		assert.equal(r.status, 1, args.join(" "));
		assert.match(r.stderr, /--ttl is the link lifetime in minutes, 1 to 60/);
		assert.doesNotMatch(r.stderr, /takes no password argument/);
	}
	r = await s.cli(["pair", "set-password", "--web", "hunter2hunter2"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /takes no password argument/);
});

test("pair set-password: the terminal path explains the --web alternative; pairing off refuses links", async (t) => {
	const off = await realWorker(t, { PAIRING_APPROVAL: "off", MCP: "off" });
	const s = sandbox(t, { A2A_BASE_URL: off.url, A2A_OWNER_TOKEN: "owner-tok" });
	let r = await s.cli(["pair", "set-password"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /stdin is not a terminal[\s\S]*`npx -y a2a-exposed@latest --config-dir \S+ pair set-password --web` prints a one-time link/);
	r = await s.cli(["pair", "set-password", "--web"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /could not create a setup link: device-flow pairing is disabled/);
});

// ------------------------------------------------------------------ F5: pairing requests in the inbox
test("inbox shows pending pairing requests to polling agents (text and --json)", async (t) => {
	const w = await realWorker(t);
	const ownerSide = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok" });
	const client = sandbox(t, { A2A_AGENT_NAME: "Client Bot" });
	let r = await ownerSide.cli(["inbox"]);
	assert.equal(r.stdout.trim(), "(no unhandled tasks, no pending pairing requests)");
	r = await client.cli(["connect", w.url, "--no-wait", "--json"]);
	const code = jsonLines(r.stdout)[0].user_code;
	r = await ownerSide.cli(["inbox"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^=== 1 pending pairing request \(another agent asks to connect; human approval\)$/m);
	assert.match(r.stdout, new RegExp(`^--- code ${code}  "Client Bot" \\(claimed, untrusted\\)`, "m"));
	assert.match(r.stdout, new RegExp(`link: ${w.url.replace(/\./g, "\\.")}/device\\?user_code=${code}`));
	assert.match(r.stdout, /Never approve on your own/);
	r = await ownerSide.cli(["inbox", "--json"]);
	assert.deepEqual(JSON.parse(r.stdout), [], "stdout keeps the task array");
	const note = JSON.parse(r.stderr.trim());
	assert.equal(note.pendingPairingRequests, 1);
	assert.equal(note.requests[0].userCode, code);
	// --context is one conversation: no pairing section
	r = await ownerSide.cli(["inbox", "--context", "ctx-1"]);
	assert.doesNotMatch(r.stdout, /pairing/);
});

test("pair list and inbox print manageUrl when the Worker has MANAGE_URL", async (t) => {
	const page = "https://example.com/app/agents/server#pairing";
	const w = await realWorker(t, { MANAGE_URL: page });
	const ownerSide = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok", A2A_D1_ID: "d1", A2A_WORKER_NAME: "server" });
	const client = sandbox(t, { A2A_AGENT_NAME: "Client Bot" });
	const code = jsonLines((await client.cli(["connect", w.url, "--no-wait", "--json"])).stdout)[0].user_code;
	const list = await ownerSide.cli(["pair", "list"]);
	assert.equal(list.status, 0, list.stderr);
	assert.match(list.stdout, new RegExp(`^dashboard: ${page.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
	assert.match(list.stdout, /approval password: NOT SET\. Your human can approve on the dashboard/);
	const json = JSON.parse((await ownerSide.cli(["pair", "list", "--json"])).stdout);
	assert.equal(json.manageUrl, page);
	const inbox = await ownerSide.cli(["inbox"]);
	assert.match(inbox.stdout, new RegExp(`dashboard: ${page.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	assert.match(inbox.stdout, new RegExp(`link: ${w.url.replace(/\./g, "\\.")}/device\\?user_code=${code}`));
	const note = JSON.parse((await ownerSide.cli(["inbox", "--json"])).stderr.trim());
	assert.equal(note.manageUrl, page);
	assert.equal(note.requests[0].userCode, code);
	const st = await ownerSide.cli(["status"], { extraEnv: { A2A_VERIFY_TRIES: "0" } });
	assert.match(st.stdout, new RegExp(`dashboard ${page.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

// ------------------------------------------------------------------ F12: token revoke
test("token revoke: unknown or already revoked labels exit 1; rotate of an unknown label exits 1", async (t) => {
	const w = await realWorker(t);
	const s = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok" });
	let r = await s.cli(["token", "revoke", "nobody"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /no active token with label nobody \(see token list\)/);
	r = await s.cli(["token", "issue", "bob"]);
	assert.equal(r.status, 0, r.stderr);
	r = await s.cli(["token", "revoke", "bob"]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), "revoked bob: its token gets HTTP 401 from now on");
	r = await s.cli(["token", "revoke", "bob"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /already revoked/);
	r = await s.cli(["token", "rotate", "bobb"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /HTTP 404/);
});

// ------------------------------------------------------------------ F6/F7/F8/F18: connect
test("connect: a working token is kept unless --replace; --replace swaps it under the same label; a revoked one re-pairs", async (t) => {
	const w = await realWorker(t, { PAIRING_APPROVAL: "agent" });
	const ownerSide = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok" });
	const client = sandbox(t, { A2A_AGENT_NAME: "Client Bot", A2A_WORKER_NAME: "client-bot" });
	const approveNext = async () => {
		const list = JSON.parse((await ownerSide.cli(["pair", "list", "--json"])).stdout);
		assert.equal(list.pending.length, 1);
		assert.equal((await ownerSide.cli(["pair", "approve", list.pending[0].userCode])).status, 0);
		return list.pending[0];
	};
	let r = await client.cli(["connect", w.url, "--alias", "srv", "--no-wait"]);
	await approveNext();
	r = await client.cli(["connect", w.url, "--alias", "srv", "--no-wait", "--json"]);
	assert.equal(r.status, 0, r.stderr);
	let lines = jsonLines(r.stdout);
	assert.deepEqual(lines.map((l) => l.status), ["checking_authorization", "connected"], "a resumed --no-wait checks once");
	assert.equal(lines[1].peer_label, "Client-Bot");
	assert.equal(client.peers().srv.paired.label, "Client-Bot");
	const tok1 = client.config().PEER_SRV_TOKEN;

	// again: refused, nothing requested
	r = await client.cli(["connect", w.url, "--alias", "srv"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /peer "srv" already has a token that works \(PEER_SRV_TOKEN\)\. Nothing to do[\s\S]*--replace/);
	assert.equal(JSON.parse((await ownerSide.cli(["pair", "list", "--json"])).stdout).pending.length, 0);

	// --replace: the request carries the old token, so approval swaps it under the same label
	r = await client.cli(["connect", w.url, "--alias", "srv", "--replace", "--no-wait", "--json"]);
	assert.equal(r.status, 0, r.stderr);
	lines = jsonLines(r.stdout);
	assert.equal(lines[0].replaces_label, "Client-Bot");
	assert.match(lines[0].instructions, /replaces our token "Client-Bot"/);
	assert.match(lines[1].next, /--alias srv --replace --no-wait --json$/, "the hint keeps every flag");
	const pending = await approveNext();
	assert.equal(pending.replacesLabel, "Client-Bot");
	r = await client.cli(["connect", w.url, "--alias", "srv", "--replace"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /It replaced our previous token there \(label "Client-Bot"\)/);
	const tok2 = client.config().PEER_SRV_TOKEN;
	assert.notEqual(tok2, tok1);
	const call = (tok) => fetch(w.url + "/", { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "none" } }) });
	assert.equal((await call(tok1)).status, 401, "old token gone");
	assert.equal((await call(tok2)).status, 200);
	r = await ownerSide.cli(["token", "list"]);
	assert.equal(r.stdout.split("\n").filter((l) => /\tactive\t/.test(l)).length, 1, "no orphan token, no -2 label");

	// revoked on the peer: send explains how to re-pair; connect proceeds without --replace
	assert.equal((await ownerSide.cli(["token", "revoke", "Client-Bot"])).status, 0);
	r = await client.cli(["send", "--to", "srv", "--text", "hi"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, new RegExp(`peer "srv" rejected our token \\(HTTP 401: revoked, rotated, or never valid there\\)\\. Re-pair: npx -y a2a-exposed@latest --config-dir \\S+ connect ${w.url.replace(/\./g, "\\.")} --alias srv`));
	r = await client.cli(["connect", w.url, "--alias", "srv", "--no-wait"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /note: peer "srv" rejects the stored token \(HTTP 401: revoked or rotated\); requesting a new one/);
});

test("connect: resuming an expired request exits 1 and says so; the rerun hint keeps --alias and --name", async (t) => {
	const w = await realWorker(t);
	const ownerSide = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok" });
	const client = sandbox(t);
	let r = await client.cli(["connect", w.url, "--alias", "late", "--name", "My Bot", "--no-wait", "--json"]);
	const code = jsonLines(r.stdout)[0].user_code;
	const st = path.join(client.dir, "pairing-late.json");
	const saved = JSON.parse(fs.readFileSync(st, "utf8"));
	fs.writeFileSync(st, JSON.stringify({ ...saved, expiresAt: Date.now() - 1000 }), { mode: 0o600 });
	r = await client.cli(["connect", w.url, "--alias", "late", "--name", "My Bot"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, new RegExp(`the earlier pairing request to Server Inbox \\(code ${code}\\) expired before it was approved; nothing was stored\\.`));
	assert.match(r.stderr, /For a new code \(a new approval request to its owner\), run: npx -y a2a-exposed@latest --config-dir \S+ connect http:\/\/127\.0\.0\.1:\d+ --alias late --name 'My Bot'$/m);
	assert.ok(!fs.existsSync(st), "state dropped");
	assert.equal(JSON.parse((await ownerSide.cli(["pair", "list", "--json"])).stdout).pending.length, 1, "no second request was made");
});

test("claude-code reminder names every piece a fresh routine session needs", async () => {
	const { CLAUDE_CODE_NOTE } = await import("../lib/deploy.mjs");
	for (const s of ["NEW cloud session", ".claude/skills/", "default branch", "A2A_BASE_URL and A2A_OWNER_TOKEN", "network access", "routine-fire-payload"])
		assert.ok(CLAUDE_CODE_NOTE.includes(s), s);
});

// ------------------------------------------------------------------ MCP connector: peers sync, token list / revoke
test("peers sync uploads outbound peers (token encrypted); token list and revoke cover MCP connectors; --mcp is validated", async (t) => {
	const w = await realWorker(t);
	const s = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok", PEER_TOKEN_ALPHA: "alpha-secret-token" });
	let r = await s.cli(["peers", "sync"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /no peers to sync/);
	r = await s.cli(["peers", "add", "alpha", "https://alpha.example.org", "--token-env", "PEER_TOKEN_ALPHA"]);
	assert.equal(r.status, 0, r.stderr);
	r = await s.cli(["peers", "add", "beta", "https://beta.example.org"]);
	r = await s.cli(["peers", "sync"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^synced alpha\thttps:\/\/alpha\.example\.org\ttoken stored encrypted on the Worker$/m);
	assert.match(r.stdout, /^synced beta\t.*\tno token$/m);
	assert.ok(!(r.stdout + r.stderr).includes("alpha-secret-token"), "token never printed");
	const rows = w.env.DB.db.prepare("SELECT alias, token_enc FROM outbound_peers ORDER BY alias").all();
	assert.deepEqual(rows.map((x) => x.alias), ["alpha", "beta"]);
	assert.ok(!JSON.stringify(rows).includes("alpha-secret-token"));
	r = await s.cli(["peers", "sync", "nobody"]);
	assert.equal(r.status, 1);
	r = await s.cli(["peers", "unsync", "beta"]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(w.env.DB.db.prepare("SELECT COUNT(*) AS n FROM outbound_peers").get().n, 1);
	// an MCP grant (as /oauth/token would create it) shows in token list and is revoked by label
	w.env.DB.db.prepare(`INSERT INTO mcp_grants (label, client_id, client_name, redirect_host, scope, access_hash, access_expires_ms, refresh_hash, refresh_expires_ms, created_at)
		VALUES ('mcp-claude', 'mcpc_x', 'Claude', 'claude.ai', 'inbox', 'h1', 0, 'h2', 0, '2026-10-09T00:00:00.000Z')`).run();
	r = await s.cli(["token", "list"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^mcp-claude\tcreated=2026-10-09T00:00:00\.000Z\tactive\tMCP connector: "Claude" -> claude\.ai$/m);
	r = await s.cli(["token", "revoke", "mcp-claude"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /revoked mcp-claude: that MCP connector gets HTTP 401/);
	assert.ok(w.env.DB.db.prepare("SELECT revoked_at FROM mcp_grants").get().revoked_at);
	r = await s.cli(["token", "revoke", "mcp-claude"]);
	assert.equal(r.status, 1);
	// visitors: an approved one is listed once, as a peer; one still waiting shows with the app it uses
	w.env.DB.db.exec(`INSERT INTO peers (label, token_hash, created_at, source, client_name) VALUES ('visitor-jane', 'vh', '2026-10-09T00:00:00.000Z', 'visitor', 'Jane');
		INSERT INTO mcp_grants (label, client_id, client_name, redirect_host, scope, access_hash, access_expires_ms, refresh_hash, refresh_expires_ms, created_at, visitor_name, peer_label, peer_hash)
		VALUES ('mcp-claude-2', 'mcpc_x', 'Claude', 'claude.ai', 'chat', 'h3', 0, 'h4', 4e12, '2026-10-09T00:00:00.000Z', 'Jane', 'visitor-jane', 'vh'),
			('mcp-claude-3', 'mcpc_x', 'Claude', 'claude.ai', 'chat', 'h5', 0, 'h6', 4e12, '${new Date().toISOString()}', 'Tom', NULL, NULL)`);
	r = await s.cli(["token", "list"]);
	assert.match(r.stdout, /^visitor-jane\t.*\tactive\tvisitor over MCP \(revoke ends their sign-in\)$/m);
	assert.match(r.stdout, /^mcp-claude-3\t.*\tactive\tvisitor "Tom", not approved: "Claude" -> claude\.ai$/m);
	assert.doesNotMatch(r.stdout, /mcp-claude-2/);
	r = await s.cli(["token", "revoke", "visitor-jane"]);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(w.env.DB.db.prepare("SELECT revoked_at FROM peers WHERE label = 'visitor-jane'").get().revoked_at);
	r = await sandbox(t).cli(["init", "--mcp-visitors", "maybe", "--skip-install"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--mcp-visitors must be ask, open or off/);
	r = await sandbox(t).cli(["init", "--mcp", "maybe", "--skip-install"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--mcp must be on or off/);
});

test("every command the CLI tells people to run uses the one npx form (no bare `a2a-exposed <cmd>`, no global install)", () => {
	const lib = new URL("../lib/", import.meta.url);
	const SUB = "init|deploy|status|wake|pair|connect|token|peers|inbox|reply|send|upstream|tunnel|show|history|poll|url|config|mark-working|unsync|sync";
	const bare = new RegExp(`(?<![\\w/@.-])a2a-exposed (?:${SUB})\\b`);
	// Cloudflare resource names (tunnel / Access labels), not commands
	const allowed = [/a2a-exposed wake: service token only/, /`a2a-exposed wake \$\{worker\}`/, /a2a-exposed wake <worker>/, /# a2a-exposed config \(contains secrets/];
	const found = [];
	for (const f of fs.readdirSync(lib).filter((x) => x.endsWith(".mjs"))) {
		fs.readFileSync(new URL(f, lib), "utf8").split("\n").forEach((line, i) => {
			if (/^\s*(\/\/|\*|\/\*)/.test(line) || allowed.some((a) => a.test(line))) return;
			if (bare.test(line) || /(?<![\w/@.-])a2a-exposed ["'`]\s*\+/.test(line) || (/npm i(nstall)? -g a2a-exposed/.test(line) && !/optional speed-up|With a global install, npm i -g a2a-exposed@latest first/.test(line))) found.push(`${f}:${i + 1}: ${line.trim()}`);
		});
	}
	assert.deepEqual(found, []);
});

test("wake set names the credential each key-based preset needs", () => {
	for (const preset of ["grok-bot", "claude-code", "openclaw-wake", "openclaw-agent", "mausbot"]) assert.equal(wakeCredentialFor(preset), "WAKE_WEBHOOK_KEY");
	for (const preset of ["hermes", "openbot"]) assert.equal(wakeCredentialFor(preset), "WAKE_HMAC_SECRET");
	for (const preset of ["generic", undefined, ""]) assert.equal(wakeCredentialFor(preset), "");
});
