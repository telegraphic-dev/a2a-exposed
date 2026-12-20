#!/usr/bin/env node
// Pinned egress relay for a2a-exposed Workers (docs/egress-relay.md).
//
// Workers sockets cannot open Cloudflare addresses, and the platform fetch() resolves a name again, so a DNS answer
// that changes after the Worker's check could move the request (DNS rebinding). This relay runs outside Workers.
// The Worker signs each request and names the URL and the public address it already checked. The relay connects to
// exactly that address, with TLS SNI, certificate verification and Host for the URL's hostname. It never resolves
// the name, never follows a redirect, refuses non-public addresses itself, and returns only scrubbed error codes.
//
// Node 22 or later, no dependencies. Run: EGRESS_RELAY_KEY=... node egress-relay/relay.mjs
import http from "node:http";
import zlib from "node:zlib";
import https from "node:https";
import net from "node:net";
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

export const RELAY_VERSION = 1;
/** Seconds a signed request stays valid either side of the relay's clock. */
export const MAX_SKEW_S = 60;
/** Signed relay request (JSON envelope with a base64 body). */
export const MAX_REQUEST_BYTES = 12 << 20;
/** Upper bound for the envelope's maxBodyBytes (the Worker's largest checked response cap). */
export const MAX_RESPONSE_BYTES = 8 << 20;
/** The longest caller deadline in the Worker is the hosted upstream call (90 s). */
export const MAX_TIMEOUT_MS = 120_000;
/** Smallest accepted key: 32 bytes of entropy written as 64 hex characters or 43+ base64url characters. */
export const MIN_KEY_LENGTH = 32;

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer",
	"transfer-encoding", "upgrade", "host", "content-length"]);

const RESERVED_V4 = [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
	["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
	["203.0.113.0", 24], ["224.0.0.0", 3]];
// Only global unicast (2000::/3) is public; these parts of it are not routable to a real host.
const RESERVED_V6 = [["2001::", 32], ["2001:2::", 48], ["2001:10::", 28], ["2001:20::", 28], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]];
const reserved = new net.BlockList();
for (const [a, p] of RESERVED_V4) reserved.addSubnet(a, p, "ipv4");
for (const [a, p] of RESERVED_V6) reserved.addSubnet(a, p, "ipv6");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

/** True for a public unicast IPv4 or IPv6 address. Anything else, including a name, is false. */
export function isPublicAddress(ip) {
	const family = net.isIP(ip);
	if (family === 4) return !reserved.check(ip, "ipv4");
	if (family === 6) return globalV6.check(ip, "ipv6") && !reserved.check(ip, "ipv6");
	return false;
}

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** `v1=` + hex HMAC-SHA256 over "<timestamp>\n<sha256 hex of the body>". The Worker signs the same string. */
export function signature(key, timestamp, body) {
	return "v1=" + createHmac("sha256", key).update(`${timestamp}\n${sha256Hex(body)}`).digest("hex");
}

class RelayError extends Error {
	constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function readBody(req, max) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (c) => {
			size += c.byteLength;
			if (size > max) { reject(new RelayError(413, "request_limit")); req.destroy(); return; }
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", () => reject(new RelayError(400, "bad_request")));
	});
}

