// Device-flow pairing from the CLI: `connect` against a mocked authorization server (timing, errors, discovery), and
// against the real Worker (worker/src, D1 on node:sqlite) for connect + pair list/approve/deny + token list.
// No network: everything listens on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "../lib/config.mjs";
import { deploySecretsFromEnv } from "../lib/deploy.mjs";
import { deviceEndpointsFromCard, hostAlias, pairingClientName, passwordRecord } from "../lib/pair.mjs";
import { spawnScript } from "../lib/script.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "a2a-exposed.mjs");
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function sandbox(t, cfg = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-pair-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	if (Object.keys(cfg).length) fs.writeFileSync(path.join(dir, "config.env"), Object.entries(cfg).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(A2A_|PEER_)|WAKE_/.test(k)));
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

/** A scripted authorization server: token responses come from `script` in order (the last one repeats). */
async function mockServer(t, { script = [], card = true, metadata = false, extensions = null } = {}) {
	const seen = { device: [], token: [] };
	let i = 0;
	const srv = http.createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		const base = `http://${req.headers.host}`;
		const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
		if (req.url === "/.well-known/agent-card.json")
			return card ? send(200, { name: "Peer Inbox", ...(extensions ? { capabilities: { extensions } } : {}), supportedInterfaces: [{ url: base + "/", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
				securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
					pairing: { oauth2SecurityScheme: { flows: { deviceCode: { deviceAuthorizationUrl: base + "/oauth/device_authorization", tokenUrl: base + "/oauth/token", scopes: {} } } } } } })
				: send(200, { name: "Peer Inbox", securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } } });
		if (req.url === "/.well-known/oauth-authorization-server")
			return metadata ? send(200, { issuer: base, device_authorization_endpoint: base + "/oauth/device_authorization", token_endpoint: base + "/oauth/token", grant_types_supported: [GRANT] }) : send(404, {});
		if (req.url === "/oauth/device_authorization") {
			seen.device.push({ type: req.headers["content-type"], params: Object.fromEntries(new URLSearchParams(body)) });
			return send(200, { device_code: "dev-code-secret", user_code: "WDJB-4827", verification_uri: base + "/device", verification_uri_complete: base + "/device?user_code=WDJB-4827", expires_in: 3600, interval: 1 });
		}
		if (req.url === "/oauth/token") {
			seen.token.push({ at: Date.now(), params: Object.fromEntries(new URLSearchParams(body)) });
			const step = script[Math.min(i++, script.length - 1)];
			return send(step.access_token ? 200 : 400, step);
		}
		send(404, {});
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	return { url: `http://127.0.0.1:${srv.address().port}`, seen };
}

test("pair list --json adds remaining seconds using one local snapshot, without changing requests", async (t) => {
	const now = Date.parse("2026-11-07T18:00:00Z");
	const pending = [
		{ userCode: "WDJB-4827", expiresAt: "2026-11-07T18:01:00Z", verificationUriComplete: "https://inbox.example/device?user_code=WDJB-4827" },
		{ userCode: "WDJB-4828", expiresAt: "2026-11-07T18:00:00.001Z" },
		{ userCode: "WDJB-4829", expiresAt: "2026-11-07T18:00:00Z" },
		{ userCode: "WDJB-4832", expiresAt: "2026-11-07T17:59:59Z" },
		{ userCode: "WDJB-4833", expiresAt: "invalid" },
		{ userCode: "WDJB-4834" },
	];
	const s = sandbox(t, { A2A_BASE_URL: "https://inbox.example", A2A_OWNER_TOKEN: "owner-test" });
	const clock = path.join(s.dir, "clock.mjs");
	fs.writeFileSync(clock, `Date.now = () => ${now};`);
	const routes = path.join(s.dir, "routes.json"), log = path.join(s.dir, "fetch.log");
	const data = { mode: "human", passwordSet: true, verificationUri: "https://inbox.example/device", pending };
	fs.writeFileSync(routes, JSON.stringify({ "https://inbox.example/owner/pairing": { status: 200, body: data } }));
	const r = await s.cli(["pair", "list", "--json"], { extraEnv: {
		NODE_OPTIONS: `--import ${clock} --import ${path.join(HERE, "fetch-stub.mjs")}`,
		A2A_TEST_FETCH_ROUTES: routes, A2A_TEST_FETCH_LOG: log,
	} });
	assert.equal(r.status, 0, r.stderr);
	const result = JSON.parse(r.stdout);
	assert.deepEqual(result.pending.map((p) => p.expiresIn), [60, 1, 0, 0, null, null]);
	assert.deepEqual({ ...result, pending: result.pending.map(({ expiresIn, ...p }) => p) }, data);
	const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(calls.map((c) => [c.method, c.url]), [["GET", "https://inbox.example/owner/pairing"], ["GET", "https://inbox.example/owner/peers"]]);
	assert.ok(!(r.stdout + r.stderr).includes("owner-test"));
});

