// Optional OpenID Connect approval for /device and /oauth/authorize.
// Active only when the issuer (https), client id, client secret and at least one allowed subject are all set,
// and the method list includes oidc (or APPROVAL_METHODS was left unset). Password stays the default.
// The client secret is read from TenantContext and is never logged or placed on the gate object.
import * as A from "./a2a.ts";
import { withDeadline } from "./deadline.ts";
import type { ApprovalOidcGate, TenantContext } from "./tenancy.ts";

export const TXN_TTL_MS = 10 * 60 * 1000;
export const CONFIRM_TTL_MS = 5 * 60 * 1000;
export const OIDC_BIND_COOKIE = "__Host-a2a_oidc_bind";
const ID_TOKEN_MAX = 8192;

export function oidcBindCookieHeader(bind: string): string {
	return `${OIDC_BIND_COOKIE}=${bind}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(TXN_TTL_MS / 1000)}`;
}

export function clearOidcBindCookieHeader(): string {
	return `${OIDC_BIND_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}
const SKEW_S = 60;
const FETCH_MS = 5000;

/** `visitor` proves who a person writing to this agent is. It approves nothing and needs no place on the allowlist. */
export type OidcKind = "device" | "mcp" | "visitor";

export interface ApprovalPolicy {
	oidc: boolean;
	password: boolean;
	/** Button label: configured label, otherwise the issuer host. */
	label: string;
	/** Set when approval is configured but cannot work right now. Pages show it instead of the approval forms it disables. */
	unavailable?: string;
}

export const APPROVAL_SECRET_UNAVAILABLE = "Account sign-in is unavailable: its stored client secret could not be read. Nothing can be approved until the operator restores it; you can still deny.";

export function issuerHost(issuer: string): string {
	try { return new URL(issuer).host; } catch { return ""; }
}

/**
 * Origin to list in `form-action` when OpenID Connect approval is on.
 * Scheme, host, and port only. A path, userinfo, or a non-https issuer is not included.
 */
export function formActionOrigin(issuer: string): string {
	try {
		const u = new URL(issuer);
		if (u.protocol !== "https:" || u.username || u.password) return "";
		return u.origin;
	} catch { return ""; }
}

export function issuerBase(issuer: string): string {
	return issuer.replace(/\/+$/, "");
}

function bareHost(host: string): string {
	return host.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

/** True when `host` is `zone` or a subdomain of it. `notexample.com` is not under `example.com`. */
export function hostOnZone(host: string, zone: string): boolean {
	const name = bareHost(host);
	const parent = bareHost(zone);
	if (!name || !parent) return false;
	return name === parent || name.endsWith(`.${parent}`);
}

/**
 * True when the two hosts are the same, or one is a subdomain of the other.
 * `notexample.com` is not a subdomain of `example.com`.
 */
export function sameZoneHost(pageHost: string, targetHost: string): boolean {
	return hostOnZone(pageHost, targetHost) || hostOnZone(targetHost, pageHost);
}

/**
 * Use the control binding when the target is on the configured tenant domain
 * (`control.example.com` and `northwind.example.com` share `example.com`), or when one host is under the other.
 */
export function reachesControl(pageHost: string, targetHost: string, tenantDomains: string | readonly string[]): boolean {
	const domains = typeof tenantDomains === "string" ? [tenantDomains] : tenantDomains;
	if (domains.some((domain) => domain && hostOnZone(targetHost, domain))) return true;
	return sameZoneHost(pageHost, targetHost);
}

/**
 * What the approval pages offer.
 * OIDC is on when it is fully configured and methods include oidc, or when methods were not specified.
 * Password stays on unless methods were specified as oidc only AND the OIDC config is complete
 * (an incomplete `APPROVAL_METHODS=oidc` must not lock the operator out).
 * `APPROVAL_METHODS=password` keeps the password and does not turn OIDC on.
 * A hosted secret that control sealed but that cannot be opened is not "incomplete": OIDC-only stays closed
 * (no password fallback) and the pages say why.
 */
export function approvalPolicy(gate: ApprovalOidcGate): ApprovalPolicy {
	const configured = !!(gate.issuer && gate.clientId && gate.hasClientSecret && gate.allowedSubjects.length);
	const sealedButUnreadable = !!(gate.secretUnavailable && gate.issuer && gate.clientId && gate.allowedSubjects.length);
	const oidc = configured && (gate.methods.includes("oidc") || !gate.methodsSpecified);
	const oidcOnly = gate.methodsSpecified && gate.methods.includes("oidc") && !gate.methods.includes("password");
	const policy: ApprovalPolicy = { oidc, password: !(oidcOnly && (configured || sealedButUnreadable)), label: gate.label || issuerHost(gate.issuer) };
	if (sealedButUnreadable && !policy.password) policy.unavailable = APPROVAL_SECRET_UNAVAILABLE;
	return policy;
}

export type StartResult = { ok: true; location: string; bind: string } | { ok: false; error: string; reason: string };
export type FinishResult =
	| { ok: true; userCode: string | null; payload: Record<string, unknown>; subject: string; name: string }
	/** `payload` is set once the browser that started the sign-in is known to be the one coming back. */
	| { ok: false; error: string; reason: string; userCode: string | null; payload?: Record<string, unknown> };
export type ConfirmResult =
	| { ok: true; subject: string; userCode: string | null; payload: Record<string, unknown> }
	| { ok: false; error: string; reason: string };

const FAIL = "Sign-in could not be verified. Nothing was approved.";
const UNFINISHED = "Sign-in didn't finish. Nothing was approved.";
const UNREACHABLE = "The identity provider could not be reached. Nothing was approved.";

function b64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length > ID_TOKEN_MAX) throw new Error("b64");
	const pad = "=".repeat((4 - (s.length % 4)) % 4);
	const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

function httpsEndpoint(v: unknown): string {
	if (typeof v !== "string" || !v) throw new Error("endpoint");
	const u = new URL(v);
	if (u.protocol !== "https:" || u.username || u.password) throw new Error("endpoint");
	return u.toString();
}

async function readJson(res: Response, max: number): Promise<any> {
	const len = Number(res.headers.get("content-length") || 0);
	if (len > max) throw new Error("large");
	const text = await res.text();
	if (text.length > max) throw new Error("large");
	return JSON.parse(text);
}

type IdpOp = "discovery" | "token" | "jwks";

function pageHostname(ctx: TenantContext): string {
	try { return new URL(ctx.PUBLIC_URL).hostname; } catch { return ""; }
}

function logUnreachable(host: string, op: IdpOp, status: number, error?: unknown) {
	const name = error instanceof Error ? error.name : "";
	const kw: Record<string, unknown> = { ts: A.nowIso(), event: "idp_unreachable", op, status, host };
	if (!status) kw.error = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : "fetch_failed";
	console.log(JSON.stringify(kw));
}

function startDeadline(): { signal: AbortSignal; stop: () => void } {
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), FETCH_MS);
	return { signal: ac.signal, stop: () => clearTimeout(timer) };
}

function aborted(signal: AbortSignal): Promise<never> {
	if (signal.aborted) return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
	return new Promise((_, reject) => {
		signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
	});
}

/** An error page is cancelled and not read. Only a successful body is buffered, and only up to `max`. */
function dropBody(res: Response): void {
	try { void res.body?.cancel().catch(() => {}); } catch { /* already closed */ }
}

async function takeBody(res: Response, signal: AbortSignal, max: number): Promise<Response> {
	if (!res.ok) {
		dropBody(res);
		return new Response(null, { status: res.status, statusText: res.statusText });
	}
	const len = Number(res.headers.get("content-length") || 0);
	if (len > max) {
		dropBody(res);
		throw new Error("large");
	}
	const text = await Promise.race([res.text(), aborted(signal)]);
	if (text.length > max) throw new Error("large");
	const headers = new Headers(res.headers);
	headers.delete("content-length");
	return new Response(text, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Discovery, token and JWKS for an issuer on this tenant's zone go through CONTROL_SERVICE.
 * A public fetch of that zone can miss the issuer (wildcard route, 522, or another Worker on the zone).
 * Any other issuer, and a deploy with the binding unset, uses fetch.
 * The binding request sets Host to the issuer host. Without that header an issuer on the
 * zone apex sees no Host, and the subrequest does not finish. Every call, binding or fetch, stops
 * after FETCH_MS and the page says the provider could not be reached.
 */
async function idpFetch(ctx: TenantContext, url: string, init: RequestInit, op: IdpOp): Promise<Response> {
	let host = "";
	try { host = new URL(url).hostname; } catch { /* logged as a failed fetch */ }
	const binding = ctx.controlService();
	const viaBinding = !!(binding && host && reachesControl(pageHostname(ctx), host, ctx.gates.tenantDomains));
	const { signal, stop } = startDeadline();
	try {
		const res = await Promise.race([
			viaBinding ? bindingFetch(binding!, url, init, signal) : publicFetch(url, init, signal),
			aborted(signal),
		]);
		const full = await Promise.race([takeBody(res, signal, 65536), aborted(signal)]);
		if (!full.ok) logUnreachable(host, op, full.status);
		return full;
	} catch (error) {
		logUnreachable(host, op, 0, error);
		throw new Error("http");
	} finally {
		stop();
	}
}

function publicFetch(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
	return fetch(url, { method: init.method, headers: init.headers, body: init.body, redirect: "error", signal });
}

async function bindingFetch(binding: NonNullable<ReturnType<TenantContext["controlService"]>>, url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
	const headers = new Headers(init.headers);
	// `new Request(url)` does not keep Host across a service binding. The apex issuer is then
	// a request with no Host, which does not match the issuer route or ISSUER, and the
	// subrequest never completes. Set Host to the URL host. `redirect` and `signal` stay off the
	// Request (they do not cross the binding). `signal` is passed to fetch so the runtime cancels it.
	headers.set("host", new URL(url).host);
	const req = new Request(url, { method: init.method || "GET", headers, body: init.body });
	try {
		return await binding.fetch(req, { signal });
	} catch (error) {
		if (error instanceof TypeError && !signal.aborted) return binding.fetch(req);
		throw error;
	}
}

/** The platform itself serves this address, so it is read over CONTROL_SERVICE and never over the network. */
export function controlServes(ctx: TenantContext, url: string): boolean {
	return !!ctx.controlService() && reachesControl(pageHostname(ctx), new URL(url).hostname, ctx.gates.tenantDomains);
}

const PICTURE_MAX_BYTES = 1_000_000;

/** The bytes of a picture the platform serves (see `controlServes`). Throws when it is missing, too large or slow. */
export async function controlPicture(ctx: TenantContext, url: string): Promise<Uint8Array> {
	if (!controlServes(ctx, url)) throw new Error("not a platform picture");
	return withDeadline(FETCH_MS, async (signal) => {
		const res = await bindingFetch(ctx.controlService()!, url, { headers: { accept: "image/*" } }, signal);
		if (res.status !== 200 || !res.body || Number(res.headers.get("content-length") || 0) > PICTURE_MAX_BYTES) {
			dropBody(res);
			throw new Error("no picture");
		}
		const parts: Uint8Array[] = [];
		let size = 0;
		for (const reader = res.body.getReader(); ;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > PICTURE_MAX_BYTES) { await reader.cancel().catch(() => {}); throw new Error("large"); }
			parts.push(value);
		}
		return new Uint8Array(await new Blob(parts).arrayBuffer());
	});
}

async function getJson(ctx: TenantContext, url: string, op: IdpOp): Promise<any> {
	const res = await idpFetch(ctx, url, { headers: { accept: "application/json" } }, op);
	if (!res.ok) throw new Error("http");
	return readJson(res, 65536);
}

interface Discovery {
	authorization_endpoint: string;
	token_endpoint: string;
	jwks_uri: string;
}

async function discover(ctx: TenantContext, issuer: string): Promise<Discovery> {
	const doc = await getJson(ctx, `${issuerBase(issuer)}/.well-known/openid-configuration`, "discovery");
	if (issuerBase(String(doc?.issuer || "")) !== issuerBase(issuer)) throw new Error("issuer");
	return {
		authorization_endpoint: httpsEndpoint(doc.authorization_endpoint),
		token_endpoint: httpsEndpoint(doc.token_endpoint),
		jwks_uri: httpsEndpoint(doc.jwks_uri),
	};
}

/** The issuer signs in any account for this scope and answers with a pseudonym and a name, never the account id or email. */
const VISITOR_SCOPE = "visitor";
const VISITOR_SUBJECT = /^visitor_[a-f0-9]{64}$/;

/** Marks a visitor's sign-in, so its page keeps its wording after the stored row is used up. It only picks the wording. */
const VISITOR_STATE = "visitor-";

/** Which kind of sign-in a callback belongs to, or null when its state is unknown. */
export async function oidcKind(ctx: TenantContext, state: string): Promise<string | null> {
	return (await ctx.DB.prepare("SELECT kind FROM oidc_txns WHERE state = ?").bind(state).first<{ kind: string }>())?.kind ?? (state.startsWith(VISITOR_STATE) ? "visitor" : null);
}

/** Begin a sign-in. `userCode` is stored with the state and is not put on the identity provider's URL. */
export async function startOidc(ctx: TenantContext, o: {
	kind: OidcKind; redirectUri: string; csrf: string; userCode: string | null; payload: Record<string, unknown>;
}): Promise<StartResult> {
	const gate = ctx.gates.approvalOidc;
	if (!approvalPolicy(gate).oidc || !ctx.approvalClientSecret()) return { ok: false, error: "OpenID Connect approval is not configured.", reason: "config" };
	let disc: Discovery;
	try { disc = await discover(ctx, gate.issuer); }
	catch { return { ok: false, error: UNREACHABLE, reason: "discovery" }; }
	// form-action lists only the issuer origin. A sign-in address on another origin would be blocked by the browser.
	const authOrigin = formActionOrigin(disc.authorization_endpoint);
	if (!authOrigin || authOrigin !== formActionOrigin(gate.issuer)) {
		return { ok: false, error: "The identity provider's sign-in address is not on the issuer origin. Nothing was approved.", reason: "endpoint_origin" };
	}
	const { verifier, challenge } = await pkce();
	const state = (o.kind === "visitor" ? VISITOR_STATE : "") + b64url(crypto.getRandomValues(new Uint8Array(32)));
	const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const bind = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const bindHash = await A.sha256(bind);
	const payload = JSON.stringify(o.payload);
	if (payload.length > 16384) return { ok: false, error: "This approval could not be started.", reason: "payload" };
	const now = Date.now();
	await ctx.DB.prepare("DELETE FROM oidc_txns WHERE expires_ms < ?").bind(now).run();
	await ctx.DB.prepare("INSERT INTO oidc_txns (state, nonce, verifier, kind, csrf, user_code, payload_json, expires_ms, bind_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.bind(state, nonce, verifier, o.kind, o.csrf, o.userCode, payload, now + TXN_TTL_MS, bindHash).run();
	const u = new URL(disc.authorization_endpoint);
	u.searchParams.set("response_type", "code");
	u.searchParams.set("client_id", gate.clientId);
	u.searchParams.set("redirect_uri", o.redirectUri);
	// `email` is required for an email allowlist: providers omit `email` and `email_verified` unless this scope is requested.
	u.searchParams.set("scope", o.kind === "visitor" ? `openid ${VISITOR_SCOPE}` : "openid email");
	u.searchParams.set("state", state);
	u.searchParams.set("nonce", nonce);
	u.searchParams.set("code_challenge", challenge);
	u.searchParams.set("code_challenge_method", "S256");
	return { ok: true, location: u.toString(), bind };
}

function onAllowlist(value: unknown, subjects: string[]): boolean {
	if (typeof value !== "string") return false;
	for (const want of subjects) if (A.timingSafeEqualStr(value, want)) return true;
	return false;
}

/**
 * OIDC ID Token validation: `aud` must contain this client. When `aud` has more than one value, `azp` is required
 * and must be this client id. A present `azp` must match even when there is only one audience.
 */
function audienceOk(aud: unknown, azp: unknown, clientId: string): boolean {
	const raw = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
	if (!onAllowlist(clientId, raw.filter((a): a is string => typeof a === "string"))) return false;
	const multi = raw.length > 1;
	if (!multi && azp === undefined) return true;
	return typeof azp === "string" && A.timingSafeEqualStr(azp, clientId);
}

/**
 * Prefer `sub`. An `email` match is a separate path and is ignored unless `email_verified` is boolean true,
 * so an unverified address cannot approve.
 */
function subjectAllowed(claims: { sub?: unknown; email?: unknown; email_verified?: unknown }, subjects: string[]): boolean {
	if (onAllowlist(claims.sub, subjects)) return true;
	if (claims.email_verified !== true) return false;
	return onAllowlist(claims.email, subjects);
}

async function verifyIdToken(token: string, jwks: { keys?: any[] }, expect: { iss: string; aud: string; nonce: string; subjects: string[]; visitor: boolean }): Promise<{ subject: string; name: string } | { reason: string }> {
	if (typeof token !== "string" || token.length < 20 || token.length > ID_TOKEN_MAX) return { reason: "token" };
	const parts = token.split(".");
	if (parts.length !== 3) return { reason: "token" };
	let header: any;
	try { header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0]))); }
	catch { return { reason: "token" }; }
	// RS256 only. `none` and HMAC (which would use the client secret as a MAC key) are rejected before verification.
	if (header.alg !== "RS256") return { reason: "alg" };
	const keys: any[] = Array.isArray(jwks.keys) ? jwks.keys : [];
	const jwk = header.kid ? keys.find((k) => k && k.kid === header.kid) : keys.length === 1 ? keys[0] : null;
	if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e || (jwk.alg && jwk.alg !== "RS256")) return { reason: "key" };
	let key: CryptoKey;
	try {
		key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
	} catch { return { reason: "key" }; }
	let sig: Uint8Array;
	try { sig = b64urlDecode(parts[2]); } catch { return { reason: "sig" }; }
	const ok = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, sig, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
	if (!ok) return { reason: "sig" };
	let claims: any;
	try { claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]))); }
	catch { return { reason: "token" }; }
	if (issuerBase(String(claims.iss || "")) !== issuerBase(expect.iss)) return { reason: "iss" };
	if (!audienceOk(claims.aud, claims.azp, expect.aud)) return { reason: "aud" };
	if (typeof claims.nonce !== "string" || !A.timingSafeEqualStr(claims.nonce, expect.nonce)) return { reason: "nonce" };
	const nowS = Date.now() / 1000;
	if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp + SKEW_S < nowS) return { reason: "exp" };
	if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > nowS) return { reason: "nbf" };
	// A visitor's token never approves anything, and an owner's token never signs in a visitor.
	if ((claims.visitor === true) !== expect.visitor) return { reason: "sub" };
	if (expect.visitor ? !VISITOR_SUBJECT.test(String(claims.sub)) : !subjectAllowed(claims, expect.subjects)) return { reason: "sub" };
	return { subject: typeof claims.sub === "string" ? claims.sub : String(claims.email), name: typeof claims.name === "string" ? claims.name : "" };
}

type OidcCallback = { kind: OidcKind; state: string; code: string | null; error: string | null; bind: string };
type OpenedOidc = { row: any; userCode: string | null } | (FinishResult & { ok: false });

/**
 * Local callback checks. Requires the __Host- browser binding cookie to match the row's SHA-256
 * hash before consuming the row or calling the IdP. On a consuming mismatch, deletes the row so
 * it cannot be retried; a HEAD probe leaves the row for the real GET.
 */
async function openOidc(ctx: TenantContext, o: OidcCallback, consume: boolean): Promise<OpenedOidc> {
	const state = o.state || "";
	if (!/^[A-Za-z0-9_-]{20,128}$/.test(state)) return { ok: false, error: "This sign-in expired or was already used. Nothing was approved.", reason: "state", userCode: null };
	const peek: any = await ctx.DB.prepare("SELECT * FROM oidc_txns WHERE state = ?").bind(state).first();
	if (!peek || peek.kind !== o.kind) return { ok: false, error: "This sign-in expired or was already used. Nothing was approved.", reason: "state", userCode: null };
	const bindHash = typeof peek.bind_hash === "string" ? peek.bind_hash : "";
	const bindOk = !!(bindHash && o.bind && /^[A-Za-z0-9_-]{20,128}$/.test(o.bind) && A.timingSafeEqualStr(await A.sha256(o.bind), bindHash));
	if (!bindOk) {
		if (consume) await ctx.DB.prepare("DELETE FROM oidc_txns WHERE state = ?").bind(state).run();
		return { ok: false, error: "This sign-in started in a different browser or expired. Nothing was approved.", reason: "binding", userCode: null };
	}
	const row: any = consume
		? await ctx.DB.prepare("DELETE FROM oidc_txns WHERE state = ? RETURNING *").bind(state).first()
		: peek;
	if (!row || row.kind !== o.kind) return { ok: false, error: "This sign-in expired or was already used. Nothing was approved.", reason: "state", userCode: null };
	const userCode = row.user_code || null, payload = payloadOf(row);
	if (Date.now() >= row.expires_ms) return { ok: false, error: "This sign-in expired. Nothing was approved.", reason: "expired", userCode, payload };
	if (o.error === "access_denied") return { ok: false, error: "Sign-in was cancelled. Nothing was approved.", reason: "cancelled", userCode, payload };
	if (o.error || !o.code) return { ok: false, error: UNFINISHED, reason: "provider", userCode, payload };
	if (!approvalPolicy(ctx.gates.approvalOidc).oidc || !ctx.approvalClientSecret())
		return { ok: false, error: "OpenID Connect approval is not configured.", reason: "config", userCode };
	return { row, userCode };
}

export type ReadOidcResult = (FinishResult & { ok: false }) | { ok: true; pending: true; userCode: string | null };

/** What was stored when the sign-in started. */
function payloadOf(row: { payload_json?: string }): Record<string, unknown> {
	try {
		const parsed = JSON.parse(row.payload_json || "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
	} catch { /* empty payload */ }
	return {};
}

/**
 * What a callback can know without spending it. The sign-in row stays, and the identity provider is not called,
 * so a HEAD probe cannot approve or burn the one-time state.
 */
export async function readOidc(ctx: TenantContext, o: OidcCallback): Promise<ReadOidcResult> {
	const opened = await openOidc(ctx, o, false);
	if ("ok" in opened) return opened;
	return { ok: true, pending: true, userCode: opened.userCode };
}

/**
 * Complete a sign-in. Verifies the browser binding cookie and deletes the state row on every callback,
 * including failure, so it cannot be replayed.
 */
export async function finishOidc(ctx: TenantContext, o: {
	kind: OidcKind; redirectUri: string; state: string; code: string | null; error: string | null; bind: string;
}): Promise<FinishResult> {
	const opened = await openOidc(ctx, o, true);
	if ("ok" in opened) return opened;
	const { row, userCode } = opened, payload = payloadOf(row);
	const code = o.code;
	if (!code) return { ok: false, error: UNFINISHED, reason: "provider", userCode, payload };
	const gate = ctx.gates.approvalOidc;
	const secret = ctx.approvalClientSecret();
	if (!secret) return { ok: false, error: "OpenID Connect approval is not configured.", reason: "config", userCode, payload };
	let disc: Discovery;
	try { disc = await discover(ctx, gate.issuer); }
	catch { return { ok: false, error: UNREACHABLE, reason: "discovery", userCode, payload }; }
	let idToken = "";
	try {
		const body = new URLSearchParams({
			grant_type: "authorization_code", code, redirect_uri: o.redirectUri,
			client_id: gate.clientId, client_secret: secret, code_verifier: row.verifier,
		});
		const res = await idpFetch(ctx, disc.token_endpoint, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body,
		}, "token");
		if (!res.ok) return { ok: false, error: UNREACHABLE, reason: "token", userCode, payload };
		const tok = await readJson(res, 65536);
		idToken = typeof tok.id_token === "string" ? tok.id_token : "";
	} catch { return { ok: false, error: UNREACHABLE, reason: "token", userCode, payload }; }
	let jwks: { keys?: any[] };
	try { jwks = await getJson(ctx, disc.jwks_uri, "jwks"); }
	catch { return { ok: false, error: UNREACHABLE, reason: "jwks", userCode, payload }; }
	const verified = await verifyIdToken(idToken, jwks, { iss: gate.issuer, aud: gate.clientId, nonce: row.nonce, subjects: gate.allowedSubjects, visitor: o.kind === "visitor" });
	if ("reason" in verified) return { ok: false, error: FAIL, reason: verified.reason, userCode, payload };
	return { ok: true, userCode, payload, subject: verified.subject, name: verified.name };
}

/** Store a short-lived, single-use confirmation token bound to the verified OIDC subject (stored hashed). */
export async function createOidcConfirmation(ctx: TenantContext, o: {
	kind: OidcKind; subject: string; userCode: string | null; payload: Record<string, unknown>;
}): Promise<string> {
	const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const tokenHash = await A.sha256(token);
	const now = Date.now();
	await ctx.DB.prepare("DELETE FROM oidc_confirmations WHERE expires_ms < ?").bind(now).run();
	await ctx.DB.prepare("INSERT INTO oidc_confirmations (token_hash, kind, subject, user_code, payload_json, expires_ms) VALUES (?, ?, ?, ?, ?, ?)")
		.bind(tokenHash, o.kind, o.subject, o.userCode, JSON.stringify(o.payload), now + CONFIRM_TTL_MS).run();
	return token;
}

/** Consume a single-use OIDC confirmation token. Returns failure on missing, wrong kind, used, or expired token. */
export async function consumeOidcConfirmation(ctx: TenantContext, kind: OidcKind, token: string): Promise<ConfirmResult> {
	if (!token || !/^[A-Za-z0-9_-]{20,128}$/.test(token)) {
		return { ok: false, error: "This confirmation expired or was already used. Start sign-in again.", reason: "confirm_token" };
	}
	const hash = await A.sha256(token);
	const row: any = await ctx.DB.prepare("DELETE FROM oidc_confirmations WHERE token_hash = ? AND kind = ? RETURNING *").bind(hash, kind).first();
	if (!row) return { ok: false, error: "This confirmation expired or was already used. Start sign-in again.", reason: "confirm_token" };
	if (Date.now() >= row.expires_ms) return { ok: false, error: "This confirmation expired. Start sign-in again.", reason: "confirm_expired" };
	let payload: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(row.payload_json || "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
	} catch { /* empty */ }
	return { ok: true, subject: String(row.subject), userCode: row.user_code || null, payload };
}