function parseEnvelope(raw) {
	let e;
	try { e = JSON.parse(raw.toString("utf8")); } catch { throw new RelayError(400, "bad_request"); }
	if (!e || typeof e !== "object" || e.v !== RELAY_VERSION) throw new RelayError(400, "bad_request");
	// A per-request nonce keeps two identical requests in the same second from sharing a signature.
	if (typeof e.nonce !== "string" || !/^[0-9a-f]{16,64}$/.test(e.nonce)) throw new RelayError(400, "bad_request");
	let url;
	try { url = new URL(e.url); } catch { throw new RelayError(400, "refused"); }
	if (url.protocol !== "https:" || url.username || url.password) throw new RelayError(400, "refused");
	if (typeof e.ip !== "string" || !net.isIP(e.ip)) throw new RelayError(400, "refused");
	const method = typeof e.method === "string" && /^[A-Z]{1,16}$/.test(e.method) ? e.method : null;
	if (!method || method === "CONNECT" || method === "TRACE") throw new RelayError(400, "bad_request");
	if (!Array.isArray(e.headers) || e.headers.length > 100) throw new RelayError(400, "bad_request");
	const headers = [];
	for (const h of e.headers) {
		if (!Array.isArray(h) || h.length !== 2 || typeof h[0] !== "string" || typeof h[1] !== "string") throw new RelayError(400, "bad_request");
		const name = h[0].toLowerCase();
		if (HOP_BY_HOP.has(name)) continue;
		try { http.validateHeaderName(name); http.validateHeaderValue(name, h[1]); } catch { throw new RelayError(400, "bad_request"); }
		headers.push([name, h[1]]);
	}
	if (e.body != null && typeof e.body !== "string") throw new RelayError(400, "bad_request");
	const body = e.body ? Buffer.from(e.body, "base64") : null;
	const timeoutMs = Number.isSafeInteger(e.timeoutMs) && e.timeoutMs > 0 ? Math.min(e.timeoutMs, MAX_TIMEOUT_MS) : 15_000;
	const maxBodyBytes = Number.isSafeInteger(e.maxBodyBytes) && e.maxBodyBytes >= 0 ? Math.min(e.maxBodyBytes, MAX_RESPONSE_BYTES) : 1 << 20;
	return { url, ip: e.ip, method, headers, body, timeoutMs, maxBodyBytes, truncate: e.truncate === true, successHeadersOnly: e.successHeadersOnly === true };
}

const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|ERR_CERT)/;

/** One HTTPS request to `ip`. SNI, certificate name and Host are the URL's hostname; the name is never resolved. */
function forward(env, opts) {
	const { url, ip, method, headers, body, timeoutMs, maxBodyBytes, truncate, successHeadersOnly } = opts;
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const literal = net.isIP(hostname) !== 0;
	if (literal && hostname !== ip) return Promise.reject(new RelayError(400, "refused"));
	const family = net.isIP(ip);
	return new Promise((resolve, reject) => {
		let settled = false;
		let decoding = null;
		// Settling early (limit, truncation, timeout) also stops a decoder, so a small compressed body cannot keep it expanding.
		const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); decoding?.destroy(); fn(v); } };
		const out = https.request({
			host: hostname,
			port: url.port ? Number(url.port) : 443,
			path: url.pathname + url.search,
			method,
			// Identity encoding: the Worker hands the bytes on as-is. A target that compresses anyway is decoded below.
			headers: Object.fromEntries([...headers.filter(([n]) => n !== "accept-encoding"), ["accept-encoding", "identity"], ["host", url.host],
				...(body ? [["content-length", String(body.byteLength)]] : [])]),
			agent: false,
			...(literal ? {} : { servername: hostname }),
			// The checked address, never a fresh DNS answer.
			lookup: (_name, options, cb) => options?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family),
			rejectUnauthorized: true,
			...(env.ca ? { ca: env.ca } : {}),
		}, (res) => {
			const chunks = [];
			let size = 0;
			const encoding = String(res.headers["content-encoding"] || "identity").trim().toLowerCase();
			const finish = () => {
				const pairs = [];
				for (let i = 0; i < res.rawHeaders.length; i += 2) {
					const name = res.rawHeaders[i].toLowerCase();
					if (!HOP_BY_HOP.has(name) && name !== "content-encoding") pairs.push([name, res.rawHeaders[i + 1]]);
				}
				done(resolve, { status: res.statusCode, headers: pairs, body: Buffer.concat(chunks) });
			};
			// A wake only needs to know a 2xx arrived: answer at the headers, like the Worker's own pinned path.
			if (successHeadersOnly && res.statusCode >= 200 && res.statusCode < 300) { finish(); out.destroy(); return; }
			// HEAD and bodyless statuses can carry Content-Encoding with no body: nothing to decode.
			const bodyless = method === "HEAD" || res.statusCode === 204 || res.statusCode === 304 || res.statusCode < 200;
			const decoder = bodyless ? null : encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip() : encoding === "deflate" ? zlib.createInflate()
				: encoding === "br" ? zlib.createBrotliDecompress() : encoding === "identity" ? null : undefined;
			if (decoder === undefined) { out.destroy(); done(reject, new RelayError(502, "transport")); return; }
			decoding = decoder;
			const stream = decoder ? res.pipe(decoder) : res;
			let rawBytes = 0;
			if (decoder) res.on("data", (c) => { rawBytes += c.byteLength; });
			// An empty body labelled as compressed is an empty body, not a decoding failure.
			if (decoder) decoder.on("error", () => { if (rawBytes === 0) { finish(); return; } out.destroy(); done(reject, new RelayError(502, "transport")); });
			stream.on("data", (c) => {
				if (settled) return;
				if (size + c.byteLength > maxBodyBytes) {
					if (truncate) { chunks.push(c.subarray(0, maxBodyBytes - size)); size = maxBodyBytes; finish(); }
					else done(reject, new RelayError(502, "response_limit"));
					out.destroy();
					return;
				}
				size += c.byteLength;
				chunks.push(c);
			});
			stream.on("end", finish);
			res.on("error", () => done(reject, new RelayError(502, "transport")));
		});
		const timer = setTimeout(() => { out.destroy(); done(reject, new RelayError(504, "timeout")); }, timeoutMs);
		out.on("error", (err) => done(reject, new RelayError(502, TLS_CODE.test(String(err?.code || "")) ? "tls" : "connect")));
		out.end(body ?? undefined);
	});
}