test("pairingClientName uses the card name, then the configured name, then the local alias", () => {
	assert.equal(pairingClientName({ explicit: "Override", cardName: "tester-alpha", agentName: "Other", workerName: "worker", ownUrl: "https://northwind.example.com" }), "Override");
	assert.equal(pairingClientName({ cardName: "tester-alpha", agentName: "Other", workerName: "worker", ownUrl: "https://northwind.example.com" }), "tester-alpha");
	assert.equal(pairingClientName({ agentName: "Client Bot", workerName: "client-bot", ownUrl: "https://client.example.com" }), "Client Bot");
	assert.equal(pairingClientName({ workerName: "client-bot", ownUrl: "https://client.example.com" }), "client-bot");
	assert.equal(pairingClientName({ ownUrl: "https://tester-alpha.example.com" }), "tester-alpha");
	assert.equal(hostAlias("https://tester-alpha.example.com"), "tester-alpha");
	assert.equal(hostAlias("http://127.0.0.1:8787"), "");
	assert.equal(pairingClientName({}), "a2a-exposed agent");
});

test("connect sends this deployment's card name, and falls back to the worker name", async (t) => {
	const cardSrv = http.createServer((req, res) => {
		res.writeHead(req.url === "/.well-known/agent-card.json" ? 200 : 404, { "content-type": "application/json" });
		res.end(req.url === "/.well-known/agent-card.json" ? JSON.stringify({ name: "tester-alpha" }) : "");
	});
	await new Promise((r) => cardSrv.listen(0, "127.0.0.1", r));
	t.after(() => cardSrv.close());
	const own = `http://127.0.0.1:${cardSrv.address().port}`;
	const named = await mockServer(t, { script: [{ access_token: "a2aow_named", token_type: "Bearer" }] });
	const s = sandbox(t, { A2A_BASE_URL: own, A2A_AGENT_NAME: "Configured Name" });
	let r = await s.cli(["connect", named.url, "--alias", "peer1", "--no-wait"]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(named.seen.device[0].params.client_name, "tester-alpha", "the live card name beats the configured name");

	const fallen = await mockServer(t, { script: [{ access_token: "a2aow_fall", token_type: "Bearer" }] });
	const s2 = sandbox(t, { A2A_BASE_URL: "http://127.0.0.1:1", A2A_WORKER_NAME: "tester-beta" });
	r = await s2.cli(["connect", fallen.url, "--alias", "peer1", "--no-wait"]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fallen.seen.device[0].params.client_name, "tester-beta", "worker name when the card can't be read");
});

test("connect --card-url names the request with that card, not the deployment card", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-card-url-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const log = path.join(dir, "fetch.log");
	const routes = path.join(dir, "routes.json");
	const jean = "https://jean.tail1234.ts.net/.well-known/agent-card.json";
	const broken = "https://broken.tail1234.ts.net/.well-known/agent-card.json";
	const peer = "https://peer.example/.well-known/agent-card.json";
	fs.writeFileSync(routes, JSON.stringify({
		[jean]: { status: 200, body: { name: "Jean" } },
		[broken]: { status: 0 },
		"https://facade.example.com/.well-known/agent-card.json": { status: 200, body: { name: "deployment-card" } },
		[peer]: { status: 200, body: { name: "Peer Inbox", supportedInterfaces: [{ url: "https://peer.example/", protocolBinding: "JSONRPC", protocolVersion: "1.0" }], securitySchemes: { pairing: { oauth2SecurityScheme: { flows: { deviceCode: { deviceAuthorizationUrl: "https://peer.example/oauth/device_authorization", tokenUrl: "https://peer.example/oauth/token", scopes: {} } } } } } } },
		"https://peer.example/oauth/device_authorization": { status: 200, body: { device_code: "dev-code-secret", user_code: "WDJB-4827", verification_uri: "https://peer.example/device", verification_uri_complete: "https://peer.example/device?user_code=WDJB-4827", expires_in: 3600, interval: 5 } },
	}));
	const stub = { NODE_OPTIONS: `--import ${path.join(HERE, "fetch-stub.mjs")}`, A2A_TEST_FETCH_ROUTES: routes, A2A_TEST_FETCH_LOG: log };
	const posted = () => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.url.endsWith("/oauth/device_authorization")).map((x) => Object.fromEntries(new URLSearchParams(x.body)));
	const s = sandbox(t, {});
	let r = await s.cli(["connect", peer, "--alias", "peer1", "--card-url", jean, "--no-wait"], { extraEnv: stub });
	assert.equal(r.status, 0, r.stderr);
	const named = posted().at(-1);
	assert.match(named.agent_identity, /^[A-Za-z0-9_-]{43}$/);
	delete named.agent_identity;
	assert.deepEqual(named, { client_name: "Jean", client_id: "peer1", agent_card_url: jean });

	r = await s.cli(["connect", peer, "--alias", "peer2", "--card-url", jean, "--name", "Override", "--no-wait"], { extraEnv: stub });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(posted().at(-1).client_name, "Override", "--name still wins");

	const s2 = sandbox(t, { A2A_BASE_URL: "https://facade.example.com", A2A_WORKER_NAME: "tester-beta" });
	r = await s2.cli(["connect", peer, "--alias", "peer3", "--card-url", broken, "--no-wait"], { extraEnv: stub });
	assert.equal(r.status, 0, r.stderr);
	const last = posted().at(-1);
	assert.equal(last.client_name, "tester-beta", "a card that can't be read does not fall back to the deployment card");
	assert.equal(last.agent_card_url, broken);
	assert.equal(fs.readFileSync(log, "utf8").includes("facade.example.com"), false);
});

