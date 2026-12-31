// Device-flow sign-in (RFC 8628). The CLI is a public client (`a2a-cli`).
// The session token is written to config.env and is never printed.
import * as C from "./config.mjs";
import { CLI, die } from "./a2a.mjs";
import { networkProblem } from "./net.mjs";

export const CLI_CLIENT_ID = "a2a-cli";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** https origin with no userinfo, or "" when the value has a path, query, or userinfo. */
export function controlOrigin(value) {
	const raw = String(value || "").trim();
	if (!raw) return "";
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" || url.username || url.password) return "";
		if (url.pathname !== "/" && url.pathname !== "") return "";
		if (url.search || url.hash) return "";
		return url.origin;
	} catch {
		return "";
	}
}

function scale() {
	const n = Number(process.env.A2A_POLL_SCALE);
	return Number.isFinite(n) && n > 0 && n <= 1 ? n : 1;
}

async function readJson(response) {
	const text = await response.text();
	try { return text ? JSON.parse(text) : {}; } catch { return { error: "invalid_response" }; }
}

/** Ask the service for a new code. Returns the fields a later run needs to collect the approval. */
async function startDevice({ origin, scope, machine, fetchImpl }) {
	let codeResponse;
	try {
		codeResponse = await fetchImpl(`${origin}/api/auth/device/code`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			redirect: "error", signal: AbortSignal.timeout(30_000),
			body: JSON.stringify({ client_id: CLI_CLIENT_ID, ...(scope ? { scope, machine } : {}) }),
		});
	} catch (error) { die(`could not start sign-in at ${origin}: ${networkProblem(error, origin).message}`); }
	const started = await readJson(codeResponse);
	if (!codeResponse.ok || !started.device_code || !started.user_code || !started.verification_uri_complete) {
		const reason = typeof started.error === "string" ? started.error : `HTTP ${codeResponse.status}`;
		die(reason === "not_found" || codeResponse.status === 404
			? `login is not turned on at ${origin}`
			: `could not start sign-in at ${origin} (${reason})`);
	}
	return {
		origin, scope, machine, device_code: started.device_code, user_code: started.user_code, verification_uri_complete: started.verification_uri_complete,
		interval: Math.max(1, Number(started.interval) || 5), expires_ms: Date.now() + Math.max(1, Number(started.expires_in) || 600) * 1000,
	};
}

/**
 * Run the device flow and store CONTROL_URL plus CONTROL_TOKEN.
 * `fetchImpl` and `sleep` are for tests. The token is not included in the result.
 * `pending` ({ load, save }) keeps an unfinished code, so that the same request, run again after
 * the process was stopped, collects the approval instead of asking for another one.
 * `wait: false` returns while the approval is outstanding.
 */
export async function deviceLogin({
	controlUrl,
	intent = "login",
	scope = "",
	machine = "",
	wait: untilApproved = true,
	pending = { load: () => null, save: () => {} },
	fetchImpl = fetch,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	write = (line) => console.error(line),
	save = (updates) => C.saveConfig(updates),
} = {}) {
	const origin = controlOrigin(controlUrl);
	if (!origin) die(`--control-url must be an https origin with no path (example: --control-url https://control.example)`);
	const stored = pending.load();
	let resumed = Boolean(stored && typeof stored.device_code === "string" && stored.origin === origin && stored.scope === scope && stored.machine === machine && stored.expires_ms > Date.now());
	let started;
	const show = () => {
		let verification;
		try { verification = new URL(started.verification_uri_complete); } catch { die("invalid sign-in approval URL"); }
		if (verification.origin !== origin || verification.username || verification.password || !/^[A-Za-z0-9-]{4,32}$/.test(started.user_code)) die("invalid sign-in approval URL or comparison code");
		const verb = intent === "signup" ? "Create an account and approve" : "Sign in and approve";
		if (scope) write(`Hosted setup access\nMachine: ${machine}\nPermissions: ${scope.split(" ").join(", ")}`);
		write(`${verb} this code:\n${started.user_code}\n${started.verification_uri_complete}`);
	};
	const begin = async () => {
		started = await startDevice({ origin, scope, machine, fetchImpl });
		show();
		pending.save(started);
	};
	if (resumed) { started = stored; show(); }
	else await begin();
	const outstanding = () => ({ controlUrl: origin, email: "", pending: true, userCode: started.user_code, verificationUrl: started.verification_uri_complete, expiresIn: Math.max(0, Math.round((started.expires_ms - Date.now()) / 1000)) });
	if (!untilApproved && !resumed) return outstanding();
	let wait = started.interval, first = resumed;
	while (Date.now() < started.expires_ms) {
		if (!first) await sleep(wait * 1000 * scale());
		first = false;
		const tokenResponse = await fetchImpl(`${origin}/api/auth/device/token`, {
			method: "POST",
			redirect: "error", signal: AbortSignal.timeout(30_000),
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ grant_type: DEVICE_GRANT, device_code: started.device_code, client_id: CLI_CLIENT_ID }),
		});
		const body = await readJson(tokenResponse);
		if (tokenResponse.ok) pending.save(null);
		if (tokenResponse.ok && typeof body.access_token === "string" && body.access_token) {
			if (scope) {
				if (!/^a2asg_[a-f0-9]{64}$/.test(body.access_token) || body.scope !== scope) die("invalid hosted setup grant response; start approval again");
				save({ HOSTED_SETUP_URL: origin, HOSTED_SETUP_TOKEN: body.access_token, HOSTED_SETUP_SCOPES: scope, HOSTED_SETUP_MACHINE: machine });
				write("Hosted setup approved. Credential saved privately.");
				return { controlUrl: origin, email: "" };
			}
			save({ CONTROL_URL: origin, CONTROL_TOKEN: body.access_token });
			const sessionResponse = await fetchImpl(`${origin}/api/auth/get-session`, {
				headers: { accept: "application/json", authorization: `Bearer ${body.access_token}` },
			});
			const session = await readJson(sessionResponse);
			const email = typeof session?.user?.email === "string" ? session.user.email : "";
			write(email ? `Signed in as ${email}.` : "Signed in.");
			return { controlUrl: origin, email };
		}
		const error = typeof body.error === "string" ? body.error : "";
		if (error === "authorization_pending" || error === "slow_down") {
			if (!untilApproved) return outstanding();
			if (error === "slow_down") wait += 5;
			continue;
		}
		if (tokenResponse.status >= 500) die(`sign-in failed (HTTP ${tokenResponse.status}); run the command again to continue with the same code`);
		pending.save(null);
		// The saved code was already used or expired at the service: ask for a new one.
		if (resumed && ["expired_token", "invalid_grant"].includes(error)) {
			resumed = false;
			await begin();
			if (!untilApproved) return outstanding();
			wait = started.interval;
			continue;
		}
		if (error === "access_denied") die("sign-in was denied");
		if (error === "expired_token") die("that code expired; run the command again");
		die(`sign-in failed (${error || `HTTP ${tokenResponse.status}`})`);
	}
	pending.save(null);
	die("that code expired; run the command again");
}
