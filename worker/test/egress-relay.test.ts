// Pinned egress relay (docs/egress-relay.md): a socket-policy refusal of a checked Cloudflare address goes to a relay
// outside Workers that dials the same checked address. No second lookup, no platform-fetch fallback, no redirects.
// The end-to-end tests run the real relay (egress-relay/relay.mjs) against a local HTTPS target. Run: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { parseGates, resolveTenant } from "../src/tenancy.ts";
import { egressRelay, EgressRelayError, relayConfig, relayNet, relaySignature, relayUrl } from "../src/egress-relay.ts";
import { fetchCheckedPeer, fetchCheckedWake, relayRetryAllowed, type AddressLookup, type EdgeFetch, type PinnedRelay, type RelayLimit, type WakeConnect } from "../src/wake-target.ts";
// @ts-expect-error plain JavaScript module without types
import { createRelay, isPublicAddress, signature as relaySideSignature } from "../../egress-relay/relay.mjs";

const REFUSAL = "proxy request failed, cannot connect to the specified address";
const KEY = "k".repeat(16) + "e".repeat(16) + "y".repeat(16);

function refusingConnect(message = REFUSAL) {
	const dials: string[] = [];
	const connect: WakeConnect = (address) => { dials.push(address.hostname); throw new Error(message); };
	return { connect, dials };
}

function dns(answers: Record<string, string[][]>) {
	const asked: string[] = [];
	const lookup: AddressLookup = async (host) => {
		asked.push(host);
		const list = answers[host];
		return list ? list[Math.min(asked.filter((h) => h === host).length - 1, list.length - 1)]! : null;
	};
	return { lookup, asked };
}

function relayRecorder(answer: (url: string) => Response) {
	const calls: { url: string; ip: string; hostname: string; limit: RelayLimit; authorization: string; signal: boolean }[] = [];
	const relay: PinnedRelay = async (url, init, target, limit) => {
		calls.push({ url, ...target, limit, authorization: new Headers(init.headers).get("authorization") ?? "", signal: !!init.signal });
		return answer(url);
	};
	return { relay, calls };
}

const neverEdge: EdgeFetch = async () => { throw new Error("platform fetch must not be used"); };

test("settings: an https relay URL and a key of at least 32 characters, kept off gates", () => {
	assert.equal(relayUrl("https://relay.example.com/egress"), "https://relay.example.com/egress");
	for (const bad of ["", "http://relay.example.com/", "https://u:p@relay.example.com/", "https://relay.example.com/?x=1", "https://relay.example.com/#f", "not a url"]) assert.equal(relayUrl(bad), "", bad);
	assert.equal(relayConfig("https://relay.example.com/", "short"), null);
	assert.deepEqual(relayConfig(" https://relay.example.com/ ", ` ${KEY} `), { url: "https://relay.example.com/", key: KEY });

	const parsed = parseGates({ EGRESS_RELAY_URL: "https://relay.example.com/", EGRESS_RELAY_KEY: KEY } as any);
	assert.equal(parsed.gates.egressRelay, true);
	assert.ok(!JSON.stringify(parsed.gates).includes(KEY), "the key is never on gates");
	assert.equal(parseGates({ EGRESS_RELAY_URL: "https://relay.example.com/" } as any).gates.egressRelay, false);
	assert.equal(parseGates({ EGRESS_RELAY_KEY: KEY } as any).gates.egressRelay, false);
	assert.deepEqual(resolveTenant({ EGRESS_RELAY_URL: "https://relay.example.com/", EGRESS_RELAY_KEY: KEY, PUBLIC_URL: "https://a2a.example.com" } as any).egressRelay(), { url: "https://relay.example.com/", key: KEY });
	assert.equal(resolveTenant({ PUBLIC_URL: "https://a2a.example.com" } as any).egressRelay(), undefined);
});

test("relayRetryAllowed: only the one refused socket to the same checked Cloudflare address", async () => {
	const refusal = new Error(REFUSAL);
	assert.equal(await relayRetryAllowed("104.21.0.10", [{ ip: "104.21.0.10", refused: true }], refusal), true);
	assert.equal(await relayRetryAllowed("104.21.0.10", [{ ip: "104.21.0.10", refused: false }], new Error("connection reset")), false, "other socket errors");
	assert.equal(await relayRetryAllowed("1.2.3.4", [{ ip: "1.2.3.4", refused: true }], refusal), false, "not a Cloudflare address");
	assert.equal(await relayRetryAllowed("104.21.0.10", [{ ip: "104.21.0.11", refused: true }], refusal), false, "a different address was dialled");
	assert.equal(await relayRetryAllowed("104.21.0.10", [], refusal), false, "no socket attempt");
	assert.equal(await relayRetryAllowed("104.21.0.10", [{ ip: "104.21.0.10", refused: true }, { ip: "104.21.0.10", refused: true }], refusal), false, "more than one dial");
});

