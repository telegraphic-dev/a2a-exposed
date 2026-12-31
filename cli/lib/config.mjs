// Config storage: ~/.config/a2a-exposed/config.env (chmod 600) + peers.json.
// Environment variables always override values from config.env.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** <base>/a2a-exposed (base: $XDG_CONFIG_HOME or ~/.config). */
export function defaultConfigDir(base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")) {
	return path.join(base, "a2a-exposed");
}

export const CONFIG_DIR = path.resolve(process.env.A2A_CONFIG_DIR || defaultConfigDir());
export const NON_DEFAULT_CONFIG = CONFIG_DIR !== path.resolve(defaultConfigDir());
/** POSIX shell word; never interpolate paths as shell syntax. */
export const shellQuote = (value) => /^[A-Za-z0-9_./:@+,-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
export const DEFAULT_CLI_COMMAND = "npx -y a2a-exposed@latest";
export const CLI_COMMAND = DEFAULT_CLI_COMMAND + (NON_DEFAULT_CONFIG ? ` --config-dir ${shellQuote(CONFIG_DIR)}` : "");
export const CONFIG_FILE = path.join(CONFIG_DIR, "config.env");
export const PEERS_FILE = path.join(CONFIG_DIR, "peers.json");

export function parseEnv(text) {
	const out = {};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!m) continue;
		let v = m[2];
		if (v.startsWith('"')) {
			try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
		} else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1);
		out[m[1]] = v;
	}
	return out;
}

export function serializeEnv(obj) {
	const lines = ["# a2a-exposed config (contains secrets: keep chmod 600, never commit)"];
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined || v === null) continue;
		const s = String(v);
		lines.push(`${k}=${/^[A-Za-z0-9_./:@+,-]*$/.test(s) ? s : JSON.stringify(s)}`);
	}
	return lines.join("\n") + "\n";
}

let cache = null;
export function fileConfig() {
	if (cache) return cache;
	try { cache = parseEnv(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { cache = {}; }
	return cache;
}

/** Value from the environment, else config.env, else default. */
export function get(key, dflt = "") {
	const e = process.env[key];
	if (e !== undefined && e !== "") return e;
	const f = fileConfig()[key];
	return f !== undefined && f !== "" ? f : dflt;
}

/** Config type, without network or Cloudflare calls. Partial self-hosted metadata stays self-hosted. */
export function deploymentKind() {
	if (get("A2A_WORKER_NAME") || get("A2A_D1_ID")) return "self-hosted";
	return get("A2A_BASE_URL") && get("A2A_OWNER_TOKEN") ? "hosted" : "none";
}

/** Resolve a control credential with the origin from the same source.
 * A partial environment override must never borrow saved credentials.
 */
export function controlSession(env = process.env, saved = fileConfig()) {
	const source = env.CONTROL_URL || env.CONTROL_TOKEN ? env : saved;
	return { origin: source.CONTROL_URL || "", token: source.CONTROL_TOKEN || "" };
}

function ensureDir() {
	fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(CONFIG_DIR);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error(`refusing to use non-directory config path: ${CONFIG_DIR}`);
	}
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error(`refusing to use config directory not owned by current user: ${CONFIG_DIR}`);
	}
	fs.chmodSync(CONFIG_DIR, 0o700);
}

function writePrivate(file, data) {
	ensureDir();
	const tmp = `${file}.${crypto.randomBytes(12).toString("hex")}.tmp`;
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
	const fd = fs.openSync(tmp, flags, 0o600);
	try {
		fs.writeFileSync(fd, data, "utf8");
		fs.fchmodSync(fd, 0o600);
	} catch (err) {
		try { fs.closeSync(fd); } catch { /* ignore */ }
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw err;
	}
	fs.closeSync(fd);
	try {
		fs.renameSync(tmp, file);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw err;
	}
}

/** Merge updates into config.env (undefined values are left alone, null removes the key). */
export function saveConfig(updates) {
	const cur = { ...fileConfig() };
	for (const [k, v] of Object.entries(updates)) {
		if (v === undefined) continue;
		if (v === null) delete cur[k];
		else cur[k] = String(v);
	}
	writePrivate(CONFIG_FILE, serializeEnv(cur));
	cache = cur;
}

/**
 * Unfinished hosted setup approvals, one file per request (origin, scope, machine), so that starting another login
 * keeps the first one's code. They hold device codes, so they are private like config.env and never printed.
 */
const PENDING_LOGIN = /^hosted-login-[a-f0-9]{64}\.json$/;
const pendingLoginFile = ({ origin, scope, machine }) =>
	path.join(CONFIG_DIR, `hosted-login-${crypto.createHash("sha256").update(JSON.stringify([origin, scope, machine])).digest("hex")}.json`);
const readPendingLogin = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")) || null; } catch { return null; } };

export const loadPendingLogin = (request) => readPendingLogin(pendingLoginFile(request));

/** Origins that still wait for an approval of this machine and these scopes. */
export function pendingLoginOrigins({ scope, machine }) {
	let names = [];
	try { names = fs.readdirSync(CONFIG_DIR).filter((name) => PENDING_LOGIN.test(name)); } catch { /* no config directory yet */ }
	const waiting = names.map((name) => readPendingLogin(path.join(CONFIG_DIR, name)))
		.filter((p) => p?.expires_ms > Date.now() && p.scope === scope && p.machine === machine && typeof p.origin === "string");
	return [...new Set(waiting.map((p) => p.origin))];
}

/** Save the approval of one request, or drop it when `pending` is null. Expired ones of other requests are removed. */
export function savePendingLogin(request, pending) {
	const file = pendingLoginFile(request);
	if (!pending) return fs.rmSync(file, { force: true });
	writePrivate(file, JSON.stringify(pending) + "\n");
	for (const name of fs.readdirSync(CONFIG_DIR)) {
		const other = path.join(CONFIG_DIR, name);
		if (PENDING_LOGIN.test(name) && other !== file && !(readPendingLogin(other)?.expires_ms > Date.now())) fs.rmSync(other, { force: true });
	}
}

export function loadPeers() {
	try { return JSON.parse(fs.readFileSync(PEERS_FILE, "utf8")) || {}; } catch { return {}; }
}

export function savePeers(peers) {
	writePrivate(PEERS_FILE, JSON.stringify(peers, null, 2) + "\n");
}

/** Set (non-empty) both in the environment and in config.env, with different values: get() returns the environment's. */
export function envOverridesFile(key) {
	const e = process.env[key], f = fileConfig()[key];
	return !!e && !!f && e !== f;
}

export const peerTokenVar = (alias) => `PEER_${alias.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;