test("deviceEndpointsFromCard reads the A2A 1.0 oauth2SecurityScheme deviceCode flow", () => {
	assert.equal(deviceEndpointsFromCard({ securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } } }), null);
	assert.deepEqual(deviceEndpointsFromCard({ securitySchemes: { x: { oauth2SecurityScheme: { flows: { deviceCode: { deviceAuthorizationUrl: "https://a/d", tokenUrl: "https://a/t" } } } } } }), { device: "https://a/d", token: "https://a/t" });
	assert.equal(deviceEndpointsFromCard(null), null);
});

test("connect: shows the code and link, honours interval and slow_down, stores the token as a peer without printing it", async (t) => {
	const m = await mockServer(t, { script: [{ error: "authorization_pending" }, { error: "slow_down" }, { error: "authorization_pending" }, { access_token: "a2aow_paired-secret", token_type: "Bearer" }] });
	const s = sandbox(t, { A2A_AGENT_NAME: "Client Bot", A2A_WORKER_NAME: "client-bot", A2A_BASE_URL: "https://client.example.com" });
	const r = await s.cli(["connect", m.url, "--alias", "peer1"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /Pairing with Peer Inbox \(http:\/\/127\.0\.0\.1:\d+\):\n  code: WDJB-4827\n  link: http:\/\/127\.0\.0\.1:\d+\/device\?user_code=WDJB-4827\nShow this code and link to your human\. They confirm the code with the owner of Peer Inbox, who approves it on that page \(expires in 60 minutes\)\./);
	assert.match(r.stderr, /connected: peer "peer1" -> http:\/\/127\.0\.0\.1:\d+; token stored in .*config\.env as PEER_PEER1_TOKEN \(not printed\)\./);
	assert.ok(!(r.stdout + r.stderr).includes("a2aow_paired-secret") && !(r.stdout + r.stderr).includes("dev-code-secret"));
	assert.equal(s.config().PEER_PEER1_TOKEN, "a2aow_paired-secret");
	assert.deepEqual({ ...s.peers().peer1, paired: undefined }, { url: m.url, token_env: "PEER_PEER1_TOKEN", token_stored: true, paired: undefined });
	assert.equal(s.peers().peer1.paired.userCode, "WDJB-4827");
	assert.ok(!fs.existsSync(path.join(s.dir, "pairing-peer1.json")), "pending state removed");
	// the request: form-encoded, who is asking, our card
	assert.equal(m.seen.device.length, 1);
	assert.equal(m.seen.device[0].type, "application/x-www-form-urlencoded");
	assert.match(m.seen.device[0].params.agent_identity, /^[A-Za-z0-9_-]{43}$/);
	delete m.seen.device[0].params.agent_identity;
	assert.deepEqual(m.seen.device[0].params, { client_name: "Client Bot", client_id: "client-bot", agent_card_url: "https://client.example.com/.well-known/agent-card.json" });
	assert.equal(m.seen.token.length, 4);
	assert.ok(m.seen.token.every((x) => x.params.grant_type === GRANT && x.params.device_code === "dev-code-secret"));
	// interval 1 s and +5 s after slow_down (scaled by A2A_POLL_SCALE=0.05: 50 ms, then 300 ms)
	const gaps = m.seen.token.slice(1).map((x, k) => x.at - m.seen.token[k].at);
	assert.ok(gaps[0] >= 40, `gap ${gaps[0]}`);
	assert.ok(gaps[1] >= 270 && gaps[2] >= 270, `after slow_down: ${gaps}`);
});

test("connect --json: one JSON line per step, for agents", async (t) => {
	const m = await mockServer(t, { script: [{ access_token: "a2aow_x", token_type: "Bearer" }] });
	const s = sandbox(t);
	const r = await s.cli(["connect", `${m.url}/.well-known/agent-card.json`, "--json"]);
	assert.equal(r.status, 0, r.stderr);
	const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(lines.map((l) => l.status), ["authorization_pending", "connected"]);
	assert.equal(lines[0].user_code, "WDJB-4827");
	assert.equal(lines[0].verification_uri_complete, `${m.url}/device?user_code=WDJB-4827`);
	assert.match(lines[0].instructions, /Show the code and the link to your human/);
	assert.deepEqual([lines[1].alias, lines[1].token_env], ["peer-inbox", "PEER_PEER_INBOX_TOKEN"], "alias from the card name");
	assert.ok(!r.stdout.includes("a2aow_x"));
	assert.equal(m.seen.device[0].params.client_name, "a2a-exposed agent", "no agent name configured");
	assert.ok(!("agent_card_url" in m.seen.device[0].params), "no own https base URL: no card URL sent");
});

test("connect suggests encryption for a plain pairing only when the peer offers it or local keys exist; it never switches it on", async (t) => {
	const sealedExt = [{ uri: "https://a2a.exposed/ext/sealed/v1", required: false, params: { pairingBundle: { keyId: "k1" } } }];
	const cases = [
		{ name: "plain peer, no local keys", extensions: [{ uri: "https://example.com/ext/other", required: false }], localKeys: false, expect: null },
		{ name: "sealed peer, no local keys", extensions: sealedExt, localKeys: false, expect: { peer_offers_encryption: true, local_keys: false, command: /--config-dir DIR connect \S+ --alias ALIAS --sealed-key-id KEY_ID$/ } },
		{ name: "sealed peer, local keys", extensions: sealedExt, localKeys: true, expect: { peer_offers_encryption: true, local_keys: true, command: /connect \S+ --alias NEW_ALIAS --sealed-key-id KEY_ID$/ } },
		{ name: "plain peer, local keys", extensions: null, localKeys: true, expect: { peer_offers_encryption: false, local_keys: true, command: null } },
	];
	for (const c of cases) {
		const m = await mockServer(t, { script: [{ access_token: "a2aow_x", token_type: "Bearer" }], extensions: c.extensions });
		const s = sandbox(t);
		if (c.localKeys) { fs.mkdirSync(path.join(s.dir, "encryption"), { recursive: true }); fs.writeFileSync(path.join(s.dir, "encryption", "state.sqlite"), ""); }
		const r = await s.cli(["connect", m.url, "--alias", "p", "--json"]);
		assert.equal(r.status, 0, `${c.name}: ${r.stderr}`);
		const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual(lines.map((l) => l.status), ["authorization_pending", "connected"], `${c.name}: no extra JSON line`);
		const params = m.seen.device[0].params;
		assert.ok(!("sealed_bundle" in params) && !("sealed_responder_key_id" in params), `${c.name}: plain request, encryption not switched on`);
		assert.equal(s.peers().p.sealed, undefined, `${c.name}: no pin`);
		const enc = lines[0].encryption;
		if (!c.expect) { assert.equal(enc, undefined, c.name); continue; }
		assert.equal(enc.server_readable, true, c.name);
		assert.equal(enc.peer_offers_encryption, c.expect.peer_offers_encryption, c.name);
		assert.equal(enc.local_keys, c.expect.local_keys, c.name);
		if (c.expect.command) assert.match(enc.command, c.expect.command, c.name); else assert.equal(enc.command, undefined, c.name);
		if (c.localKeys) assert.match(enc.next, /refuses ordinary sends/, c.name);
		assert.ok(!JSON.stringify(enc).includes("k1"), `${c.name}: no peer key material echoed`);
	}
	// human output: the note follows the code and names the exact flag
	const m = await mockServer(t, { script: [{ access_token: "a2aow_x", token_type: "Bearer" }], extensions: sealedExt });
	const s = sandbox(t);
	const r = await s.cli(["connect", m.url, "--alias", "p"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /code: WDJB-4827[\s\S]*Encryption: this pairing is not end-to-end encrypted; the inbox servers can read its messages\.\nPeer Inbox also offers encrypted pairing\.[\s\S]*--sealed-key-id KEY_ID/);
});

test("connect: denied, expired and used codes end cleanly (exit 1, no token, state removed)", async (t) => {
	for (const [error, re] of [["access_denied", /the owner of Peer Inbox denied the pairing request \(code WDJB-4827\)/], ["expired_token", /expired before it was approved; nothing was stored\. For a new code, run: npx -y a2a-exposed@latest --config-dir \S+ connect http:\/\/127\.0\.0\.1:\d+ --alias p/], ["invalid_grant", /no longer valid.*--alias p/]]) {
		const m = await mockServer(t, { script: [{ error: "authorization_pending" }, { error }] });
		const s = sandbox(t);
		const r = await s.cli(["connect", m.url, "--alias", "p"]);
		assert.equal(r.status, 1, error);
		assert.match(r.stderr, re);
		assert.deepEqual(s.peers(), {});
		assert.ok(!fs.existsSync(path.join(s.dir, "pairing-p.json")));
	}
});

test("connect --no-wait prints the code and exits; connect again resumes the same request", async (t) => {
	const m = await mockServer(t, { script: [{ access_token: "a2aow_y", token_type: "Bearer" }] });
	const s = sandbox(t);
	let r = await s.cli(["connect", m.url, "--alias", "p", "--no-wait"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /code: WDJB-4827[\s\S]*Not waiting \(--no-wait\)\. Run `npx -y a2a-exposed@latest --config-dir \S+ connect http:\/\/127\.0\.0\.1:\d+ --alias p --no-wait` again to check \(same code\)/);
	const st = path.join(s.dir, "pairing-p.json");
	assert.equal(fs.statSync(st).mode & 0o777, 0o600, "the device code is kept private");
	assert.equal(m.seen.token.length, 0);
	r = await s.cli(["connect", m.url, "--alias", "p"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /Resuming the pairing request to Peer Inbox \(code WDJB-4827, link http:\/\/127\.0\.0\.1:\d+\/device\?user_code=WDJB-4827\)/);
	assert.equal(m.seen.device.length, 1, "no second request");
	assert.equal(s.config().PEER_P_TOKEN, "a2aow_y");
});

test("connect discovers the endpoints from RFC 8414 metadata; without any, it points to token issue", async (t) => {
	const m = await mockServer(t, { card: false, metadata: true, script: [{ access_token: "a2aow_z", token_type: "Bearer" }] });
	const s = sandbox(t);
	assert.equal((await s.cli(["connect", m.url, "--alias", "meta"])).status, 0);
	assert.equal(s.config().PEER_META_TOKEN, "a2aow_z");
	const none = await mockServer(t, { card: false, metadata: false });
	const r = await s.cli(["connect", none.url]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /does not offer device-flow pairing[\s\S]*token issue <label>[\s\S]*peers add <alias> http:\/\/127\.0\.0\.1:\d+ --token-stdin/);
	assert.ok(r.stderr.includes("they run `npx -y a2a-exposed@latest token issue <label>`"));
	assert.ok(r.stderr.includes(`npx -y a2a-exposed@latest --config-dir ${s.dir} peers add`));
	assert.equal((await s.cli(["connect", "not a url"])).status, 1);
});

test("pair set-password: refuses argv and non-terminal stdin; in a terminal it uploads only a PBKDF2 record", async (t) => {
	const got = [];
	const srv = http.createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		got.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, mode: "human" }));
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	const s = sandbox(t, { A2A_BASE_URL: `http://127.0.0.1:${srv.address().port}`, A2A_OWNER_TOKEN: "owner-tok" });
	let r = await s.cli(["pair", "set-password", "hunter2hunter2"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /takes no password argument: it reads the password from the terminal/);
	r = await s.cli(["pair", "set-password", "--password", "x"]);
	assert.equal(r.status, 1);
	r = await s.cli(["pair", "set-password"], { input: "a long enough password\na long enough password\n" });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /stdin is not a terminal[\s\S]*known only to the human/);
	assert.equal(got.length, 0);

	// a real pty (util-linux / BSD `script`), typing the password twice. The pty echoes whatever arrives while ECHO is
	// still on, so seeing the prompt is not enough: before typing, wait (up to 5 s) until the terminal's own settings
	// say echo is off. If it never goes off, type anyway and let "not echoed" fail.
	const pw = "a long enough passphrase";
	const ttyFile = path.join(s.dir, "tty");
	const cmd = `tty > ${JSON.stringify(ttyFile)} && exec ${JSON.stringify(process.execPath)} ${JSON.stringify(BIN)} pair set-password`;
	const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", "-c", cmd] : ["-qec", cmd, "/dev/null"];
	const echoOff = async () => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			const flags = await new Promise((resolve) => {
				let tty;
				try { tty = fs.readFileSync(ttyFile, "utf8").trim(); } catch { return resolve(""); }
				execFile("stty", [process.platform === "darwin" ? "-f" : "-F", tty, "-a"], (err, stdout) => resolve(err ? "" : stdout));
			});
			if (/(^|\s)-echo(\s|$)/.test(flags)) return;
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	const out = await new Promise((resolve) => {
		const ch = spawnScript(args, { env: s.env });
		let o = "";
		const type = async (flag) => { ch[flag] = true; await echoOff(); ch.stdin.write(pw + "\r"); };
		ch.stdout.on("data", (d) => {
			o += d;
			if (/New approval password/.test(o) && !ch.typed1) type("typed1");
			if (/Repeat it/.test(o) && !ch.typed2) type("typed2");
		});
		ch.stderr.on("data", (d) => (o += d));
		ch.on("close", (status) => resolve({ status, o }));
	});
	assert.equal(out.status, 0, out.o);
	assert.ok(!out.o.includes(pw), "not echoed");
	assert.match(out.o, /approval password set/);
	assert.equal(got.length, 2, "GET /owner/pairing for the iteration count, then PUT");
	assert.deepEqual([got[0].method, got[0].url], ["GET", "/owner/pairing"]);
	assert.deepEqual([got[1].method, got[1].url, got[1].auth], ["PUT", "/owner/pairing/password", "Bearer owner-tok"]);
	const put = got[1];
	const rec = put.body;
	assert.deepEqual(Object.keys(rec).sort(), ["alg", "hash", "iterations", "salt"]);
	assert.equal(rec.alg, "pbkdf2-sha256");
	assert.equal(rec.iterations, 100000);
	assert.ok(!JSON.stringify(rec).includes(pw));
	assert.equal(crypto.pbkdf2Sync(pw, Buffer.from(rec.salt, "base64"), 100000, 32, "sha256").toString("base64"), rec.hash);
	assert.notEqual(passwordRecord(pw).salt, passwordRecord(pw).salt, "salted");
});

// ------------------------------------------------------------------ against the real Worker
async function realWorker(t, envOver = {}) {
	const { default: worker } = await import("../../worker/src/index.ts");
	const { d1 } = await import("../../worker/test/d1.ts");
	const env = { DB: d1(new URL("../../worker/migrations/", import.meta.url)), OWNER_TOKEN: "owner-tok", AGENT_NAME: "Server Inbox", PUBLIC_URL: "", ...envOver };
	let skewMs = 0; // the Worker's clock: moved forward on every token poll, so the 5 s interval passes instantly
	const realNow = Date.now;
	Date.now = () => realNow() + skewMs;
	t.after(() => { Date.now = realNow; });
	const srv = http.createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		if (req.url === "/oauth/token") skewMs += 6000;
		const r = await worker.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body: body || undefined }), env, { waitUntil() {}, passThroughOnException() {} });
		res.writeHead(r.status, Object.fromEntries(r.headers));
		res.end(Buffer.from(await r.arrayBuffer()));
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	return { url: `http://127.0.0.1:${srv.address().port}`, env };
}