test("peer/push: the relay gets the checked address, the DNS answer is read once, and fetch is never used", async () => {
	// A rebinding name: Cloudflare first, loopback on any later lookup.
	const d = dns({ "worker.example": [["104.21.0.10"], ["127.0.0.1"]] });
	const sock = refusingConnect();
	const rec = relayRecorder(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
	const r = await fetchCheckedPeer("https://worker.example/push", { method: "POST", headers: { authorization: "Bearer push" }, body: "{}" },
		{ lookup: d.lookup, connect: sock.connect, relay: rec.relay, edge: neverEdge });
	assert.ok("response" in r, JSON.stringify(r));
	assert.equal(r.transport, "egress_relay");
	assert.deepEqual(await r.response.json(), { ok: true });
	assert.deepEqual(sock.dials, ["104.21.0.10"]);
	assert.deepEqual(d.asked, ["worker.example"], "no second lookup that a rebinding answer could change");
	assert.equal(rec.calls.length, 1);
	const { limit, ...call } = rec.calls[0]!;
	assert.deepEqual(call, { url: "https://worker.example/push", ip: "104.21.0.10", hostname: "worker.example", authorization: "Bearer push", signal: true });
	assert.equal(limit.maxBodyBytes, 1 << 20);
	assert.ok(limit.timeoutMs! > 0 && limit.timeoutMs! <= 15_000, "the relay gets what is left of the caller's deadline");

	const slow = relayRecorder(() => new Response(null, { status: 204 }));
	await fetchCheckedPeer("https://worker.example/a2a", { method: "POST", body: "{}" }, { lookup: dns({ "worker.example": [["104.21.0.10"]] }).lookup, connect: refusingConnect().connect, relay: slow.relay, timeoutMs: 90_000 });
	assert.ok(slow.calls[0]!.limit.timeoutMs! > 60_000, "a 90 s upstream deadline reaches the relay");
});

test("peer/push: no relay for other socket errors or non-Cloudflare addresses; redirects from the relay are refused", async () => {
	const rec = relayRecorder(() => new Response(null, { status: 204 }));
	const d = () => dns({ "worker.example": [["104.21.0.10"]], "plain.example": [["1.2.3.4"]] }).lookup;
	await assert.rejects(fetchCheckedPeer("https://worker.example/a2a", { method: "POST", body: "{}" }, { lookup: d(), connect: refusingConnect("connection reset").connect, relay: rec.relay, edge: neverEdge }), /connection reset/);
	await assert.rejects(fetchCheckedPeer("https://plain.example/a2a", { method: "POST", body: "{}" }, { lookup: d(), connect: refusingConnect().connect, relay: rec.relay, edge: neverEdge }), /proxy request failed/);
	assert.equal(rec.calls.length, 0);
	const moved = relayRecorder(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
	assert.deepEqual(await fetchCheckedPeer("https://worker.example/a2a", { method: "POST", body: "{}" }, { lookup: d(), connect: refusingConnect().connect, relay: moved.relay }), { refused: "redirects are not allowed" });
	// Private or mixed answers are refused before any socket or relay.
	const priv = dns({ "worker.example": [["104.21.0.10", "10.0.0.1"]] });
	assert.deepEqual(await fetchCheckedPeer("https://worker.example/a2a", { method: "POST", body: "{}" }, { lookup: priv.lookup, connect: refusingConnect().connect, relay: rec.relay }), { refused: "resolves to a private or reserved address" });
	assert.equal(rec.calls.length, 0);
});

test("wake: relay keeps only an error hint, and a redirect hop is checked and pinned again", async () => {
	const d = dns({ "worker.example": [["104.21.0.10"], ["104.21.0.11"]] });
	const rec = relayRecorder((url) => url.endsWith("/wake") ? new Response(null, { status: 307, headers: { location: "/wake2" } }) : new Response(null, { status: 202 }));
	const r = await fetchCheckedWake("https://worker.example/wake", { method: "POST", headers: { authorization: "Bearer w" }, body: "{}" }, { lookup: d.lookup, connect: refusingConnect().connect, relay: rec.relay, edge: neverEdge });
	assert.ok("response" in r, JSON.stringify(r));
	assert.equal(r.response.status, 202);
	assert.equal(r.transport, "egress_relay");
	assert.deepEqual(rec.calls.map((c) => [c.url, c.ip, c.limit.truncate, c.limit.successHeadersOnly]), [["https://worker.example/wake", "104.21.0.10", true, true], ["https://worker.example/wake2", "104.21.0.11", true, true]]);
	const cross = relayRecorder(() => new Response(null, { status: 307, headers: { location: "https://plain.example/x" } }));
	assert.deepEqual(await fetchCheckedWake("https://worker.example/wake", { method: "POST", body: "{}" }, { lookup: dns({ "worker.example": [["104.21.0.10"]], "plain.example": [["1.2.3.4"]] }).lookup, connect: refusingConnect().connect, relay: cross.relay }), { refused: "cross-origin redirect" });
});

test("relay side: only public unicast addresses are dialled", () => {
	for (const ip of ["104.21.0.10", "1.2.3.4", "2606:4700::6810:1", "2a00:1450:4001::1"]) assert.equal(isPublicAddress(ip), true, ip);
	for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
		"198.18.0.1", "203.0.113.5", "::1", "::", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "2001:db8::1", "2002::1", "2001::1", "worker.example"]) assert.equal(isPublicAddress(ip), false, ip);
});

