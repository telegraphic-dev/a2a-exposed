// Hosted setup credentials never leave their origin or appear in command output.
import fs from "node:fs";
import * as C from "./config.mjs";
import { controlOrigin, deviceLogin } from "./account.mjs";
import { CliError, upstreamUrlProblem } from "./a2a.mjs";
import { networkProblem } from "./net.mjs";

export const SETUP_SCOPES = ["agents:read", "agents:create", "agents:owner-token", "wake:write", "wake:test", "upstream:write", "upstream:test", "secure-link:create"];
/** The hosted service when neither an option nor a saved login names one. */
const DEFAULT_ORIGIN = "https://stringphone.app";
/** The same service's earlier address. Its saved logins stay on it, and agents can have their address on either one. */
const EARLIER_ORIGIN = "https://a2a.exposed";
/** An agent as `hosted list` shows it: its name, or its full address (NAME.DOMAIN) when the name alone is not enough. */
const AGENT = /^[a-z0-9][a-z0-9-]{2,30}[a-z0-9](?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){0,4}$/;
const AMBIGUOUS = "More than one of your agents has that name. Pass its full address from hosted list --json: --agent NAME.DOMAIN.";
const SETUP_UNSUPPORTED = "This service does not expose scoped hosted setup capabilities. Check the --control-url service origin. Use the service dashboard to create an agent and configure Wake settings, or hosted MCP create_agent/set_wake with human confirmation and secret entry. Do not run init or deploy to repair a hosted address; no setup approval was requested.";
const NEXT = "Run hosted capabilities --json to list scopes and presets; login --machine NAME --scopes SCOPES to approve setup. Use the same --config-dir DIR for login and subsequent hosted commands.";
// The CLI has no delete command: name the dashboard Agents page and the plan page on the same service.
const limitRecovery = origin => `This CLI cannot delete agents. To free a slot, open ${origin}/app, select an unused hosted agent and choose Delete this agent in its Danger zone. Plan limits are at ${origin}/pricing. Run hosted capacity --json again before hosted create; a deleted agent can take a moment to free its slot.`;
const LIMIT_CREATE = origin => `The account is at its hosted agent limit, so no agent was created. ${limitRecovery(origin)}`;
const fail = (code, next) => { const error = new CliError(next); error.result = { ok: false, code, next }; throw error; };
const printable = value => typeof value === "string" && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);

function retryAfter(response, data) {
	const header = response.headers.get("retry-after");
	let seconds;
	if (header && /^\d+$/.test(header)) seconds = Number(header);
	else if (header && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) {
		const date = Date.parse(header);
		if (Number.isFinite(date)) seconds = Math.max(0, Math.ceil((date - Date.now()) / 1000));
	}
	if (Number.isSafeInteger(seconds) && seconds >= 0) return seconds;
	return Number.isSafeInteger(data.retry_after) && data.retry_after >= 0 ? data.retry_after : undefined;
}

export function setupSession(env = process.env, saved = C.fileConfig()) {
	const source = env.HOSTED_SETUP_URL || env.HOSTED_SETUP_TOKEN ? env : saved;
	return { origin: controlOrigin(source.HOSTED_SETUP_URL), token: source.HOSTED_SETUP_TOKEN || "" };
}

function originFor(o = {}) {
	const origin = controlOrigin(o["control-url"] || setupSession().origin || C.controlSession().origin || DEFAULT_ORIGIN);
	if (!origin) fail("control_url", "--control-url must be an HTTPS origin without a path or credentials.");
	return origin;
}

