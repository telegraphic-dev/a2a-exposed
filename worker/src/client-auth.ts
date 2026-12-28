// OAuth client authentication with a signed assertion (private_key_jwt, RFC 7523). Personal agents (Personal Agent
// Protocol, "Poppy") and some MCP apps prove who they are with a key published on their own domain. Pure checks live
// here. The caller fetches the key set and remembers which assertions were used.

export const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
/** Poppy requires ES256 and PS384. RS256 is what ChatGPT signs with. */
export const ASSERTION_ALGS = ["ES256", "PS384", "RS256"] as const;
export const MAX_LIFETIME_S = 300;
/** Largest key set read. Bigger than a metadata document: RSA keys and certificate chains add up. */
export const MAX_JWKS_BYTES = 32768;
const CLOCK_SKEW_S = 60, MAX_JWT = 8192, MAX_KEYS = 32;

const ALGORITHMS = {
	ES256: { kty: "EC", key: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
	PS384: { kty: "RSA", key: { name: "RSA-PSS", hash: "SHA-384" }, verify: { name: "RSA-PSS", saltLength: 48 } },
	RS256: { kty: "RSA", key: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
} as const;

type Fields = Record<string, unknown>;
/** What a signature check needs. */
export type Signed = { alg: keyof typeof ALGORITHMS; kid?: string; signed: string; signature: Uint8Array };
export type Assertion = Signed & { jti: string; exp: number };

/** Decode one base64url part of a JWT. */
export function bytes(part: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error("not base64url");
	return Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

/** One JSON object of a JWT. Throws on anything else. */
export function fields(part: string): Fields {
	const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes(part)));
	if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
	return v as Fields;
}

/** Everything that can be checked without the key. Returns the parsed assertion, or why it is refused.
 *  `aud` must be the issuer, compared character for character: an assertion made for another server's endpoint must not
 *  work here. `tokenUrl` is also accepted from an RS256 client that could have skipped signing altogether. */
export function readAssertion(jwt: string, o: { clientId: string; issuer: string; tokenUrl?: string; nowS: number }): Assertion | string {
	const parts = jwt.split(".");
	if (jwt.length > MAX_JWT || parts.length !== 3) return "not a signed JWT";
	let header: Fields, claims: Fields, signature: Uint8Array;
	try { header = fields(parts[0]); claims = fields(parts[1]); signature = bytes(parts[2]); } catch { return "not a signed JWT"; }
	const { alg, kid } = header;
	if (typeof alg !== "string" || !Object.hasOwn(ALGORITHMS, alg)) return `alg must be one of ${ASSERTION_ALGS.join(", ")}`;
	// keys come only from the client's own jwks_uri, and an extension we don't know must not be ignored
	if (["crit", "b64", "jku", "jwk", "x5u", "x5c"].some((k) => k in header)) return "unsupported header";
	if (kid !== undefined && typeof kid !== "string") return "kid must be a string";
	const { iss, sub, aud, iat, exp, nbf, jti } = claims;
	if (iss !== o.clientId || sub !== o.clientId) return "iss and sub must be the client_id";
	if (aud !== o.issuer && !(alg === "RS256" && o.tokenUrl && aud === o.tokenUrl)) return `aud must be ${o.issuer}`;
	if (!Number.isFinite(iat) || !Number.isFinite(exp)) return "iat and exp are required";
	const issued = iat as number, expires = exp as number;
	if (expires <= o.nowS) return "expired";
	if (issued > o.nowS + CLOCK_SKEW_S || (nbf !== undefined && !((nbf as number) <= o.nowS + CLOCK_SKEW_S))) return "not valid yet";
	if (expires <= issued || expires - issued > MAX_LIFETIME_S) return `exp must be at most ${MAX_LIFETIME_S} seconds after iat`;
	if (typeof jti !== "string" || !jti || jti.length > 512) return "jti is required";
	return { alg: alg as Assertion["alg"], kid, jti, exp: expires, signed: `${parts[0]}.${parts[1]}`, signature };
}

/** The public keys of a key set that could have made this signature. A set that holds private material is not used. */
function candidates(jwks: unknown, a: Signed): JsonWebKey[] {
	const keys = (jwks as { keys?: unknown } | null)?.keys;
	if (!Array.isArray(keys) || keys.length > MAX_KEYS) return [];
	return keys.filter((k) => k && typeof k === "object" && !("d" in k) && !("k" in k) && k.kty === ALGORITHMS[a.alg].kty
		&& (a.kid === undefined || k.kid === a.kid) && (k.alg === undefined || k.alg === a.alg) && (k.use === undefined || k.use === "sig")
		&& (k.key_ops === undefined || (Array.isArray(k.key_ops) && k.key_ops.includes("verify"))));
}

/** True when one of the client's published keys made the signature. */
export async function verifyAssertion(a: Signed, jwks: unknown): Promise<boolean> {
	const algorithm = ALGORITHMS[a.alg], data = new TextEncoder().encode(a.signed);
	for (const k of candidates(jwks, a)) {
		try {
			const jwk = algorithm.kty === "EC" ? { kty: k.kty, crv: k.crv, x: k.x, y: k.y } : { kty: k.kty, n: k.n, e: k.e };
			const key = await crypto.subtle.importKey("jwk", jwk, algorithm.key, false, ["verify"]);
			const bits = (key.algorithm as { modulusLength?: number }).modulusLength;
			if (bits !== undefined && bits < 2048) continue;
			if (await crypto.subtle.verify(algorithm.verify, key, a.signature as BufferSource, data)) return true;
		} catch { /* a malformed key: try the next */ }
	}
	return false;
}
