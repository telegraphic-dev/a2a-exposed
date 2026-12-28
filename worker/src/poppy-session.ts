// The Poppy-Session header (Personal Agent Protocol 1.0, sections 5.2 and 5.3): a JWT that a personal agent signs for one
// request with a short-lived delegated key. A key on the agent's own domain vouches for the delegated key. The header
// says which agent and which of its users a request is for. It never grants access: the access token does.
import * as CA from "./client-auth.ts";

const WINDOW_S = 60, SKEW_S = 30, MAX_DELEGATION_S = 86_400, MAX_JWT = 8192;
/** A verified delegation is trusted this long, so a key that its agent withdrew stops working soon. */
const CACHE_MS = 600_000, CACHE_MAX = 500;
const ID = /^[A-Za-z0-9_-]{1,256}$/;

type Fields = Record<string, unknown>;
export type Session = {
	/** The agent's client_id. */
	clientId: string;
	sid: string;
	/** The agent's own opaque id for its user. */
	userId: string;
	jwt: string; delegation: string; signed: string; signature: Uint8Array; kid: string; ath?: string;
};

function parse(jwt: string): { header: Fields; claims: Fields; signed: string; signature: Uint8Array } | null {
	const parts = jwt.split(".");
	if (parts.length !== 3) return null;
	try { return { header: CA.fields(parts[0]), claims: CA.fields(parts[1]), signed: `${parts[0]}.${parts[1]}`, signature: CA.bytes(parts[2]) }; } catch { return null; }
}

const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const digest = async (s: string) => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const text = (v: unknown, max = 512): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

function sameUrl(htu: unknown, url: string): boolean {
	if (!text(htu, 2048)) return false;
	try { const a = new URL(htu), b = new URL(url); return !a.username && !a.password && a.origin === b.origin && a.pathname === b.pathname; } catch { return false; }
}

/** Everything that can be checked without the agent's keys. The claims are not proven until verifySession. */
export function readSession(jwt: string | null, o: { issuer: string; method: string; url: string; nowS: number }): Session | string {
	if (!jwt) return "the Poppy-Session header is required";
	const j = jwt.length <= MAX_JWT * 2 ? parse(jwt) : null;
	if (!j) return "not a signed JWT";
	const { typ, alg, kid, poppy_dlg: delegation } = j.header;
	if (typ !== "poppy-session+jwt" || alg !== "ES256") return "typ must be poppy-session+jwt and alg ES256";
	if ("crit" in j.header) return "unsupported header";
	if (!text(kid) || !text(delegation, MAX_JWT)) return "kid and poppy_dlg are required";
	const { iss, aud, sid, sub, agent_id, htm, htu, iat, jti, ath } = j.claims;
	if (aud !== o.issuer) return `aud must be ${o.issuer}`;
	if (htm !== o.method || !sameUrl(htu, o.url)) return "htm and htu must name this request";
	if (typeof iat !== "number" || !(iat > o.nowS - WINDOW_S - SKEW_S && iat < o.nowS + SKEW_S)) return "iat is not recent";
	if (!text(iss, 2048) || typeof sid !== "string" || !ID.test(sid) || !text(sub) || !text(jti)) return "iss, sid, sub and jti are required";
	if ((agent_id !== undefined && !text(agent_id)) || (ath !== undefined && !text(ath))) return "agent_id or ath is invalid";
	const d = parse(delegation);
	if (!d) return "the delegation is not a signed JWT";
	if (d.header.typ !== "poppy-delegation+jwt" || (d.header.alg !== "ES256" && d.header.alg !== "PS384") || !text(d.header.kid) || "crit" in d.header) return "the delegation's header is invalid";
	const { iss: by, iat: from, exp, jti: id } = d.claims;
	if (by !== iss) return "the delegation is from another agent";
	if (typeof from !== "number" || typeof exp !== "number" || !text(id)) return "the delegation needs iat, exp and jti";
	if (exp <= o.nowS || from > o.nowS + SKEW_S || exp <= from || exp - from > MAX_DELEGATION_S) return "the delegation is expired or lasts longer than 24 hours";
	return { clientId: iss, sid, userId: sub, jwt, delegation, signed: j.signed, signature: j.signature, kid, ...(ath === undefined ? {} : { ath: ath as string }) };
}

/** Delegations that were verified, by the hash of the whole delegation. A delegation holds no user or company, and its
 *  signature means the same for every agent address this isolate serves. */
const verified = new Map<string, { until: number; key: JsonWebKey }>();

async function delegatedKey(s: Session, keys: () => Promise<unknown>, now: number): Promise<JsonWebKey | string> {
	const id = await digest(s.delegation), hit = verified.get(id);
	if (hit && hit.until > now) return hit.key;
	const d = parse(s.delegation)!;
	if (!(await CA.verifyAssertion({ alg: d.header.alg as "ES256" | "PS384", kid: d.header.kid as string, signed: d.signed, signature: d.signature }, await keys()))) return "no published key matches the delegation";
	const jwk = (d.claims.cnf as { jwk?: Fields } | undefined)?.jwk;
	if (!jwk || typeof jwk !== "object" || "d" in jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || !text(jwk.x) || !text(jwk.y)) return "the delegation must name a public P-256 key";
	const key = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
	if (verified.size >= CACHE_MAX) verified.delete(verified.keys().next().value!);
	verified.set(id, { until: Math.min((d.claims.exp as number) * 1000, now + CACHE_MS), key });
	return key;
}

/** Prove the header of a signed-in request. `keys` loads the key set the agent publishes; it is called only for a
 *  delegation not seen lately. Returns why the header is refused, or null when everything holds. */
export async function verifySession(s: Session, o: { token: string; clientId: string; keys: () => Promise<unknown>; now: number }): Promise<string | null> {
	if (s.clientId !== o.clientId) return "the access token was issued to another agent";
	if (s.ath !== await digest(o.token)) return "ath doesn't match the access token";
	const jwk = await delegatedKey(s, o.keys, o.now);
	if (typeof jwk === "string") return jwk;
	if (s.kid !== await digest(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))) return "kid must be the delegated key's thumbprint";
	try {
		const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, s.signature as BufferSource, new TextEncoder().encode(s.signed))) return null;
	} catch { /* not a usable key */ }
	return "the signature is wrong";
}

/** Poppy-Version of a request: any 1.x. */
export const versionOk = (v: string | null) => /^1\.\d{1,4}$/.test((v || "").trim());