async function request(origin, path, { token = "", method = "GET", body, fetchImpl = fetch } = {}) {
	let response, data;
	const discovery = method === "GET" && path === "/api/v1/setup/capabilities";
	const wakeRequest = /^\/api\/v1\/agents\/[^/]+\/wake(?:\/(?:test|confirm|relay(?:\/(?:test|reference))?))?$/.test(path);
	const noRepeat = "Do not repeat a create request until hosted list confirms its result.";
	try {
		response = await fetchImpl(`${origin}${path}`, {
			method, redirect: "error", signal: AbortSignal.timeout(30_000),
			headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	} catch (error) {
		const problem = networkProblem(error, origin);
		const next = `${problem.message} No answer was received, so hosted setup did not run. Check the network and try again. ${noRepeat}`;
		const failure = new CliError(next);
		failure.result = { ok: false, code: "unavailable", next, network: problem.code };
		throw failure;
	}
	if (!(discovery && response.status === 404)) {
		try { data = await response.json(); }
		catch {
			if (wakeRequest && [401, 403, 404].includes(response.status)) data = {};
			else fail("unavailable", `Hosted setup answered HTTP ${response.status} without JSON. Check the service and try again. ${noRepeat}`);
		}
	}
	if (discovery && response.status === 404) fail("unsupported", SETUP_UNSUPPORTED);
	if (!data || typeof data !== "object" || Array.isArray(data)) fail("invalid_response", "The hosted service returned an invalid setup response.");
	if (!response.ok && path.includes("/wake/relay")) {
		const known = ["ambiguous_agent", "invalid_grant", "insufficient_scope", "conflict", "invalid_reference", "confirmation", "offline", "unavailable", "not_found", "draft", "body", "local_http", "timeout", "busy", "uncertain", "stale_enrollment", "revoked"];
		const supplied = typeof data.error === "string" ? data.error : data.code;
		const code = known.includes(supplied) ? supplied : `http_${response.status}`;
		const next = code === "ambiguous_agent" ? AMBIGUOUS : "Relay setup was refused or unconfirmed. Run relay wake status --agent NAME --json and hosted capabilities --json, then check the receiver and approved scopes. A receipt may be spent; do not automatically repeat a test or save.";
		const error = new CliError(next);
		error.result = { ok: false, code, next, ...(Number.isInteger(data.localStatus) && data.localStatus >= 100 && data.localStatus <= 599 ? { localStatus: data.localStatus } : {}) };
		throw error;
	}
	if (!response.ok) {
		if (wakeRequest && [401, 403, 404].includes(response.status)) {
			const code = ["invalid_grant", "insufficient_scope"].includes(data.error) ? data.error : `http_${response.status}`;
			fail(code, response.status === 404
				? "This service does not expose the hosted wake API for this agent. Check --control-url and the selected agent; use dashboard Wake settings or hosted MCP set_wake. No settings were changed."
				: "Hosted wake access was refused. Check that A2A_BASE_URL and A2A_OWNER_TOKEN belong to the same agent and service, or approve the required setup scopes. Use dashboard Wake settings or hosted MCP set_wake if needed. No settings were changed.");
		}
		if (response.status === 429 && data.error === "too_many_references") {
			const seconds = retryAfter(response, data);
			const next = seconds === undefined
				? "Wait for an unused reference to expire before running wake prepare again; no automatic retry was made."
				: `Wait ${seconds} seconds before running wake prepare again with a new --reference-file; no automatic retry was made.`;
			// Retain the capacity message, but never reflect arbitrary service text or credentials.
			const message = typeof data.message === "string" && /^This setup grant has \d{1,10} unused references\. Wait \d{1,10} seconds before uploading another draft\.$/.test(data.message) ? data.message : undefined;
			const error = new CliError(next);
			error.result = { ok: false, code: "too_many_references", next, ...(message ? { message } : {}), ...(seconds === undefined ? {} : { retry_after: seconds }) };
			throw error;
		}
		const known = ["ambiguous_agent", "taken", "limit", "invalid_name", "reserved_name", "invalid_grant", "insufficient_scope", "conflict", "unavailable", "not_found", "test", "signing", "unreadable", "preset", "url", "header", "access", "invalid_reference", "body", "confirmation", "offline", "draft", "not_configured", "key", "relay_browser_required"];
		const code = known.includes(data.error) ? data.error : `http_${response.status}`;
		const next = code === "insufficient_scope" && path === "/api/v1/tenants" ? 'Creating an agent requires agents:create and agents:owner-token. Run hosted capabilities --json, then login --machine NAME --scopes "agents:create agents:owner-token" using the same --config-dir DIR as hosted create.'
			: code === "not_configured" ? "No agent address is saved. Run hosted upstream preview --agent NAME --json, then hosted upstream set with its version and explicit credentials before verifying."
			: code === "ambiguous_agent" ? AMBIGUOUS
			: code === "taken" || code === "reserved_name" ? "Choose another --name using hosted names --name NAME --json before creating."
			: code === "limit" ? LIMIT_CREATE(origin)
			: code === "conflict" && path.includes("/upstream") ? "Upstream settings changed. Run hosted upstream preview --agent NAME --json, then repeat with its explicit --version."
			: code === "conflict" ? "Wake settings changed. Run wake preview --json, then test the draft again."
			: code === "relay_browser_required" ? "This agent's wake goes through the relay connector, so this command does not apply. Read it with relay wake status --agent NAME --json, and change it with relay wake test and save. Nothing was changed."
			: code === "key" ? "This preset needs the credential its receiver checks. Pass --key-file or --key-env (hermes and openbot: --hmac-secret-file or --hmac-secret-env) from protected storage, then test again. Saved settings were not changed."
			: code === "invalid_reference" ? "The wake reference was already used, expired or does not match this draft. Run wake prepare again with the draft inputs and a new --reference-file."
			: code === "invalid_grant" || code === "insufficient_scope" ? NEXT
			: "Hosted setup refused the request. Run hosted capabilities --json and check the inputs; no automatic retry was made.";
		fail(code, next);
	}
	return data;
}

export async function capabilities(o = {}) {
	const data = await request(originFor(o), "/api/v1/setup/capabilities");
	if (!Array.isArray(data.scopes) || !Array.isArray(data.wake?.presets)) fail("unsupported", SETUP_UNSUPPORTED);
	return { ok: true, code: "capabilities", next: "Select explicit scopes and a wake preset from this listing.", scopes: data.scopes.filter(s => SETUP_SCOPES.includes(s)), presets: data.wake.presets.filter(s => /^[a-z-]+$/.test(s)), upstream: data.upstream?.configuration === true && data.upstream?.verify === true, preflight: data.preflight === true, secret_reference: data.wake.secret_reference === true, browser_confirm: data.wake.browser_confirm === true, relay: data.wake.relay === true, wake_removal: data.wake.removal === true, verified_import: data.wake.verified_import === true, secure_link_create: data.wake.secure_link_create === true };
}

export async function login(o = {}) {
	const machine = o.machine || "";
	if (!machine.trim() || machine.length > 80 || !printable(machine)) fail("machine", "Pass --machine NAME (1–80 printable characters). " + NEXT);
	const scopes = [...new Set(String(o.scopes || "").split(/[ ,]+/).filter(Boolean))];
	if (!scopes.length || scopes.some(s => !SETUP_SCOPES.includes(s))) fail("scope", "Pass --scopes with choices from hosted capabilities --json.");
	const scope = scopes.join(" ");
	// Without --control-url, finish the login that already waits for its approval instead of starting one elsewhere.
	const waiting = o["control-url"] ? [] : C.pendingLoginOrigins({ scope, machine: machine.trim() });
	const origin = originFor(waiting.length === 1 ? { "control-url": waiting[0] } : o);
	const available = await capabilities({ "control-url": origin });
	if (scopes.some(s => !available.scopes.includes(s))) fail("unsupported_scope", NEXT);
	const request = { origin, scope, machine: machine.trim() };
	const result = await deviceLogin({
		controlUrl: origin, scope: request.scope, machine: request.machine, wait: !o["no-wait"],
		pending: { load: () => C.loadPendingLogin(request), save: pending => C.savePendingLogin(request, pending) }, save: updates => C.saveConfig(updates),
	}).catch(error => fail("login_failed", error instanceof CliError ? error.message : C.loadPendingLogin(request)
		? "Sign-in did not finish. Run the same login command again; it continues with the same code."
		: "Sign-in did not finish and its code is not saved. Check that the config directory is writable, then run login again for a new approval."));
	const again = `${C.CLI_COMMAND} login --control-url ${C.shellQuote(origin)} --machine=${C.shellQuote(request.machine)} --scopes "${scope}" --no-wait --json`;
	if (result.pending) return {
		ok: true, code: "authorization_pending", next: `Show the human the link, the code, the machine and the scopes. After they approve, and before the code expires, run: ${again}`,
		control_url: origin, machine: machine.trim(), scopes, user_code: result.userCode, verification_uri_complete: result.verificationUrl, expires_in: result.expiresIn,
	};
	return { ok: true, code: "approved", next: "Run hosted list --json, then hosted create --name NAME --json.", control_url: origin };
}

function accountCredential(o) {
	const session = setupSession(), origin = originFor(o);
	if (!session.token || session.origin !== origin) fail("login_required", NEXT);
	return { origin, token: session.token };
}

export async function list(o = {}) {
	const { origin, token } = accountCredential(o);
	const data = await request(origin, "/api/v1/tenants", { token });
	if (!Array.isArray(data.tenants)) fail("invalid_response", "The service did not return an agent listing.");
	return { ok: true, code: "agents", next: "This listing contains hosted agents only; Cloudflare-linked Workers remain in dashboard Your agents. Select an agent, or run hosted create --name NAME --json.", agents: data.tenants.map(row => ({ name: String(row.name || ""), status: String(row.status || ""), version: row.version })) };
}

export async function names(o = {}) {
 const name = String(o.name || "").trim().toLowerCase();
 if (!/^[a-z0-9][a-z0-9-]{2,30}[a-z0-9]$/.test(name)) fail("invalid_name", "Pass one explicit --name of 4–32 letters, numbers or hyphens, starting and ending with a letter or number. Use hosted names --name NAME --json before approving setup.");
 const origin = originFor(o);
 if (!(await capabilities(o)).preflight) fail("unsupported", "This service does not expose name preflight. Use hosted capabilities --json or the website.");
 const data = await request(origin, `/api/v1/setup/name?name=${encodeURIComponent(name)}`);
 if (data.name !== name || typeof data.available !== "boolean" || !["available", "invalid_name", "reserved_name", "taken"].includes(data.reason) || data.available !== (data.reason === "available")) fail("invalid_response", "The service did not return a valid name availability result. No creation was attempted.");
 return { ok: true, code: "name_availability", name, available: data.available, reason: data.reason, next: data.available ? "This name is available now, without a reservation. Run hosted capacity --json before hosted create --name NAME --json." : "Choose another --name and repeat hosted names --name NAME --json before requesting creation access." };
}

export async function capacity(o = {}) {
 const { origin, token } = accountCredential(o);
 if (!(await capabilities(o)).preflight) fail("unsupported", "This service does not expose capacity preflight. Use hosted capabilities --json or the website.");
 const data = await request(origin, "/api/v1/setup/capacity", { token });
 const count = value => Number.isSafeInteger(value) && value >= 0;
 if (!(data.limit === null || count(data.limit)) || !count(data.used) || !(data.remaining === null || count(data.remaining)) || data.remaining !== (data.limit === null ? null : Math.max(0, data.limit - data.used)) || data.can_create !== (data.remaining === null || data.remaining > 0)) fail("invalid_response", "The service did not return valid account capacity. No creation was attempted.");
 return { ok: true, code: "capacity", limit: data.limit, used: data.used, remaining: data.remaining, can_create: data.can_create, next: data.can_create ? "This is a read-only snapshot. Check hosted names --name NAME --json, then explicitly approve creation scopes if needed and run hosted create --name NAME --json." : `The account has no room for another hosted agent. ${limitRecovery(origin)}` };
}

export async function create(o = {}) {
	const name = String(o.name || "").trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{2,30}[a-z0-9]$/.test(name)) fail("invalid_name", "Pass --name with 4–32 letters, numbers or hyphens, starting and ending with a letter or number. Run hosted list --json first.");
	// Never replace an existing deployment or an environment-selected credential.
	if (C.get("A2A_BASE_URL") || C.get("A2A_OWNER_TOKEN") || C.get("A2A_WORKER_NAME") || C.get("A2A_D1_ID")) fail("config_in_use", "Use --config-dir with a separate directory for the new agent; keep the existing deployment configuration.");
	const { origin, token } = accountCredential(o);
 const service = await capabilities(o);
 if (service.preflight) {
  const available = await names(o);
  if (!available.available) fail(available.reason, "Choose a name with hosted names --name NAME --json before creating.");
  if (!(await capacity(o)).can_create) fail("limit", LIMIT_CREATE(origin));
 }
	const before = await list(o);
	if (before.agents.some(row => row.name === name && row.status !== "deleted")) fail("taken", "That name already belongs to this account. Select it from hosted list --json or choose another --name.");
	const data = await request(origin, "/api/v1/tenants", { token, method: "POST", body: { name } });
	const base = data.base_url || data.public_url;
	if (data.name !== name || !/^a2aot_[A-Za-z0-9_-]{43}$/.test(data.owner_token || "") || !controlOrigin(base)) fail("invalid_response", "Creation returned an invalid credential response. Check hosted list --json before retrying; the agent may already exist.");
	try { C.saveConfig({ A2A_BASE_URL: base, A2A_OWNER_TOKEN: data.owner_token, HOSTED_AGENT_NAME: name, HOSTED_SETUP_URL: origin }); }
	catch { fail("credential_save", "The agent was created, but its one-time credential could not be saved. Do not create it again. Use the agent's account page to recover access."); }
	return { ok: true, code: "created", next: `Run wake request --agent ${name} --url URL --preset P --json, then give the owner the printed link: they paste only the webhook key there. Never ask for the key in chat.`, name, base_url: base };
}

function secret(o, name, envName = "") {
	const file = o[`${name}-file`], env = o[`${name}-env`], stdin = name === "key" && o["key-stdin"];
	if ([file, env, stdin].filter(Boolean).length > 1) fail("secret_source", `Choose one --${name}-file or --${name}-env${name === "key" ? " or --key-stdin" : ""}.`);
	let value = "";
	try {
		if (file) {
			const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			try {
				const stat = fs.fstatSync(fd);
				if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 4098 || process.getuid && stat.uid !== process.getuid()) fail("secret_file", `--${name}-file needs an owner-readable regular protected file (chmod 600), at most 4098 bytes.`);
				value = fs.readFileSync(fd, "utf8").replace(/\r?\n$/, "");
			} finally { fs.closeSync(fd); }
		} else if (stdin) {
			if (process.stdin.isTTY) fail("secret_stdin", "Pipe the key on stdin; terminal prompts are not supported.");
			value = fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
		} else value = env || envName ? process.env[env || envName] || "" : "";
	} catch (error) { if (error.result) throw error; fail("secret_file", `Could not read --${name}-file; check its path and permissions.`); }
	if (!printable(value) || ((file || env || stdin) && !value)) fail("secret_input", `The ${name} credential must contain 1–4096 printable characters.`);
	return value;
}