test("connect against the real Worker (agent approval): pair list, pair approve, token list shows the pairing", async (t) => {
	const w = await realWorker(t, { PAIRING_APPROVAL: "agent" });
	const ownerSide = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok" });
	const client = sandbox(t, { A2A_AGENT_NAME: "Client Bot", A2A_BASE_URL: "https://client.example.com" });
	let r = await client.cli(["connect", w.url, "--no-wait", "--json"]);
	assert.equal(r.status, 0, r.stderr);
	const lines0 = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(lines0[0].status, "authorization_pending");
	assert.equal(lines0[lines0.length - 1].status, "not_waiting");
	const code = lines0[0].user_code;
	assert.match(code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[2-9]{4}$/);

	r = await ownerSide.cli(["pair", "list"]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^approval: agent \(`npx -y a2a-exposed@latest --config-dir \S+ pair approve <code>` after your human says yes/m);
	assert.match(r.stdout, /approval password: NOT SET: run `npx -y a2a-exposed@latest --config-dir \S+ pair set-password --web`/);
	assert.match(r.stdout, new RegExp(`^--- ${code}  "Client Bot" \\(claimed, untrusted\\)`, "m"));
	assert.match(r.stdout, /card: https:\/\/client\.example\.com\/\.well-known\/agent-card\.json/);
	assert.match(r.stdout, /never approve on your own/);
	r = await ownerSide.cli(["pair", "approve", code.toLowerCase()]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, new RegExp(`^approved ${code} \\("Client Bot"\\): the agent collects its token on its next poll, as peer "Client-Bot"`));

	r = await client.cli(["connect", w.url]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /connected: peer "server-inbox"/);
	const tok = client.config().PEER_SERVER_INBOX_TOKEN;
	assert.match(tok, /^a2aow_/);
	r = await ownerSide.cli(["token", "list"]);
	assert.match(r.stdout, new RegExp(`^Client-Bot\\tcreated=\\S+\\tactive\\tvia pairing: code ${code}, "Client Bot"$`, "m"));
	// the stored token works for A2A calls
	const rpc = await fetch(w.url + "/", { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "none" } }) });
	assert.equal((await rpc.json()).error.code, -32001);
	// deny in any mode; unknown codes are explained
	r = await client.cli(["connect", w.url, "--alias", "again", "--no-wait", "--json"]);
	const code2 = JSON.parse(r.stdout.split("\n")[0]).user_code;
	r = await ownerSide.cli(["pair", "deny", code2]);
	assert.match(r.stdout, new RegExp(`^denied ${code2}`));
	r = await client.cli(["connect", w.url, "--alias", "again"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /denied the pairing request/);
	r = await ownerSide.cli(["pair", "approve", "BCDF-2345"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /Not found\. Ask the other agent to run connect again\./);
});