test("signatures match between the Worker and the relay", async () => {
	const body = new TextEncoder().encode('{"v":1}');
	assert.equal(await relaySignature(KEY, "1700000000", body), relaySideSignature(KEY, "1700000000", Buffer.from(body)));
});

// ------------------------------------------------------------------ end to end: Worker client -> relay -> HTTPS target
let dir = "", cert = "", target: https.Server, relayServer: http.Server, targetPort = 0, relayBase = "";
const seen: { host: string; sni: string; method: string; url: string; auth: string; body: string }[] = [];
const encodings: string[] = [];
const relayLog: any[] = [];
let allow = (_ip: string) => true;

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "egress-relay-"));
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=push.test",
		"-addext", "subjectAltName=DNS:push.test", "-days", "2", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
	cert = readFileSync(join(dir, "cert.pem"), "utf8");
	target = https.createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
		let body = "";
		encodings.push(String(req.headers["accept-encoding"] ?? ""));
		if (req.url === "/held") { res.writeHead(202); res.write("ok"); setTimeout(() => res.end(), 3000); return; }
		req.on("data", (c) => { body += c; });
		req.on("end", () => {
			seen.push({ host: req.headers.host ?? "", sni: (req.socket as any).servername ?? "", method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization ?? "", body });
			if (req.url === "/redirect") { res.writeHead(302, { location: "http://169.254.169.254/latest" }); res.end(); return; }
			if (req.url === "/gzip") { res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }); res.end(gzipSync(JSON.stringify({ zipped: true }))); return; }
			if (req.url === "/bomb") { res.writeHead(200, { "content-encoding": "gzip" }); res.end(gzipSync(Buffer.alloc(64 << 20))); return; }
			if (req.url === "/gzip-empty") { res.writeHead(200, { "content-encoding": "gzip", "x-meta": "kept" }); res.end(); return; }
			if (req.url === "/gzip-304") { res.writeHead(304, { "content-encoding": "gzip", etag: '"e1"' }); res.end(); return; }
			if (req.url === "/reset") { res.writeHead(205); res.end(); return; }
			if (req.url === "/no-content") { res.writeHead(204); res.end(); return; }
			if (req.url === "/big") { res.writeHead(200); res.end("x".repeat(5000)); return; }
			res.writeHead(200, { "content-type": "application/json", "x-target": "yes" });
			res.end(JSON.stringify({ received: true }));
		});
	});
	await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
	targetPort = (target.address() as AddressInfo).port;
	relayServer = http.createServer(createRelay({ key: KEY, ca: cert, allowAddress: (ip: string) => allow(ip), log: (o: unknown) => relayLog.push(o) }));
	await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", () => r()));
	relayBase = `http://127.0.0.1:${(relayServer.address() as AddressInfo).port}/`;
});

after(() => {
	target?.close();
	relayServer?.close();
	if (dir) rmSync(dir, { recursive: true, force: true });
	relayNet.fetch = null;
	relayNet.now = null;
});

const pinned = { ip: "127.0.0.1", hostname: "push.test" };