function wakeCredential(o, preferOwner = false) {
	const origin = originFor(o), session = setupSession();
	let name = o.agent || C.get("HOSTED_AGENT_NAME");
	// Deployment halves come from one source, independently of setup selection.
	const saved = C.fileConfig();
	const source = process.env.A2A_BASE_URL || process.env.A2A_OWNER_TOKEN ? process.env : saved;
	const owner = source.A2A_OWNER_TOKEN || "", base = source.A2A_BASE_URL || "";
	if (!name && base) { try { name = new URL(base).hostname.split(".")[0]; } catch {} }
	if (!AGENT.test(name || "")) fail("agent", "Pass --agent NAME selected from hosted list --json.");
	// An explicit agent must not borrow a different agent's owner token.
	let ownerOrigin = "";
	if (controlOrigin(base)) {
		const parsed = new URL(base);
		const bare = name.split(".")[0];
		if (parsed.hostname === name || (name === bare && parsed.hostname.startsWith(`${name}.`))) ownerOrigin = controlOrigin(`${parsed.protocol}//${parsed.host.slice(bare.length + 1)}`);
	}
	// Both addresses are one service, and a login on either can create agents on the other. The owner token still goes
	// only to its agent's own domain.
	const services = [DEFAULT_ORIGIN, EARLIER_ORIGIN];
	const ownerMatches = owner && ownerOrigin && (ownerOrigin === origin || (services.includes(origin) && services.includes(ownerOrigin)));
	const token = preferOwner && ownerMatches ? owner : session.origin === origin && session.token ? session.token : ownerMatches ? owner : "";
	if (!token) fail("login_required", NEXT);
	return { origin: token === owner ? ownerOrigin : origin, token, name };
}