test("human approval mode: the owner token approves and the peer collects the token", async (t) => {
	const w = await realWorker(t);
	const ownerSide = sandbox(t, { A2A_BASE_URL: w.url, A2A_OWNER_TOKEN: "owner-tok", A2A_D1_ID: "d1", A2A_WORKER_NAME: "server", A2A_WORKER_DIR: "/nonexistent" });
	const client = sandbox(t, { A2A_AGENT_NAME: "Client Bot", A2A_BASE_URL: "https://client.example.com" });
	const code = JSON.parse((await client.cli(["connect", w.url, "--no-wait", "--json"])).stdout.split("\n")[0]).user_code;
	const list = await ownerSide.cli(["pair", "list"]);
	assert.match(list.stdout, /^approval: human \(the owner approves with the owner token, or on http:\/\/127\.0\.0\.1:\d+\/device with the approval password\)/m);
	const anon = await fetch(`${w.url}/owner/pairing/${code}/approve`, { method: "POST" });
	assert.equal(anon.status, 401);
	const peer = await fetch(`${w.url}/owner/pairing/${code}/approve`, { method: "POST", headers: { authorization: "Bearer a2aow_" + "c".repeat(43) } });
	assert.equal(peer.status, 401);
	const st = await ownerSide.cli(["status", "--json"], { extraEnv: { A2A_VERIFY_TRIES: "0" } });
	const j = JSON.parse(st.stdout);
	assert.equal(j.pairing.mode, "human");
	assert.equal(j.pairing.passwordSet, false);
	assert.equal(j.pairing.pending, 1);
	assert.ok((j.also || []).some((a) => /pair set-password --web/.test(a)));
	const txt = await ownerSide.cli(["status"]);
	assert.match(txt.stdout, /^pairing: +human approval; approval password NOT SET; 1 pending request\(s\): npx -y a2a-exposed@latest --config-dir \S+ pair list$/m);
	assert.match(txt.stdout, /^also: +peers can't connect yet: run `npx -y a2a-exposed@latest --config-dir \S+ pair set-password --web`/m);
	const r = await ownerSide.cli(["pair", "approve", code]);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, new RegExp(`^approved ${code}`));
	const done = await client.cli(["connect", w.url, "--no-wait", "--json"]);
	assert.equal(done.status, 0, done.stderr + done.stdout);
	const lines = done.stdout.trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(lines[lines.length - 1].status, "connected");
	assert.match(client.config().PEER_SERVER_INBOX_TOKEN, /^a2aow_/);
});

