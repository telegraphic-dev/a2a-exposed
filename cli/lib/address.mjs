// Announce this inbox's address to paired peers, and keep the previous address forwarding for a grace period.
// The pairing identity private key stays in peer-identity.json (mode 600) or sealed on the Worker. It is never printed.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as C from "./config.mjs";
import { sanitizeUntrusted } from "./untrusted.mjs";
import { CLI, die, httpJson } from "./a2a.mjs";
import { baseUrl, peerToken } from "./commands.mjs";

const IDENTITY_FILE = () => path.join(C.CONFIG_DIR, "peer-identity.json");

function b64url(buf) {
	return Buffer.from(buf).toString("base64url");
}

/** Local Ed25519 key, created on first use. The file is mode 600. */
export function loadOrCreateLocalIdentity() {
	const file = IDENTITY_FILE();
	try {
		const cur = JSON.parse(fs.readFileSync(file, "utf8"));
		if (cur && typeof cur.publicKey === "string" && typeof cur.privateKey === "string" && cur.publicKey && cur.privateKey)
			return { publicKey: cur.publicKey, privateKey: cur.privateKey };
	} catch { /* create below */ }
	const kp = crypto.generateKeyPairSync("ed25519");
	// JWK `x` is the raw 32-byte public key. PKCS8 is what the Worker imports. Both are base64url.
	const publicKey = kp.publicKey.export({ format: "jwk" }).x;
	const privateKey = b64url(kp.privateKey.export({ type: "pkcs8", format: "der" }));
	const ident = { publicKey, privateKey };
	if (!ident.publicKey || !ident.privateKey) die("could not create a pairing identity");
	fs.mkdirSync(C.CONFIG_DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, JSON.stringify(ident, null, 2) + "\n", { mode: 0o600 });
	try { fs.chmodSync(file, 0o600); } catch { /* the write mode is already 600 */ }
	return ident;
}

async function ownerCall(method, p, body) {
	const base = baseUrl(), tok = C.get("A2A_OWNER_TOKEN");
	if (!base || !tok) return null;
	return httpJson(base + p, { method, body, headers: { authorization: `Bearer ${tok}` } });
}

const ownerError = (r) => (r.data && typeof r.data === "object" && typeof r.data.error === "string" ? r.data.error : `HTTP ${r.status}`);

/** Public key to name in a pairing request. Prefers the key this inbox already serves on its card. */
export async function publicIdentityForConnect() {
	let local = null;
	const ensureLocal = () => local || (local = loadOrCreateLocalIdentity());
	const base = baseUrl(), tok = C.get("A2A_OWNER_TOKEN");
	if (!base || !tok) return ensureLocal().publicKey;
	let got;
	try { got = await ownerCall("GET", "/owner/identity"); }
	catch { return ensureLocal().publicKey; }
	if (!got) return ensureLocal().publicKey;
	if (got.status === 200 && got.data && typeof got.data.publicKey === "string" && got.data.publicKey) {
		const file = IDENTITY_FILE();
		if (fs.existsSync(file)) {
			try {
				const cur = JSON.parse(fs.readFileSync(file, "utf8"));
				if (cur.publicKey && cur.publicKey !== got.data.publicKey)
					console.error("note: the local pairing identity differs from this A2A endpoint. connect uses the endpoint's identity, which is the one its card can prove.");
			} catch { /* unreadable local file: the endpoint key still wins */ }
		}
		return got.data.publicKey;
	}
	if (got.status === 200 && got.data && got.data.publicKey == null) {
		const ident = ensureLocal();
		try {
			const put = await ownerCall("PUT", "/owner/identity", { publicKey: ident.publicKey, privateKey: ident.privateKey });
			if (put && put.status === 200 && put.data && put.data.publicKey) return put.data.publicKey;
		} catch { /* the request still carries the local public key */ }
		return ident.publicKey;
	}
	return ensureLocal().publicKey;
}

async function requireIdentityOnWorker() {
	const base = baseUrl(), tok = C.get("A2A_OWNER_TOKEN");
	if (!base || !tok) die(`A2A_BASE_URL / A2A_OWNER_TOKEN missing (run \`${CLI} init\` or edit ${C.CONFIG_FILE})`);
	let got;
	try { got = await ownerCall("GET", "/owner/identity"); }
	catch (e) { die(`could not reach this A2A endpoint: ${e?.message || e}`); }
	if (!got || got.status === 404) die(`this A2A endpoint's Worker predates address announcements: run \`${CLI} deploy\` first`);
	if (got.status !== 200) die(`could not read the pairing identity: ${ownerError(got)}`);
	if (got.data && got.data.publicKey) return got.data.publicKey;
	const ident = loadOrCreateLocalIdentity();
	const put = await ownerCall("PUT", "/owner/identity", { publicKey: ident.publicKey, privateKey: ident.privateKey });
	if (!put || put.status !== 200) die(`could not install the pairing identity: ${put ? ownerError(put) : "no answer"}`);
	return put.data.publicKey;
}

/** The local peer that `peers sync ALIAS` would upload, or null: unknown alias, no token, or pinned local encryption. */
function localSyncable(alias) {
	const pe = C.loadPeers()[alias];
	if (!pe || pe.sealed || fs.existsSync(path.join(C.CONFIG_DIR, "encryption", "state.sqlite"))) return null;
	const token = peerToken(pe.token_env);
	return token && typeof pe.url === "string" ? { url: pe.url.replace(/\/$/, ""), token } : null;
}