// A webhook path or query may contain its credential. Show only the public destination.
function previewUrl(value) {
 try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? `${url.origin}${url.pathname === "/" ? "/" : "/…"}` : ""; }
 catch { return ""; }
}

export async function status(o = {}) {
	if (!AGENT.test(o.agent || "")) fail("agent", "Pass --agent NAME selected from hosted list --json.");
	const preview = await wake("preview", o);
	return { ...preview, code: "status", agent: o.agent, next: preview.configured
		? "Wake settings are configured. Run wake test --agent NAME with explicit draft inputs to check delivery."
		: "No webhook is configured. Select a preset from hosted capabilities --json, then prepare a wake draft, or use polling." };
}

export async function wake(sub, o = {}) {
	if (Object.keys(o).some(key => /^access-client-(?:id|secret)(?:-|$)/.test(key))) fail("access_options_removed", "Hosted wake Access credential options were removed. Run hosted capabilities --json, then use Import your existing tunnel or Create secure link in dashboard Wake settings. Facade hosted upstream options are unchanged.");
	if (!["preview", "test", "set", "prepare", "remove", "unset", "request"].includes(sub)) fail("usage", "Use wake preview|test|set|prepare|remove|request. List presets with hosted capabilities --json.");
	if (sub === "request") return wakeRequest(o);
	// preview only reads the saved settings. A draft flag would be silently ignored, so refuse it before any request.
	if (sub === "preview" && Object.keys(o).some(key => !["agent", "json", "control-url"].includes(key))) fail("usage", "wake preview reads the saved settings only and takes just --agent, --control-url and --json. To try a draft, use wake test --agent NAME --url URL --preset P; wake set tests it, then saves it. Nothing was changed.");
	const removing = sub === "remove" || sub === "unset";
 const preparingRemoval = sub === "prepare" && o.clear === true;
 if (o.clear && !preparingRemoval) fail("usage", "Use wake prepare --clear for an MCP removal reference, or wake remove --version N. Run wake preview --json to list the current version.");
 if (removing || preparingRemoval) {
  if (o.url || o.preset || Object.keys(o).some(key => /^(?:key|hmac-secret|access-client)/.test(key))) fail("removal_inputs", "Omit draft settings and secrets when removing a wake. Run wake preview --json first.");
  if (!/^(0|[1-9][0-9]*)$/.test(String(o.version ?? "")) || !Number.isSafeInteger(Number(o.version))) fail("version", "Pass --version N selected from wake preview --agent NAME --json. Removal never selects a version automatically.");
 }
	if (sub === "prepare") {
		if (!o["reference-file"]) fail("reference_file", "Pass a new --reference-file FILE. The reference is saved mode 600 and never printed.");
		try { fs.lstatSync(o["reference-file"]); fail("reference_file", "Choose a new --reference-file path; existing files are never replaced."); }
		catch (error) { if (error.result) throw error; if (error.code !== "ENOENT") fail("reference_file", "Cannot inspect --reference-file; check its path and permissions."); }
	}
	let reference;
	if ((sub === "set" || removing) && (o["reference-file"] || o["reference-env"])) {
		if (o.url || o.preset || o["key-file"] || o["key-env"] || o["key-stdin"] || o["hmac-secret-file"] || o["hmac-secret-env"]) fail("reference_inputs", "Use a reference without draft overrides; it saves exactly the uploaded settings.");
		const next = "Run wake prepare --agent NAME with the draft inputs and a new --reference-file FILE, then use that protected reference with wake set. Existing files are never replaced.";
		try { reference = secret(o, "reference", ""); }
		catch (error) {
			if (error.result?.code === "secret_input") fail("invalid_reference", next);
			throw error;
		}
		if (!/^a2awr_[a-f0-9]{64}$/.test(reference)) fail("invalid_reference", next);
	}
	const { origin, token, name } = wakeCredential(o, sub !== "prepare" && !o["reference-file"] && !o["reference-env"]), path = `/api/v1/agents/${encodeURIComponent(name)}/wake`;
	const current = await request(origin, path, { token });
	if (!Number.isSafeInteger(current.version)) fail("invalid_response", "The service did not return a valid wake version. Saved settings were not changed.");
	if (sub === "preview") return { ok: true, code: "preview", next: "Test an explicit draft before saving.", version: current.version, preset: current.preset, configured: Boolean(current.url), key_header: ["hermes", "openbot"].includes(current.preset) ? "" : ["grok-bot", "claude-code", "openclaw-wake", "openclaw-agent", "mausbot"].includes(current.preset) ? "Authorization" : current.keyHeader || "Authorization", url: previewUrl(current.url) };
 if (removing || preparingRemoval) {
  const version = Number(o.version);
  if (version !== current.version) fail("conflict", "Wake settings changed. Run wake preview --agent NAME --json, review them, then repeat removal with its explicit --version.");
  const available = await capabilities({ "control-url": origin });
  if (!available.wake_removal || (preparingRemoval && !available.secret_reference)) fail("unsupported", "This service does not support this removal operation. Use the agent's Wake settings on the website.");
  if (preparingRemoval) {
   const prepared = await request(origin, `${path}/reference`, { token, method: "POST", body: { version, clear: true } });
   if (!/^a2awr_[a-f0-9]{64}$/.test(prepared.reference || "")) fail("invalid_response", "The service did not return a valid removal reference. No wake was removed.");
   try { fs.writeFileSync(o["reference-file"], prepared.reference + "\n", { mode: 0o600, flag: "wx" }); }
   catch { fail("reference_file", "Cannot create --reference-file. Choose a new path in a private directory; existing files are never replaced."); }
   return { ok: true, code: "prepared", version, next: "Within ten minutes, use MCP set_wake with clear: true and secretReference, or wake remove --version N --reference-file FILE. The reference is single-use and never printed." };
  }
  const result = await request(origin, path, { token, method: "DELETE", body: { version, ...(reference ? { secretReference: reference } : {}) } });
  const ok = result.ok === true && (result.removed === true || result.already_removed === true);
  return { ok, code: ok ? result.already_removed === true ? "already_removed" : "removed" : "failed", removed: result.removed === true, already_removed: result.already_removed === true, version: result.version, next: ok ? "Use polling to read messages." : "Read wake preview --json before retrying removal with an explicit --version." };
 }
	if (reference) {
		const result = await request(origin, path, { token, method: "PUT", body: { version: current.version, secretReference: reference } });
		return { ok: result.ok === true && result.saved === true, code: result.saved === true ? "saved" : "failed", saved: result.saved === true, next: result.saved === true ? "Check the receiver for the test wake." : "The reference is spent. Check saved settings before preparing another draft." };
	}
	const url = o.url || process.env.WAKE_WEBHOOK_URL || current.url;
	const preset = o.preset || current.preset || "generic";
	if (!url) fail("wake_unconfigured", "No hosted wake URL is configured. Run hosted capabilities --json to list presets, then wake set --preset P with WAKE_WEBHOOK_URL and protected wake credentials. Alternatively use dashboard Wake settings or hosted MCP set_wake; no settings were changed.");
	const problem = upstreamUrlProblem(url);
	if (problem) fail("url", "Pass --url with a public HTTPS webhook URL without credentials. Use polling if no public webhook is available.");
	const available = await capabilities({ "control-url": origin });
	if (!available.presets.includes(preset)) fail("preset", "Select --preset from hosted capabilities --json.");
	const draft = { version: current.version, url, preset, keyHeader: o["key-header"] ?? current.keyHeader ?? "", key: secret(o, "key"), hmacSecret: secret(o, "hmac-secret") };
	let body = draft;
	if (sub === "prepare" || (sub === "set" && available.secret_reference && token.startsWith("a2asg_"))) {
		if (!available.secret_reference) fail("unsupported", "This service does not support wake references. Use wake set or browser confirmation.");
		if (sub === "prepare" && !o["reference-file"]) fail("reference_file", "Pass a new --reference-file FILE. The reference is saved mode 600 and never printed.");
		const prepared = await request(origin, `${path}/reference`, { token, method: "POST", body: draft });
		if (!/^a2awr_[a-f0-9]{64}$/.test(prepared.reference || "")) fail("invalid_response", "The service did not return a valid reference. No wake was saved.");
		if (sub === "prepare") {
			try { fs.writeFileSync(o["reference-file"], prepared.reference + "\n", { mode: 0o600, flag: "wx" }); }
			catch { fail("reference_file", "Cannot create --reference-file. Choose a new path in a private directory; existing files are never replaced."); }
			return { ok: true, code: "prepared", next: "Use the protected reference with wake set --reference-file FILE, or MCP set_wake secretReference and the same draft settings, within ten minutes. It is single-use even when a test fails." };
		}
		body = { version: current.version, secretReference: prepared.reference };
	}
	const result = await request(origin, sub === "test" ? `${path}/test` : path, { token, method: sub === "test" ? "POST" : "PUT", body });
	// Do not print proofs, arbitrary service text, webhook URLs or unexpected fields.
	const code = typeof result.code === "string" && /^(?:[1-5][0-9]{2}|access-40[13]|none|timeout|tls|private|dns|dns-missing|transport-delivery|transport-native|transport-socket|cloudflare-target-unsupported|tunnel_down|imported-route-mismatch|connection|failed|unreadable|signing)$/.test(result.code) ? result.code : result.saved === true ? "saved" : "failed";
	const ok = result.ok === true && (sub !== "set" || result.saved === true);
	const recovery = {
  "tunnel_down": "The tunnel has no running connector. Start or restart cloudflared on the receiver machine, then test again. Do not re-import or rotate the Access secret.",
  "imported-route-mismatch": "The URL differs from the imported route. Use the exact imported URL or review its authorization in dashboard Wake settings; no re-import or test was performed.",
		"cloudflare-target-unsupported": "This hosted service cannot deliver to this Cloudflare-proxied webhook. Choose a supported public HTTPS route, polling, or an explicitly authorized self-hosted Worker; do not create another tunnel or weaken Access or hook authentication.",
		"transport-socket": "The hosted service could not connect using its public-HTTPS socket transport. Check hosted route compatibility before changing the receiver. An owner-created Cloudflare Tunnel can pass local checks and still be unreachable by this transport; do not weaken Access or hook authentication.",
		"dns": "The hosted service could not resolve the webhook hostname. Check its public DNS before testing again.",
		"dns-missing": "The hosted service could not resolve the webhook hostname. Check its public DNS before testing again.",
		"tls": "The hosted service could not establish TLS to the webhook. Check the hostname and certificate; keep HTTPS verification enabled.",
		"access-401": "Cloudflare Access refused the test. Check the selected Access service token and policy without disabling Access or hook authentication.",
		"access-403": "Cloudflare Access refused the test. Check the selected Access service token and policy without disabling Access or hook authentication.",
	};
 // Accept only the fixed selected-agent path; never render arbitrary service text or URLs.
 // The service may name the agent by its full address when only its name was given.
 const importAgent = /^\/app\/agents\/([^/?#]+)\/secure-link\?import=1$/.exec(String(result.recovery?.path))?.[1] ?? "";
 const importPath = AGENT.test(importAgent) && (importAgent === name || importAgent.startsWith(`${name}.`)) ? result.recovery.path : "";
 const importRecovery = !ok && result.saved === false && code === "cloudflare-target-unsupported"
  && result.recovery?.code === "verified-import" && Boolean(importPath);
 const recoveryUrl = importRecovery ? new URL(importPath, origin).href : "";
 return { ok, code, saved: result.saved === true, ...(recoveryUrl ? { recovery_url: recoveryUrl } : {}), next: ok ? sub === "set" ? "Check the receiver for the test wake." : "The draft passed. Run wake set with the same inputs to test and save." : `Saved settings were not changed. ${recoveryUrl ? `Import or manage your existing tunnel: ${recoveryUrl} — connect Cloudflare, check the exact route and confirm the Access service-token secret rotation (the old secret stops working). Then send one authenticated test wake and save. Keep Access and webhook authentication enabled; no import or retry was performed.` : recovery[code] || "Check the receiver, credentials and draft, then test again."}` };
}

/** What the owner does with a confirm link: copy only the secret, open the page, paste it there. */
export function wakeRequestNext(preset, link) {
	const signed = ["hermes", "openbot"].includes(preset);
	const secretName = signed ? "signing secret" : preset === "claude-code" ? "routine token" : "webhook key";
	return `Send the owner this link: ${link} . Ask them to copy only the ${secretName} from the webhook service (not the URL), open the link signed in to the same ${new URL(link).hostname} account, paste it and confirm. The page tests the wake, then saves it. Never ask for the ${secretName} in chat or put it on a command line. The link works once and expires in 10 minutes. Then run wake preview --agent NAME --json: a higher version means it was saved.`;
}

/** Ask the owner to enter the wake secret on a browser page. No secret is read, sent or printed. */
async function wakeRequest(o) {
	const allowed = new Set(["agent", "url", "preset", "key-header", "json", "control-url"]);
	if (Object.keys(o).some(key => /^(?:key-(?:file|env|stdin)|hmac-secret|reference|secret)/.test(key))) fail("secret_inputs", "wake request sends no secret. Omit --key-*, --hmac-secret-* and --reference-* options; the owner pastes the secret on the confirm page.");
	if (Object.keys(o).some(key => !allowed.has(key))) fail("usage", "Use wake request --agent NAME --url URL --preset P [--key-header H] [--json]. List agents with hosted list --json and presets with hosted capabilities --json.");
	const url = String(o.url || process.env.WAKE_WEBHOOK_URL || "");
	if (!url || upstreamUrlProblem(url)) fail("url", "Pass --url with the public HTTPS webhook URL (or set WAKE_WEBHOOK_URL). Use polling if no public webhook is available.");
	const preset = String(o.preset || "");
	if (!preset) fail("preset", "Pass --preset P selected from hosted capabilities --json.");
	const keyHeader = String(o["key-header"] ?? "");
	if (keyHeader && !printable(keyHeader)) fail("header", "--key-header must be printable.");
	const { origin, token, name } = wakeCredential(o, false);
	if (!token.startsWith("a2asg_")) fail("login_required", 'wake request needs a setup grant with wake:write. Run login --machine NAME --scopes "wake:write" with the same --config-dir. An owner token cannot request a confirmation.');
	const available = await capabilities({ "control-url": origin });
	if (!available.browser_confirm) fail("unsupported", "This service cannot create a wake confirmation page. Use hosted MCP set_wake or the agent's Wake settings on the website.");
	if (!available.presets.includes(preset)) fail("preset", "Select --preset from hosted capabilities --json.");
	const path = `/api/v1/agents/${encodeURIComponent(name)}/wake`;
	const current = await request(origin, path, { token });
	if (!Number.isSafeInteger(current.version)) fail("invalid_response", "The service did not return a valid wake version. No confirmation was requested.");
	const result = await request(origin, `${path}/confirm`, { token, method: "POST", body: { version: current.version, url, preset, ...(keyHeader ? { keyHeader } : {}) } });
	let link = "";
	try { const parsed = new URL(String(result.confirm_url || "")); if (parsed.origin === origin && /^\/app\/mcp\/confirm\/[0-9a-f]{32}$/.test(parsed.pathname) && !parsed.search && !parsed.hash) link = parsed.href; } catch {}
	if (result.ok !== true || !link) fail("invalid_response", "The service did not return a valid confirmation link. Nothing was saved.");
	return { ok: true, code: "confirm", saved: false, confirm_url: link, expires_in: Number.isSafeInteger(result.expires_in) ? result.expires_in : 600, version: current.version, preset, next: wakeRequestNext(preset, link) };
}

/** Hosted upstream configuration uses only scoped setup or this agent's owner credential. */
export async function upstream(sub, o = {}) {
	if (!["preview", "set", "clear", "verify"].includes(sub)) fail("usage", "Use hosted upstream preview|set|clear|verify --agent NAME --json. Select NAME with hosted list --json and scopes with hosted capabilities --json.");
	const allowed = new Set(["agent", "json", "control-url", ...(sub === "preview" ? [] : ["version"]), ...(sub === "set" ? ["url", "upstream-token-file", "upstream-token-env", "access-client-id-file", "access-client-id-env", "access-client-secret-file", "access-client-secret-env"] : [])]);
	if (Object.keys(o).some(key => !allowed.has(key))) fail("usage", "Use only the options for hosted upstream preview|set|clear|verify shown in --help; secret inputs belong only to set.");
	if (sub !== "preview" && (!/^(0|[1-9][0-9]*)$/.test(String(o.version ?? "")) || !Number.isSafeInteger(Number(o.version)))) fail("version", "Pass --version N from hosted upstream preview --agent NAME --json; no version is selected automatically.");
	let body = { version: Number(o.version) };
	if (sub === "set") {
		const url = String(o.url || "");
		if (!url || upstreamUrlProblem(url)) fail("url", "Pass --url with a public HTTPS A2A address; use hosted upstream clear to remove it.");
		body = { ...body, url, token: secret(o, "upstream-token", "UPSTREAM_TOKEN"), accessClientId: secret(o, "access-client-id", "UPSTREAM_ACCESS_CLIENT_ID"), accessClientSecret: secret(o, "access-client-secret", "UPSTREAM_ACCESS_CLIENT_SECRET") };
		if (Boolean(body.accessClientId) !== Boolean(body.accessClientSecret)) fail("access", "Supply both Access credentials through protected files or named environment variables. A new address requires both.");
	}
	const { origin, token, name } = wakeCredential(o, true);
	if (!(await capabilities({ "control-url": origin })).upstream) fail("unsupported", "This service does not expose upstream configuration. Run hosted capabilities --json before selecting an operation.");
	const path = `/api/v1/agents/${encodeURIComponent(name)}/upstream`;
	const current = await request(origin, path, { token });
	if (!Number.isSafeInteger(current.version) || typeof current.configured !== "boolean") fail("invalid_response", "No valid upstream version was returned. Run hosted upstream preview --agent NAME --json before retrying.");
	if (sub === "verify" && !current.configured) fail("not_configured", "No agent address is saved. Run hosted upstream preview --agent NAME --json, then hosted upstream set with its version and explicit credentials before verifying.");
	if (sub === "preview") return { ok: true, code: "upstream", version: current.version, configured: current.configured, next: "Review this version, then pass --version N to set, clear or verify. Addresses and credentials are never printed." };

	if (Number(o.version) !== current.version) fail("conflict", "Upstream settings changed. Run hosted upstream preview --agent NAME --json, review the version and repeat the explicit operation.");

	const result = await request(origin, sub === "verify" ? `${path}/verify` : path, { token, method: sub === "verify" ? "POST" : sub === "clear" ? "DELETE" : "PUT", body });
	const reasons = ["reachable", "access_credentials_missing", "access_rejected", "upstream_auth_missing", "upstream_auth_rejected", "tunnel_down", "upstream_unavailable", "network", "unexpected_response", "misconfigured"];
	const ok = result.ok === true && (sub === "verify" ? result.reason === "reachable" : sub === "clear" ? result.removed === true : result.saved === true);
	return { ok, code: sub === "verify" ? reasons.includes(result.reason) ? result.reason : "unexpected_response" : ok ? sub === "clear" ? "removed" : "saved" : "failed", ...(Number.isSafeInteger(result.version) ? { version: result.version } : {}), next: sub === "verify" ? ok ? "The saved upstream is reachable. You may pair and send a message." : "Check the connection layer named by code, then verify again. Keep Access and agent authentication enabled." : "Run hosted upstream preview --json, then verify with its explicit version before pairing." };
}

export async function output(run, o = {}) {
	try {
		const result = await run();
		if (o.json) console.log(JSON.stringify(result));
		else {
			console.log(`${result.code}: ${result.next}`);
			for (const [key, value] of Object.entries(result)) {
				if (!["ok", "code", "next"].includes(key)) console.log(`${key}: ${JSON.stringify(value, null, 2)}`);
			}
		}
		if (!result.ok) process.exitCode = 1;
	} catch (error) {
		const result = error.result || { ok: false, code: "unavailable", next: "Hosted setup did not finish. Check hosted list --json before retrying." };
		console.log(o.json ? JSON.stringify(result) : `${result.code}: ${result.next}${result.message ? `\nmessage: ${result.message}` : ""}`);
		process.exitCode = 1;
	}
}

/** Hosted relay drafts use opaque receipts; application secrets never enter browser fields or output. */
export async function relayWake(sub, o = {}) {
 const listing = 'Run relay wake status --agent NAME --json and hosted capabilities --json to select the current version, connector generation and preset.';
 if (!['status', 'test', 'save', 'remove', 'prepare'].includes(sub)) fail('usage', 'Use relay wake status|test|save|remove|prepare. ' + listing);
 const base = ['agent','control-url','json'];
 const perAction = { status: [], test: ['config-version','generation','connector-id','preset','key-header','key-file','key-env','key-stdin','hmac-secret-file','hmac-secret-env','receipt-file'], save: ['config-version','receipt-file','confirm'], remove: ['config-version','receipt-file','confirm'], prepare: ['config-version','clear','receipt-file','confirm'] };
 if (Object.keys(o).some(key => ![...base, ...perAction[sub]].includes(key))) fail('usage', 'Use only the options for this relay wake operation shown in --help. ' + listing);
 const integer = (value, label) => {
  if (!/^[1-9][0-9]*$/.test(String(value ?? '')) || !Number.isSafeInteger(Number(value))) fail(label, `Pass --${label} N explicitly. ` + listing);
  return Number(value);
 };
 const version = sub === 'status' ? undefined : integer(o['config-version'], 'config-version');
 if (['save','remove','prepare'].includes(sub) && o.confirm !== true) fail('confirmation', 'Review this exact relay change, then pass --confirm. No operation was sent. ' + listing);
 if (sub === 'prepare' && o.clear !== true) fail('usage', 'Use relay wake prepare --clear --confirm for a removal receipt; relay wake test prepares a save receipt. ' + listing);
 if (['test','save','prepare'].includes(sub) && !o['receipt-file']) fail('receipt_file', 'Pass --receipt-file FILE in a private directory. Test/prepare create a new mode-600 file; save reads it.');
 const generation = sub === 'test' ? integer(o.generation, 'generation') : undefined;
 if (sub === 'test' && (o['connector-id'] !== 'default' || !o.preset)) fail('connector', 'Pass --connector-id default and an explicit --preset. ' + listing);
 let body = sub === 'status' ? undefined : { version };
 if (sub === 'test') body = { version, generation, connectorId: o['connector-id'], preset: o.preset, keyHeader: o['key-header'] ?? '', key: secret(o, 'key'), hmacSecret: secret(o, 'hmac-secret') };
 const readReceipt = () => {
  let fd;
  try {
   fd = fs.openSync(o['receipt-file'], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
   const stat = fs.fstatSync(fd);
   if (!stat.isFile() || stat.mode & 0o077 || stat.size > 128 || process.getuid && stat.uid !== process.getuid()) throw new Error();
   const value = fs.readFileSync(fd, 'utf8').trim();
   if (!/^a2arr_[a-f0-9]{64}$/.test(value)) throw new Error();
   return value;
  } catch { fail('receipt_file', 'Use the regular owner-readable mode-600 receipt file from relay wake test or relay wake prepare. ' + listing); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
 };
 if (sub === 'save' || sub === 'remove' && o['receipt-file']) body = { version, confirmed: true, secretReference: readReceipt() };
 if (sub === 'remove' && !o['receipt-file']) body = { version, confirmed: true };
 if (sub === 'prepare') body = { version, confirmed: true, clear: true };
 let fd;
 // Reserve locally before sending a test; existing files and symlinks are never overwritten.
 if (sub === 'test' || sub === 'prepare') {
  try { fd = fs.openSync(o['receipt-file'], fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
  catch { fail('receipt_file', 'Choose a new --receipt-file in a private writable directory; existing files are never overwritten.'); }
 }
 try {
  const { origin, token, name } = wakeCredential(o);
  const available = await capabilities({ 'control-url': origin });
  if (!available.relay) fail('unsupported', 'This hosted service does not advertise relay wake setup. Use its supported dashboard or polling; do not deploy or change a hosted Worker.');
  if (sub === 'test' && !available.presets.includes(o.preset)) fail('preset', 'Select --preset from hosted capabilities --json.');
  const path = `/api/v1/agents/${encodeURIComponent(name)}/wake/relay`;
  const result = await request(origin, path + (sub === 'test' ? '/test' : sub === 'prepare' ? '/reference' : ''), { token, method: sub === 'status' ? 'GET' : sub === 'save' ? 'PUT' : sub === 'remove' ? 'DELETE' : 'POST', body });
  if (sub === 'status') {
   if (result.protocolVersion !== 1 || !Number.isSafeInteger(result.version) || result.version < 1 || !['relay','webhook'].includes(result.transport) || result.connector !== null && (result.connector?.connectorId !== 'default' || !Number.isSafeInteger(result.connector?.generation) || result.connector.generation < 1 || typeof result.connector?.connected !== 'boolean')) fail('invalid_response', 'The service returned no valid relay capability/status. ' + listing);
   return { ok: true, code: 'relay_status', version: result.version, transport: result.transport, ...(available.presets.includes(result.preset) ? { preset: result.preset } : {}), connector: result.connector === null ? null : { connectorId: 'default', generation: result.connector.generation, connected: result.connector.connected }, next: 'Review these settings before test, save or removal. Connector revocation is separate: relay revoke.' };
  }
  if (sub === 'test' || sub === 'prepare') {
   if (result.ok !== true || result.version !== version || !/^a2arr_[a-f0-9]{64}$/.test(result.secretReference ?? '') || result.expires_in !== 300) fail('invalid_response', 'No valid relay receipt returned. Check the receiver before repeating a test; no settings were saved.');
   fs.writeFileSync(fd, result.secretReference + '\n'); fs.fsyncSync(fd);
   return { ok: true, code: sub === 'test' ? 'tested' : 'prepared', version, expires_in: 300, next: sub === 'test' ? 'Test passed. Within five minutes, review and run relay wake save with this --receipt-file, --config-version and --confirm; or pass its opaque value to MCP set_wake with confirmed:true. No settings were saved yet.' : 'Within five minutes use relay wake remove --receipt-file FILE --config-version N --confirm, or MCP set_wake with clear:true, confirmed:true and the opaque receipt as secretReference. Connector revocation is separate.' };
  }
  const ok = result.ok === true && (sub === 'save' ? result.saved === true : result.removed === true) && result.version === version + 1;
  return { ok, code: ok ? sub === 'save' ? 'saved' : 'removed' : 'unconfirmed', ...(Number.isSafeInteger(result.version) ? { version: result.version } : {}), next: ok ? sub === 'save' ? 'Relay wake saved. Verify a real message receipt and inbox reply.' : 'Relay wake removed; inbox messages remain. Revoke the connector separately with relay revoke.' : 'Read relay wake status before retrying; a receipt is single-use and saved settings may already have changed.' };
 } finally {
  if (fd !== undefined) {
   // A refused/failed test must not strand an empty reservation. Never remove a
   // replacement path, or a nonempty file whose remote outcome needs reconciling.
   try {
    const reserved = fs.fstatSync(fd), current = fs.lstatSync(o['receipt-file']);
    if (reserved.size === 0 && reserved.ino === current.ino && reserved.dev === current.dev) fs.unlinkSync(o['receipt-file']);
   } catch { /* Preserve any path that cannot be proved to be our empty file. */ }
   fs.closeSync(fd);
  }
 }
}