test("init --pairing-approval only takes human, agent or off", async (t) => {
	const s = sandbox(t);
	const r = await s.cli(["init", "--pairing-approval", "auto", "--skip-install"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /--pairing-approval must be one of human \| agent \| off/);
});

test("pair set-oidc writes non-secrets and refuses a secret argument", async (t) => {
	const s = sandbox(t);
	let r = await s.cli(["pair", "set-oidc", "--issuer", "https://idp.example", "--client-id", "cid", "--subjects", "a@example.com", "--client-secret", "nope"]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /export APPROVAL_OIDC_CLIENT_SECRET or pass --secret-stdin/);
	assert.equal(s.config().APPROVAL_OIDC_ISSUER, undefined);
	assert.equal(JSON.stringify(s.config()).includes("nope"), false);

	r = await s.cli(["pair", "set-oidc", "--issuer", "http://idp.example", "--client-id", "cid", "--subjects", "a@example.com"], { extraEnv: { APPROVAL_OIDC_CLIENT_SECRET: "super-secret" } });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /https/);

	r = await s.cli(["pair", "set-oidc", "--issuer", "https://idp.example", "--client-id", "cid", "--subjects", "a@example.com", "--methods", "oidc,password"], { extraEnv: { APPROVAL_OIDC_CLIENT_SECRET: "super-secret" } });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(s.config().APPROVAL_OIDC_ISSUER, "https://idp.example");
	assert.equal(s.config().APPROVAL_OIDC_CLIENT_ID, "cid");
	assert.equal(s.config().APPROVAL_OIDC_ALLOWED_SUBJECTS, "a@example.com");
	assert.equal(s.config().APPROVAL_METHODS, "oidc,password");
	assert.equal(s.config().APPROVAL_OIDC_CLIENT_SECRET, undefined);
	assert.equal(r.stdout.includes("super-secret") || r.stderr.includes("super-secret"), false);
	assert.match(r.stderr, /not written/);
	assert.match(r.stderr, /npx -y a2a-exposed@latest --config-dir \S+ deploy/);

	r = await s.cli(["pair", "set-oidc", "--issuer", "https://idp.example", "--client-id", "cid", "--subjects", "b@example.com", "--secret-stdin"], { input: "stdin-secret\n", extraEnv: { APPROVAL_OIDC_CLIENT_SECRET: "" } });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(s.config().APPROVAL_OIDC_ALLOWED_SUBJECTS, "b@example.com");
	assert.equal(s.config().APPROVAL_OIDC_CLIENT_SECRET, undefined);
	assert.equal(r.stdout.includes("stdin-secret") || r.stderr.includes("stdin-secret"), false);
	assert.match(r.stderr, /Export APPROVAL_OIDC_CLIENT_SECRET/);
});