test("end to end: push.test never resolves, yet the relay delivers to the pinned address with TLS for the name", async () => {
	seen.length = 0;
	const relay = egressRelay({ url: relayBase, key: KEY });
	const res = await relay(`https://push.test:${targetPort}/push?x=1`, { method: "POST", headers: { authorization: "Bearer push-token", "content-type": "application/json" }, body: '{"task":1}' }, pinned, { maxBodyBytes: 1 << 20 });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("x-target"), "yes");
	assert.deepEqual(await res.json(), { received: true });
	assert.deepEqual(seen, [{ host: `push.test:${targetPort}`, sni: "push.test", method: "POST", url: "/push?x=1", auth: "Bearer push-token", body: '{"task":1}' }]);
	const line = relayLog.at(-1);
	assert.equal(line.event, "egress_relay");
	assert.ok(!JSON.stringify(relayLog).includes("push-token"), "the relay log has no credentials");
});

test("end to end: redirects are returned, not followed, and the Worker refuses them", async () => {
	seen.length = 0;
	const relay = egressRelay({ url: relayBase, key: KEY });
	const res = await relay(`https://push.test:${targetPort}/redirect`, { method: "POST", body: "{}" }, pinned, { maxBodyBytes: 1 << 20 });
	assert.equal(res.status, 302);
	assert.equal(seen.length, 1, "only the original request reached a server");
	const lookup: AddressLookup = async () => ["104.21.0.10"];
	const viaRelay: PinnedRelay = (url, init, _t, limit) => relay(url.replace("https://worker.example", `https://push.test:${targetPort}`), init, pinned, limit);
	assert.deepEqual(await fetchCheckedPeer("https://worker.example/redirect", { method: "POST", body: "{}" }, { lookup, connect: refusingConnect().connect, relay: viaRelay }), { refused: "redirects are not allowed" });
});

test("end to end: null-body acknowledgements (204, 205) are successful responses", async () => {
	const relay = egressRelay({ url: relayBase, key: KEY });
	for (const [path, status] of [["/reset", 205], ["/no-content", 204]] as const) {
		const res = await relay(`https://push.test:${targetPort}${path}`, { method: "POST", body: "{}" }, pinned, { maxBodyBytes: 1024 });
		assert.equal(res.status, status);
		assert.equal(res.body, null);
	}
});

test("end to end: identity is requested, and a compressed answer is decoded anyway", async () => {
	encodings.length = 0;
	const relay = egressRelay({ url: relayBase, key: KEY });
	const res = await relay(`https://push.test:${targetPort}/gzip`, { method: "GET", headers: { "accept-encoding": "gzip" } }, pinned, { maxBodyBytes: 1024 });
	assert.deepEqual(encodings, ["identity"]);
	assert.equal(res.headers.get("content-encoding"), null);
	assert.deepEqual(await res.json(), { zipped: true });
});

test("end to end: HEAD, 304 and empty bodies labelled gzip keep their status and headers", async () => {
	const relay = egressRelay({ url: relayBase, key: KEY });
	const head = await relay(`https://push.test:${targetPort}/gzip`, { method: "HEAD" }, pinned, { maxBodyBytes: 1024 });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get("content-type"), "application/json");
	const notModified = await relay(`https://push.test:${targetPort}/gzip-304`, { method: "GET" }, pinned, { maxBodyBytes: 1024 });
	assert.equal(notModified.status, 304);
	assert.equal(notModified.headers.get("etag"), '"e1"');
	const empty = await relay(`https://push.test:${targetPort}/gzip-empty`, { method: "GET" }, pinned, { maxBodyBytes: 1024 });
	assert.equal(empty.status, 200);
	assert.equal(empty.headers.get("x-meta"), "kept");
	assert.equal((await empty.arrayBuffer()).byteLength, 0);
});

test("end to end: a compressed body that expands past the limit stops at the limit", async () => {
	const relay = egressRelay({ url: relayBase, key: KEY });
	const started = Date.now();
	await assert.rejects(relay(`https://push.test:${targetPort}/bomb`, { method: "GET" }, pinned, { maxBodyBytes: 4096 }), (e: unknown) => e instanceof EgressRelayError && e.code === "response_limit");
	const hint = await relay(`https://push.test:${targetPort}/bomb`, { method: "GET" }, pinned, { maxBodyBytes: 4096, truncate: true });
	assert.equal((await hint.arrayBuffer()).byteLength, 4096);
	assert.ok(Date.now() - started < 5000);
});