/**
 * Request handler. `key` is the shared HMAC key. Test seams: `allowAddress` (default: public addresses only),
 * `ca` (extra trusted roots), `now` (milliseconds), `log` (one scrubbed JSON object per request).
 */
export function createRelay({ key, allowAddress = isPublicAddress, ca, now = Date.now, log = (o) => console.log(JSON.stringify(o)) }) {
	if (typeof key !== "string" || key.length < MIN_KEY_LENGTH) throw new Error(`EGRESS_RELAY_KEY must be at least ${MIN_KEY_LENGTH} characters`);
	const seen = new Map();
	const remember = (sig, t) => {
		for (const [s, exp] of seen) if (exp < t) seen.delete(s);
		seen.set(sig, t + 2 * MAX_SKEW_S * 1000);
	};
	return async (req, res) => {
		const started = now();
		const reply = (status, payload) => {
			const text = JSON.stringify(payload);
			res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
			res.end(text);
		};
		let host = "";
		try {
			if (req.method === "GET" && req.url === "/healthz") return reply(200, { ok: true, v: RELAY_VERSION });
			if (req.method !== "POST" || req.url !== "/v1/forward") throw new RelayError(404, "not_found");
			// Cheap header checks before the body is read, so an unsigned upload is refused without buffering it.
			const ts = String(req.headers["x-egress-timestamp"] || "");
			const sig = String(req.headers["x-egress-signature"] || "");
			if (!/^\d{1,12}$/.test(ts) || Math.abs(now() / 1000 - Number(ts)) > MAX_SKEW_S || !/^v1=[0-9a-f]{64}$/.test(sig)) {
				req.resume();
				throw new RelayError(401, "unauthorized");
			}
			const declared = Number(req.headers["content-length"]);
			if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) { req.resume(); throw new RelayError(413, "request_limit"); }
			const raw = await readBody(req, MAX_REQUEST_BYTES);
			const want = Buffer.from(signature(key, ts, raw));
			const got = Buffer.from(sig);
			if (got.length !== want.length || !timingSafeEqual(got, want)) throw new RelayError(401, "unauthorized");
			if (seen.has(sig)) throw new RelayError(401, "unauthorized");
			remember(sig, now());
			const envelope = parseEnvelope(raw);
			host = envelope.url.host;
			if (!allowAddress(envelope.ip)) throw new RelayError(400, "refused");
			const r = await forward({ ca }, envelope);
			log({ ts: new Date(now()).toISOString(), event: "egress_relay", host, status: r.status, ms: now() - started });
			return reply(200, { v: RELAY_VERSION, status: r.status, headers: r.headers, body: r.body.toString("base64") });
		} catch (e) {
			const err = e instanceof RelayError ? e : new RelayError(500, "internal");
			log({ ts: new Date(now()).toISOString(), event: "egress_relay_failed", ...(host ? { host } : {}), error: err.code, ms: now() - started });
			if (!res.headersSent) reply(err.status, { error: err.code });
		}
	};
}

/** Listen on PORT (default 8080) and HOST (default 0.0.0.0). Put HTTPS in front: the Worker accepts only an https relay URL. */
export function main(env = process.env) {
	const handler = createRelay({ key: (env.EGRESS_RELAY_KEY || "").trim() });
	const server = http.createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, handler);
	const port = Number(env.PORT || 8080);
	server.listen(port, env.HOST || "0.0.0.0", () => console.log(JSON.stringify({ event: "egress_relay_listening", port })));
	return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