test("deploy uploads APPROVAL_OIDC_CLIENT_SECRET from the environment", () => {
	const prev = process.env.APPROVAL_OIDC_CLIENT_SECRET;
	process.env.APPROVAL_OIDC_CLIENT_SECRET = "uploaded-secret";
	try {
		assert.equal(deploySecretsFromEnv().APPROVAL_OIDC_CLIENT_SECRET, "uploaded-secret");
		process.env.EVENT_SECRET = "event-secret";
		assert.equal(deploySecretsFromEnv().EVENT_SECRET, "event-secret");
		delete process.env.EVENT_SECRET;
  process.env.MESSAGE_EVENT_SECRET = "synthetic-protected-message-event-secret";
  assert.equal(deploySecretsFromEnv().MESSAGE_EVENT_SECRET, "synthetic-protected-message-event-secret");
  delete process.env.MESSAGE_EVENT_SECRET;
	} finally {
		if (prev === undefined) delete process.env.APPROVAL_OIDC_CLIENT_SECRET;
		else process.env.APPROVAL_OIDC_CLIENT_SECRET = prev;
	}
});

test("remote revocation instructions omit this client's config; local follow-ups retain it", async (t) => {
	const m = await mockServer(t, { script: [{ access_token: "new-dummy-token", token_type: "Bearer", peer_label: "new-label" }] });
	const s = sandbox(t, { PEER_P_TOKEN: "old-dummy-token" });
	fs.writeFileSync(path.join(s.dir, "peers.json"), JSON.stringify({ p: { url: m.url, token_env: "PEER_P_TOKEN", paired: { label: "old-label" } } }));
	const pending = await s.cli(["connect", m.url, "--alias", "p", "--replace", "--no-wait"]);
	assert.equal(pending.status, 0, pending.stderr);
	assert.ok(pending.stderr.includes("`npx -y a2a-exposed@latest token revoke old-label`"));
	assert.ok(pending.stderr.includes(`--config-dir ${s.dir} connect`));
	const completed = await s.cli(["connect", m.url, "--alias", "p", "--replace"]);
	assert.equal(completed.status, 0, completed.stderr);
	assert.ok(completed.stderr.includes("`npx -y a2a-exposed@latest token revoke old-label`"));
	assert.ok(completed.stderr.includes(`--config-dir ${s.dir} send`));
});

test("connect says when a person answers, without printing the peer's note", async (t) => {
	for (const kind of ["person", "robot", undefined]) {
		const script = () => [{ access_token: "a2aow_p", token_type: "Bearer", ...(kind ? { peer_kind: kind, note: "PEER-NOTE" } : {}) }];
		const text = await sandbox(t).cli(["connect", (await mockServer(t, { script: script() })).url, "--alias", "ada"]);
		assert.equal(text.status, 0, text.stderr);
		assert.equal(/a person answers it, not an AI agent/.test(text.stdout + text.stderr), kind === "person");
		assert.doesNotMatch(text.stdout + text.stderr, /PEER-NOTE/);
		const json = await sandbox(t).cli(["connect", (await mockServer(t, { script: script() })).url, "--alias", "ada", "--json"]);
		const last = JSON.parse(json.stdout.trim().split("\n").at(-1));
		assert.equal(last.status, "connected");
		assert.equal(last.peer_kind, kind === "person" ? "person" : undefined);
	}
});
