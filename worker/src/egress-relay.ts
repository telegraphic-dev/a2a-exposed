// Client for the pinned egress relay (egress-relay/relay.mjs, docs/egress-relay.md).
//
// Workers sockets refuse Cloudflare addresses. Without a relay, the only way to reach such a host is the platform
// fetch(), which resolves the name again (EGRESS_CLOUDFLARE_EDGE=1, an accepted DNS-rebinding gap). With
// EGRESS_RELAY_URL and EGRESS_RELAY_KEY set, that request goes to an operator-run relay outside Workers instead. The
// Worker names the address it already checked; the relay connects only to that address, with TLS for the URL's
// hostname, and follows no redirect. There is no unpinned fallback.
import type { PinnedRelay } from "./wake-target.ts";

export const RELAY_VERSION = 1;
/** Shortest accepted EGRESS_RELAY_KEY. */
export const MIN_RELAY_KEY_LENGTH = 32;

export type EgressRelayConfig = { url: string; key: string };

/** The relay endpoint, or "" when the value is not an https URL without credentials, query or fragment. */
export function relayUrl(raw: string | undefined): string {
	const v = (raw || "").trim();
	if (!v) return "";
	try {
		const u = new URL(v);
		if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return "";
		return u.href;
	} catch {
		return "";
	}
}

/** Both settings, or null. A short key disables the relay rather than signing with it. */
export function relayConfig(url: string | undefined, key: string | undefined): EgressRelayConfig | null {
	const u = relayUrl(url);
	const k = (key || "").trim();
	return u && k.length >= MIN_RELAY_KEY_LENGTH ? { url: u, key: k } : null;
}

/** Thrown for any relay failure. The message is a fixed code; the target's error text never reaches the caller. */
export class EgressRelayError extends Error {
	readonly code: string;
	constructor(code: string) {
		super(code === "response_limit" ? "response limit" : `egress relay: ${code}`);
		this.code = code;
	}
}

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
	const s = atob(b64);
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}

/** `v1=` + hex HMAC-SHA256(key, "<timestamp>\n<sha256 hex of body>"). Matches the relay. */
export async function relaySignature(key: string, timestamp: string, body: Uint8Array): Promise<string> {
	const digest = hex(await crypto.subtle.digest("SHA-256", body));
	const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return "v1=" + hex(await crypto.subtle.sign("HMAC", k, enc.encode(`${timestamp}\n${digest}`)));
}

/** Test seam: replaces the platform fetch used to reach the relay. */
export const relayNet: { fetch: null | typeof fetch; now: null | (() => number) } = { fetch: null, now: null };

/** Read at most `max` bytes of the relay's answer. */
async function readCapped(res: Response, max: number): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			total += next.value.byteLength;
			if (total > max) throw new EgressRelayError("response_limit");
			chunks.push(next.value);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const all = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) { all.set(c, off); off += c.byteLength; }
	return new TextDecoder().decode(all);
}

/**
 * A `PinnedRelay` for `config`: one signed POST to the relay per request. The response is the target's status, headers
 * and body (at most `maxBodyBytes`; with `truncate`, a longer body is cut there instead of failing), detached from the network. A relay or target failure throws `EgressRelayError`.
 */
export function egressRelay(config: EgressRelayConfig, defaultTimeoutMs = 15_000): PinnedRelay {
	return async (url, init, target, { maxBodyBytes, truncate = false, successHeadersOnly = false, timeoutMs: left }) => {
		const timeoutMs = left ?? defaultTimeoutMs;
		init.signal?.throwIfAborted();
		const body = init.body == null ? null : new Uint8Array(await new Response(init.body).arrayBuffer());
		const headers: [string, string][] = [];
		new Headers(init.headers).forEach((value, name) => { headers.push([name, value]); });
		const envelope = enc.encode(JSON.stringify({
			v: RELAY_VERSION,
			// Two identical requests in one second must still sign differently: the relay refuses a repeated signature.
			nonce: hex(crypto.getRandomValues(new Uint8Array(16)).buffer),
			url,
			ip: target.ip,
			method: (init.method || "GET").toUpperCase(),
			headers,
			body: body && body.byteLength ? toBase64(body) : null,
			timeoutMs,
			maxBodyBytes,
			truncate,
			successHeadersOnly,
		}));
		const ts = String(Math.floor((relayNet.now ?? Date.now)() / 1000));
		let res: Response;
		try {
			res = await (relayNet.fetch ?? fetch)(new URL("v1/forward", config.url.endsWith("/") ? config.url : config.url + "/").href, {
				method: "POST",
				headers: { "content-type": "application/json", "x-egress-timestamp": ts, "x-egress-signature": await relaySignature(config.key, ts, envelope) },
				body: envelope,
				redirect: "manual",
				signal: init.signal ?? AbortSignal.timeout(timeoutMs + 5_000),
			});
		} catch (e) {
			if (init.signal?.aborted) throw init.signal.reason ?? e;
			throw new EgressRelayError("unreachable");
		}
		// base64 plus the JSON wrapper and headers.
		const text = await readCapped(res, Math.ceil(maxBodyBytes / 3) * 4 + 65_536).catch((e) => {
			if (e instanceof EgressRelayError) throw e;
			throw new EgressRelayError("unreachable");
		});
		let parsed: { v?: number; status?: number; headers?: unknown; body?: unknown; error?: unknown };
		try { parsed = JSON.parse(text); } catch { throw new EgressRelayError(`relay HTTP ${res.status}`); }
		if (res.status !== 200) {
			const code = typeof parsed?.error === "string" && /^[a-z_]{1,32}$/.test(parsed.error) ? parsed.error : `relay HTTP ${res.status}`;
			throw new EgressRelayError(code);
		}
		if (parsed.v !== RELAY_VERSION || !Number.isInteger(parsed.status) || parsed.status! < 100 || parsed.status! > 599 || !Array.isArray(parsed.headers) || typeof parsed.body !== "string")
			throw new EgressRelayError("bad_response");
		const out = new Headers();
		for (const h of parsed.headers) {
			if (Array.isArray(h) && typeof h[0] === "string" && typeof h[1] === "string") {
				try { out.append(h[0], h[1]); } catch { /* skip an invalid header */ }
			}
		}
		const bytes = fromBase64(parsed.body);
		if (bytes.byteLength > maxBodyBytes) throw new EgressRelayError("response_limit");
		const status = parsed.status!;
		if (status < 200) throw new EgressRelayError("bad_response");
		// Null-body statuses: the Response constructor refuses any body, even an empty one.
		return new Response(status === 204 || status === 205 || status === 304 ? null : bytes, { status, headers: out });
	};
}