/** #473: announcing needs the peer's URL and token on the Worker. Upload the local peer first, exactly as
 *  `peers sync ALIAS` does, when the Worker lacks it (`force`: its stored token cannot be read). */
async function syncBeforeAnnounce(alias, force = false) {
	const local = localSyncable(alias);
	if (!local) return false;
	if (!force) {
		const listed = await ownerCall("GET", "/owner/outbound-peers");
		if (!listed || listed.status !== 200 || !Array.isArray(listed.data)) return false;
		if (listed.data.some((row) => row && row.alias === alias && row.has_token)) return false;
	}
	const put = await ownerCall("PUT", `/owner/outbound-peers/${encodeURIComponent(alias)}`, local);
	if (!put || put.status !== 200) die(`could not sync ${alias} before announcing: ${put ? ownerError(put) : "no answer"}. Run ${CLI} peers sync ${alias}, then announce again.`);
	console.error(`synced ${alias} to this A2A endpoint first (as peers sync ${alias} does): its token is stored encrypted on the Worker`);
	return true;
}

export async function announce(o = {}) {
	if (!!o.to === !!o.all) die(`usage: ${CLI} peer announce (--to <alias> | --all) [--reissue] [--json]`);
	if (o.reissue && (o.all || !o.to)) die("--reissue needs --to <alias>");
	if (o.to !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(o.to)) die("--to must be a peer alias");
	await requireIdentityOnWorker();
	const body = o.all ? { all: true } : { to: o.to, ...(o.reissue ? { reissue: true } : {}) };
	const synced = o.to ? await syncBeforeAnnounce(o.to) : false;
	let r = await ownerCall("POST", "/owner/peers/announce", body);
	if (!r || r.status !== 200) die(`could not announce this address: ${r ? ownerError(r) : "no answer"}`);
	let results = Array.isArray(r.data.results) ? r.data.results : [];
	// A token saved before an owner-token rotation cannot be read on the Worker: re-upload it once and retry.
	if (o.to && !synced && results.length === 1 && results[0].status === "failed" && /can't be read/.test(String(results[0].detail || "")) && await syncBeforeAnnounce(o.to, true)) {
		r = await ownerCall("POST", "/owner/peers/announce", body);
		if (!r || r.status !== 200) die(`could not announce this address: ${r ? ownerError(r) : "no answer"}`);
		results = Array.isArray(r.data.results) ? r.data.results : [];
	}
	if (results.length === 1 && results[0].alias === "*") die(results[0].detail || "could not announce this address");
	if (o.all) {
		const announced = new Set(results.map((row) => row.alias));
		const skipped = Object.keys(C.loadPeers()).filter((alias) => !announced.has(alias));
		if (skipped.length) console.error(`not announced (not synced to this A2A endpoint): ${skipped.join(", ")}. Run ${CLI} peer announce --to ALIAS for each; it syncs the peer first.`);
	}
	if (o.json) return console.log(JSON.stringify({ results }));
	if (!results.length) return console.log("No synced peer to announce to. Run peers sync after connect.");
	for (const row of results) {
		const host = row.host ? ` (${sanitizeUntrusted(row.host, { singleLine: true })})` : "";
		console.log(`${sanitizeUntrusted(row.alias, { singleLine: true })}${host}: ${sanitizeUntrusted(row.status, { singleLine: true })}${row.detail ? ` — ${sanitizeUntrusted(row.detail, { singleLine: true })}` : ""}`);
	}
}

export async function forward(o = {}) {
	const base = baseUrl(), tok = C.get("A2A_OWNER_TOKEN");
	if (!base || !tok) die(`A2A_BASE_URL / A2A_OWNER_TOKEN missing (run \`${CLI} init\` or edit ${C.CONFIG_FILE})`);
	if (o.off) {
		const r = await ownerCall("DELETE", "/owner/address-forward");
		if (!r || r.status === 404) die(`this A2A endpoint's Worker predates address forwarding: run \`${CLI} deploy\` first`);
		if (r.status !== 200) die(`could not clear the grace forward: ${ownerError(r)}`);
		return console.log("grace forward cleared");
	}
	if (!o.to) die(`usage: ${CLI} peer forward --to <card-url> [--hours N] | ${CLI} peer forward --off`);
	let hours;
	if (o.hours !== undefined) {
		if (!/^\d{1,4}$/.test(String(o.hours))) die("--hours must be a whole number from 1 to 720 (default 168)");
		hours = Number(o.hours);
	}
	const r = await ownerCall("PUT", "/owner/address-forward", { cardUrl: o.to, ...(hours ? { hours } : {}) });
	if (!r || r.status === 404) die(`this A2A endpoint's Worker predates address forwarding: run \`${CLI} deploy\` first`);
	if (r.status !== 200) die(`could not set the grace forward: ${ownerError(r)}`);
	const until = r.data.until || "";
	if (o.json) return console.log(JSON.stringify({ cardUrl: r.data.cardUrl, until }));
	console.log(`grace forward to ${r.data.cardUrl}${until ? ` until ${until}` : ""}`);
}