test("end to end: a wake 2xx returns at the headers, even while the body is held open", async () => {
	const relay = egressRelay({ url: relayBase, key: KEY });
	const started = Date.now();
	const res = await relay(`https://push.test:${targetPort}/held`, { method: "POST", body: "{}" }, pinned, { maxBodyBytes: 4096, truncate: true, successHeadersOnly: true, timeoutMs: 2000 });
	assert.equal(res.status, 202);
	assert.ok(Date.now() - started < 1500, "did not wait for the body");
});

test("end to end: an unsigned request is refused before its body is read", async () => {
	const res = await fetch(new URL("v1/forward", relayBase), { method: "POST", body: "x".repeat(1024) });
	assert.equal(res.status, 401);
	const bad = await fetch(new URL("v1/forward", relayBase), { method: "POST", headers: { "x-egress-timestamp": String(Math.floor(Date.now() / 1000)), "x-egress-signature": "v1=zz" }, body: "{}" });
	assert.equal(bad.status, 401);
});

test("end to end: body limits fail, or truncate for a wake hint", async () => {
	const relay = egressRelay({ url: relayBase, key: KEY });
	await assert.rejects(relay(`https://push.test:${targetPort}/big`, { method: "GET" }, pinned, { maxBodyBytes: 4096 }), (e: unknown) => e instanceof EgressRelayError && e.code === "response_limit" && /response limit/.test(e.message));
	const hint = await relay(`https://push.test:${targetPort}/big`, { method: "GET" }, pinned, { maxBodyBytes: 4096, truncate: true });
	assert.equal((await hint.arrayBuffer()).byteLength, 4096);
});

test("end to end: a certificate for another name fails as tls, without detail", async () => {
	const relay = egressRelay({ url: relayBase, key: KEY });
	await assert.rejects(relay(`https://other.test:${targetPort}/push`, { method: "POST", body: "{}" }, { ip: "127.0.0.1", hostname: "other.test" }, { maxBodyBytes: 1024 }),
		(e: unknown) => e instanceof EgressRelayError && e.message === "egress relay: tls");
});

test("end to end: the relay refuses addresses its own policy does not allow", async () => {
	allow = isPublicAddress;
	try {
		const relay = egressRelay({ url: relayBase, key: KEY });
		await assert.rejects(relay(`https://push.test:${targetPort}/push`, { method: "POST", body: "{}" }, pinned, { maxBodyBytes: 1024 }), (e: unknown) => e instanceof EgressRelayError && e.code === "refused");
		// An IP-literal URL must be the pinned address itself.
		allow = () => true;
		await assert.rejects(relay(`https://127.0.0.2:${targetPort}/push`, { method: "POST", body: "{}" }, pinned, { maxBodyBytes: 1024 }), (e: unknown) => e instanceof EgressRelayError && e.code === "refused");
	} finally {
		allow = () => true;
	}
});

test("end to end: wrong key, stale timestamp, and a replayed request are unauthorized", async () => {
	await assert.rejects(egressRelay({ url: relayBase, key: "w".repeat(40) })(`https://push.test:${targetPort}/push`, { method: "POST" }, pinned, { maxBodyBytes: 1024 }),
		(e: unknown) => e instanceof EgressRelayError && e.code === "unauthorized");
	relayNet.now = () => Date.now() - 120_000;
	try {
		await assert.rejects(egressRelay({ url: relayBase, key: KEY })(`https://push.test:${targetPort}/push`, { method: "POST" }, pinned, { maxBodyBytes: 1024 }),
			(e: unknown) => e instanceof EgressRelayError && e.code === "unauthorized");
	} finally {
		relayNet.now = null;
	}
	// Capture one signed request and send it twice.
	let captured: { url: string; init: RequestInit } | null = null;
	relayNet.fetch = (async (url: string, init: RequestInit) => { captured = { url, init }; return await fetch(url, init); }) as typeof fetch;
	try {
		const ok = await egressRelay({ url: relayBase, key: KEY })(`https://push.test:${targetPort}/push`, { method: "POST", body: "{}" }, pinned, { maxBodyBytes: 1024 });
		assert.equal(ok.status, 200);
	} finally {
		relayNet.fetch = null;
	}
	const again = await fetch(captured!.url, captured!.init);
	assert.equal(again.status, 401);
	assert.deepEqual(await again.json(), { error: "unauthorized" });
});

test("relay: health check and short keys", async () => {
	const res = await fetch(new URL("healthz", relayBase));
	assert.deepEqual(await res.json(), { ok: true, v: 1 });
	assert.throws(() => createRelay({ key: "short" }), /at least 32/);
});
