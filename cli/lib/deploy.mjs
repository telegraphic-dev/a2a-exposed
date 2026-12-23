// Non-interactive deploy helper around the Cloudflare `cf` CLI: init, deploy, wake set|unset|test|preview|fingerprint.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as C from "./config.mjs";
import { pathNode, pinnedCommand, sameExecutable } from "./runtime.mjs";
import { CLI, cardUrlProblem, cfErrorCode, die, fetchUpstreamCard, fingerprint, httpJson, randomToken, upstreamAuth, upstreamCardUrlProblem, upstreamUrlProblem } from "./a2a.mjs";
import { owner, ownerTry } from "./commands.mjs";
import { readHidden } from "./pair.mjs";
import * as WD from "./workersdev.mjs";
import { printStar } from "./feedback.mjs";

export const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** Arguments shared by deploy attempts, including workers.dev registration retries. */
export function deployArgs(version, isoDate) {
	if (!/^[A-Za-z0-9._-]+$/.test(version)) throw new Error("invalid Worker version tag");
	return ["deploy", "--message", `a2a-exposed ${version} ${isoDate}`, "--tag", `a2a-exposed-${version}`];
}

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Each Claude Code routine fire is a new cloud session: a 2xx only means a session started. */
export const CLAUDE_CODE_NOTE = [
	"note (claude-code): each fire starts a NEW cloud session, which sees only what the routine provides.",
	"  Simplest: add this A2A endpoint as a connector at claude.ai/settings/connectors (URL: <your Worker URL>/admin/mcp, approve with",
	"  your approval password) and keep it enabled on the routine; the session then uses its tools, no CLI or token needed.",
	"  Without the connector (CLI fallback), check that",
	"  - the repo with the committed skills (.claude/skills/) is a routine source and the skills are on its default branch,",
	"  - A2A_BASE_URL and A2A_OWNER_TOKEN are set on the routine's cloud environment (not only in this session),",
	"  - the environment's network access allows this Worker's hostname,",
	"  - the routine prompt tells Claude to act on the routine-fire-payload block.",
	"  Then open the new session from the routine's runs and confirm it ran the inbox command without errors.",
].join("\n");

export const MAUSBOT_NOTE = "note (mausbot): the first test may only capture a verification sample. Verify and enable the webhook in MausBot, then run wake test again. HTTP 202 proves acceptance; check that the bot reads the inbox and replies.";

const PRESETS = ["grok-bot", "claude-code", "openclaw-wake", "openclaw-agent", "hermes", "openbot", "mausbot", "generic"];
// WAKE_ACCESS_*: Cloudflare Access service token for a wake URL behind Access (set by `tunnel create`, or exported
// by hand for your own Access-protected endpoint)
export const WAKE_SECRETS = ["WAKE_WEBHOOK_URL", "WAKE_WEBHOOK_KEY", "WAKE_HMAC_SECRET", "WAKE_ACCESS_CLIENT_ID", "WAKE_ACCESS_CLIENT_SECRET"];
// Proxy / expose mode (--upstream): the one credential the façade presents to the private upstream (Bearer), and the
// Cloudflare Access service token for the upstream's tunnel hostname. Read from the environment only (never argv).
export const UPSTREAM_SECRETS = ["UPSTREAM_TOKEN", "UPSTREAM_ACCESS_CLIENT_ID", "UPSTREAM_ACCESS_CLIENT_SECRET"];
/** OpenID Connect client secret for approval. Environment only; never config.env. */
export const OIDC_SECRETS = ["APPROVAL_OIDC_CLIENT_SECRET"];
export const EVENT_SECRETS = ["EVENT_SECRET", "MESSAGE_EVENT_SECRET"];
const DEPLOY_SECRETS = [...WAKE_SECRETS, ...UPSTREAM_SECRETS, ...OIDC_SECRETS, ...EVENT_SECRETS];

// Non-secret deploy settings persisted in config.env and passed to cloudflare.config.ts as env vars.
const DEPLOY_KEYS = [
	"CLOUDFLARE_ACCOUNT_ID", "A2A_WORKER_NAME", "A2A_HOSTNAME", "A2A_D1_ID", "A2A_D1_NAME",
	"A2A_AGENT_NAME", "A2A_AGENT_DESCRIPTION", "A2A_AGENT_KIND", "A2A_AGENT_VERSION", "A2A_AGENT_SKILLS",
	"A2A_PROVIDER_ORGANIZATION", "A2A_PROVIDER_URL", "A2A_DOCUMENTATION_URL", "A2A_AGENT_ICON_URL", "A2A_DISCOVERY_DOCS_ORIGIN", "A2A_ROBOTS_POLICY", "A2A_CONTENT_SIGNAL", "A2A_SKILLS_BASE_URL",
	"A2A_HTTP_RELAY", "A2A_WAKE_RELAY", "WAKE_TRANSPORT", "WAKE_PRESET", "WAKE_AGENT_ID", "WAKE_KEY_HEADER", "WAKE_KEY_PREFIX", "WAKE_BODY_TEMPLATE", "WAKE_CLI_COMMAND",
	"WAKE_DEBOUNCE_SECONDS", "WAKE_BUSY_SECONDS", "WAKE_MAX_PER_HOUR", "WAKE_ROUTING", "A2A_MAX_BODY", "A2A_RATE_PER_MIN", "A2A_ENABLE_CRON",
	"A2A_WORKERS_DEV_SUBDOMAIN", "A2A_RETIRED_HOSTNAMES", "PAIRING_APPROVAL", "A2A_PBKDF2_ITERATIONS", "A2A_WORKERS_LOGS", "A2A_MCP", "A2A_MCP_VISITORS",
	"A2A_UPSTREAM_URL", "A2A_UPSTREAM_CARD_URL",
	"APPROVAL_OIDC_ISSUER", "APPROVAL_OIDC_CLIENT_ID", "APPROVAL_OIDC_ALLOWED_SUBJECTS", "APPROVAL_METHODS",
	"MANAGE_URL", "EVENT_URL", "MESSAGE_EVENT_URL", "MESSAGE_EVENT_INGRESS_ORIGIN",
];
// init/deploy flag -> config key
const FLAG_KEYS = {
	"account-id": "CLOUDFLARE_ACCOUNT_ID", "cf-profile": "CF_PROFILE", "worker-name": "A2A_WORKER_NAME", hostname: "A2A_HOSTNAME", "d1-name": "A2A_D1_NAME",
	"agent-name": "A2A_AGENT_NAME", "agent-description": "A2A_AGENT_DESCRIPTION", "agent-skills": "A2A_AGENT_SKILLS",
	"provider-organization": "A2A_PROVIDER_ORGANIZATION", "provider-url": "A2A_PROVIDER_URL",
	"http-relay": "A2A_HTTP_RELAY", "wake-relay": "A2A_WAKE_RELAY", "wake-transport": "WAKE_TRANSPORT",
	preset: "WAKE_PRESET", "agent-id": "WAKE_AGENT_ID", "key-header": "WAKE_KEY_HEADER", "key-prefix": "WAKE_KEY_PREFIX",
	"body-template": "WAKE_BODY_TEMPLATE", "cli-command": "WAKE_CLI_COMMAND", debounce: "WAKE_DEBOUNCE_SECONDS", busy: "WAKE_BUSY_SECONDS", "max-per-hour": "WAKE_MAX_PER_HOUR",
	"wake-routing": "WAKE_ROUTING",
	"pairing-approval": "PAIRING_APPROVAL", "pbkdf2-iterations": "A2A_PBKDF2_ITERATIONS", "workers-logs": "A2A_WORKERS_LOGS", mcp: "A2A_MCP", "mcp-visitors": "A2A_MCP_VISITORS",
	upstream: "A2A_UPSTREAM_URL", "upstream-card-url": "A2A_UPSTREAM_CARD_URL",
	"manage-url": "MANAGE_URL", "event-url": "EVENT_URL",
};
export const PAIRING_MODES = ["human", "agent", "off"];
export const DEPLOY_FLAGS = Object.keys(FLAG_KEYS);

const step = (s) => console.error(`==> ${s}`);
// Worker (and default D1) name: A2A_WORKER_NAME (saved by init), else a2a-exposed.
export const workerName = () => C.get("A2A_WORKER_NAME") || "a2a-exposed";
/** No custom hostname: the Worker is served on <worker>.<account subdomain>.workers.dev (and only there). */
const workersDevMode = () => !C.get("A2A_HOSTNAME");
export const publicBase = () =>
	WD.baseUrlFor({ hostname: C.get("A2A_HOSTNAME"), worker: workerName(), subdomain: C.get("A2A_WORKERS_DEV_SUBDOMAIN") });
export const workerDir = (o) => path.resolve(o.dir || C.get("A2A_WORKER_DIR") || path.join(C.CONFIG_DIR, "worker"));

/** Node installation guidance printed by the CLI version check. */
export const NODE_HELP = `How to get Node 22.23.0, a supported version for both the CLI and Worker toolchain (no root needed):
  mise (recommended; the agent skill: npx skills add telegraphic-dev/mise-skill):
    one command:   mise exec node@22.23.0 -- npx -y a2a-exposed@latest <command>
    this project:  mise use node@22.23.0
  nvm:   nvm install 22.23.0 && nvm use 22.23.0
  fnm:   fnm install 22.23.0 && fnm use 22.23.0
  or the official installer / binaries: https://nodejs.org/en/download
Then check: node --version   (CLI: 22.18+; bundled Worker toolchain cf@1.0.0: ^22.23.0 || ^24.22.0 || ^26.12.0)`;

/** What to do when the Cloudflare login itself is blocked (printed with "not logged in"; the setup skill says the same). */
export const LOGIN_403_HELP = `If \`cf auth login\` (or \`wrangler login\`) fails with "OAuth error: HTTP 403 Forbidden" or a "Just a moment..." page BEFORE any code is shown, that is Cloudflare's bot mitigation for datacenter / VPS IPs, not a wrong account: don't retry. Use an API token instead: export CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID) in the environment, never argv (setup skill, Troubleshooting: API token).`;

/** Dies unless `version` (default: this Node) is 22.18+; the message says how to get it. */
export function checkNode(version = process.versions.node) {
	const [maj, min] = String(version).replace(/^v/, "").split(".").map(Number);
	if (maj < 22 || (maj === 22 && min < 18))
		die(`Node ${version} found; the a2a-exposed CLI requires Node 22.18+.\n${NODE_HELP}`);
}

function templateDir() {
	for (const d of [path.join(PKG_ROOT, "worker"), path.join(PKG_ROOT, "..", "worker")])
		if (fs.existsSync(path.join(d, "cloudflare.config.ts"))) return d;
	die("worker template not found next to the CLI (reinstall the package or run from a repo checkout)");
}

function syncTemplate(dir) {
	const src = templateDir();
	if (path.resolve(src) === dir) return;
	const skip = new Set(["node_modules", ".cloudflare", ".wrangler", "deploy.env"]);
	fs.mkdirSync(dir, { recursive: true });
	fs.cpSync(src, dir, { recursive: true, force: true, filter: (p) => !skip.has(path.basename(p)) });
}

function run(cmd, args, { cwd, env, capture = false, captureStderr = false, allowFail = false } = {}) {
	const r = spawnSync(cmd, args, { cwd, env: env || process.env, stdio: ["ignore", capture ? "pipe" : "inherit", capture && captureStderr ? "pipe" : "inherit"], encoding: "utf8" });
	if (r.error) die(`${cmd}: ${r.error.message}`);
	if (r.status !== 0 && !allowFail) {
		if (captureStderr && r.stderr) process.stderr.write(r.stderr.endsWith("\n") ? r.stderr : r.stderr + "\n");
		die(`${cmd} ${args[0] || ""} ${args[1] || ""} failed (exit ${r.status})`);
	}
	return r;
}

const INSTALL_ENV_DENY = new Set([
	"CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "OWNER_TOKEN", "EVENT_SECRET",
	"APPROVAL_OIDC_CLIENT_SECRET", "DEPLOY_SECRETS", ...DEPLOY_SECRETS,
]);

/** Environment for Worker dependency installs: drops credentials and runtime config while preserving PATH, HOME, npm config, and proxy settings. */
export function scrubInstallEnv(env = process.env) {
	const out = {};
	for (const [k, v] of Object.entries(env || {})) {
		if (v === undefined) continue;
		if (INSTALL_ENV_DENY.has(k)) continue;
		if (/^(?:WAKE|UPSTREAM)_/i.test(k)) continue;
		if (/TOKEN|SECRET|KEY|PASSWORD/i.test(k)) continue;
		out[k] = v;
	}
	return out;
}

/** Keep dependency installer output in a private local log. */
export function installDependencies(dir, { configDir = C.CONFIG_DIR, env = process.env } = {}) {
	fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
	const log = path.join(configDir, "npm-install.log");
	const fd = fs.openSync(log, "w", 0o600);
	fs.fchmodSync(fd, 0o600);
	let result;
	try {
		result = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: dir, env: scrubInstallEnv(env), stdio: ["ignore", fd, fd] });
	} finally {
		fs.closeSync(fd);
	}
	if (result.error || result.status !== 0) die(`npm ci failed; inspect the private log: ${log}`);
}

export function cfBin(dir) {
	const local = path.join(dir, "node_modules", ".bin", "cf");
	return fs.existsSync(local) ? local : "cf";
}

/** cf auth profile (--cf-profile / CF_PROFILE): appended as `--profile <name>` to every cf call. Empty = cf's own
 *  resolution (a profile bound to the directory with `cf auth activate`, else `default`). */
export const cfProfile = () => C.get("CF_PROFILE");
export const cfArgs = (args) => (cfProfile() ? [...args, "--profile", cfProfile()] : args);
const runCf = (dir, args, opts) => run(cfBin(dir), cfArgs(args), { cwd: dir, ...opts });

function cfJson(dir, args, env) {
	const r = runCf(dir, args, { env, capture: true });
	try { return JSON.parse(r.stdout); } catch { die(`unexpected output from cf ${args.join(" ")}`); }
}

function deployEnv() {
	const env = { ...process.env, CI: "1" };
	for (const k of DEPLOY_KEYS) {
		const v = C.get(k);
		if (v !== "") env[k] = v;
		else if (k !== "WAKE_KEY_PREFIX") delete env[k];
	}
	if ("WAKE_KEY_PREFIX" in C.fileConfig()) env.WAKE_KEY_PREFIX = C.fileConfig().WAKE_KEY_PREFIX;
	env.A2A_WORKER_NAME = workerName(); // explicit, so the template's default never picks the Worker
	for (const k of DEPLOY_SECRETS) delete env[k]; // secrets only travel via the secrets file
	// the agent card URL comes from A2A_HOSTNAME / the workers.dev subdomain only (older templates read these)
	delete env.A2A_PUBLIC_URL; delete env.PUBLIC_URL;
	return env;
}

/** Environment for cf calls other than deploy: account pinned, wake secrets stripped. */
export function cfEnv() {
	const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: C.get("CLOUDFLARE_ACCOUNT_ID") };
	for (const k of DEPLOY_SECRETS) delete env[k];
	return env;
}

export async function withSecretsFile(secrets, fn) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-secrets-"));
	const file = path.join(tmp, "secrets.json");
	try {
		fs.writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
		return await fn(file);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** The credential a preset's receiver checks, or "" when auth is optional (generic). */
export function wakeCredentialFor(preset) {
	if (["grok-bot", "claude-code", "openclaw-wake", "openclaw-agent", "mausbot"].includes(preset)) return "WAKE_WEBHOOK_KEY";
	if (["hermes", "openbot"].includes(preset)) return "WAKE_HMAC_SECRET";
	return "";
}

export function wakeSecretsFromEnv() {
	const s = {};
	for (const k of WAKE_SECRETS) if (process.env[k]) s[k] = process.env[k];
	return s;
}

/** Secrets init/deploy upload when exported: the wake secrets plus, for proxy mode, the upstream credentials. */
export function deploySecretsFromEnv() {
	const s = wakeSecretsFromEnv();
	for (const k of [...UPSTREAM_SECRETS, ...OIDC_SECRETS, ...EVENT_SECRETS]) if (process.env[k]) s[k] = process.env[k];
	return s;
}

const csv = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

/** Validate init/deploy flags, check Node before writing, then save them. Returns { from, to } when the public URL switches between a custom domain and
 *  workers.dev (or to another custom domain), so the caller can tell the user what changed. */
function applyFlags(o, { persist = true } = {}) {
	const upd = {};
	for (const [flag, key] of Object.entries(FLAG_KEYS)) if (o[flag] !== undefined) upd[key] = o[flag];
	if (o.cron) upd.A2A_ENABLE_CRON = "1";
	if (o["workers-dev"] && o.hostname) die("--workers-dev and --hostname are mutually exclusive (--workers-dev moves the Worker to workers.dev)");
	if (upd.A2A_HOSTNAME) upd.A2A_HOSTNAME = upd.A2A_HOSTNAME.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
	if (o["workers-dev"]) upd.A2A_HOSTNAME = null;
	upd.A2A_WORKERS_DEV = null; // pre-release key ("also serve on workers.dev"); --workers-dev now switches
	// cf deploys never detach a custom domain, so a hostname we move away from is retired in the Worker
	// (RETIRED_HOSTNAMES: 301 for the agent card, 410 for everything else) instead of silently serving on
	const oldHost = C.fileConfig().A2A_HOSTNAME || "";
	const newHost = upd.A2A_HOSTNAME === null ? "" : upd.A2A_HOSTNAME ?? oldHost;
	let switched = null;
	if (newHost !== oldHost && C.fileConfig().A2A_D1_ID) {
		const retired = new Set(csv(C.fileConfig().A2A_RETIRED_HOSTNAMES));
		if (oldHost) retired.add(oldHost);
		retired.delete(newHost);
		upd.A2A_RETIRED_HOSTNAMES = [...retired].join(",") || null;
		const sub = C.get("A2A_WORKERS_DEV_SUBDOMAIN");
		upd.A2A_BASE_URL = WD.baseUrlFor({ hostname: newHost, worker: upd.A2A_WORKER_NAME || workerName(), subdomain: sub }) || null;
		switched = { from: C.fileConfig().A2A_BASE_URL || (oldHost ? `https://${oldHost}` : ""), fromHost: oldHost, toHost: newHost };
	} else if (newHost && csv(C.fileConfig().A2A_RETIRED_HOSTNAMES).includes(newHost)) {
		upd.A2A_RETIRED_HOSTNAMES = csv(C.fileConfig().A2A_RETIRED_HOSTNAMES).filter((h) => h !== newHost).join(",") || null;
	}
	if (upd.CF_PROFILE !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(upd.CF_PROFILE)) die("--cf-profile must be a cf auth profile name");
	if (o["workers-dev-subdomain"] !== undefined && !WD.LABEL_RE.test(o["workers-dev-subdomain"]))
		die("--workers-dev-subdomain must be lowercase letters, digits and hyphens (a DNS label)");
	if (upd.PAIRING_APPROVAL !== undefined && !PAIRING_MODES.includes(upd.PAIRING_APPROVAL))
		die(`--pairing-approval must be one of ${PAIRING_MODES.join(" | ")} (human: the owner token via \`pair approve\`, or the approval password on the /device page; agent: the agent runs \`pair approve\` after the human says yes; off: no device-flow pairing)`);
	if (upd.A2A_PBKDF2_ITERATIONS !== undefined) {
		const n = Number(upd.A2A_PBKDF2_ITERATIONS);
		if (!Number.isInteger(n) || n < 50000 || n > 100000)
			die("--pbkdf2-iterations must be an integer from 50000 to 100000 (default 100000, the Workers maximum; lower it only if /device approvals hit Cloudflare error 1102, the CPU limit)");
		upd.A2A_PBKDF2_ITERATIONS = String(n);
	}
	if (upd.A2A_MCP !== undefined) {
		if (!["on", "off"].includes(upd.A2A_MCP)) die("--mcp must be on or off (the remote MCP server that Claude and other MCP clients add as a connector: your inbox at /admin/mcp, visitor chat at /mcp; default on)");
		upd.A2A_MCP = upd.A2A_MCP === "off" ? "off" : null;
	}
	if (upd.A2A_MCP_VISITORS !== undefined && !["ask", "open", "off"].includes(upd.A2A_MCP_VISITORS))
		die("--mcp-visitors must be ask, open or off (who may write to this agent from an MCP app at /mcp; default ask: you approve each visitor once)");
	if (upd.A2A_WORKERS_LOGS !== undefined) {
		if (!["on", "off"].includes(upd.A2A_WORKERS_LOGS)) die("--workers-logs must be on or off (Cloudflare Workers Logs: persisted, searchable Worker logs; query strings redacted)");
		upd.A2A_WORKERS_LOGS = upd.A2A_WORKERS_LOGS === "on" ? "1" : null;
	}
	if (upd.WAKE_TRANSPORT && !["webhook", "relay"].includes(upd.WAKE_TRANSPORT)) die("--wake-transport must be webhook or relay");
	if (upd.A2A_HTTP_RELAY && !["0", "1"].includes(upd.A2A_HTTP_RELAY)) die("--http-relay must be 0 or 1");
	if (upd.A2A_WAKE_RELAY && !["0", "1"].includes(upd.A2A_WAKE_RELAY)) die("--wake-relay must be 0 or 1");
	if (upd.WAKE_PRESET && !PRESETS.includes(upd.WAKE_PRESET)) die(`unknown preset ${upd.WAKE_PRESET} (${PRESETS.join(" | ")})`);
	if (upd.WAKE_ROUTING !== undefined && !["shadow", "enforce"].includes(upd.WAKE_ROUTING)) die("--wake-routing must be shadow or enforce");
	for (const [flag, key] of [["upstream", "A2A_UPSTREAM_URL"], ["upstream-card-url", "A2A_UPSTREAM_CARD_URL"]]) {
		if (upd[key] === undefined) continue;
		if (["", "none", "off"].includes(String(upd[key]).trim().toLowerCase())) {
			upd[key] = null;
			if (key === "A2A_UPSTREAM_URL") upd.A2A_UPSTREAM_NO_TOKEN = null; // the opt-out belonged to that upstream
			continue;
		}
		const why = upstreamUrlProblem(String(upd[key]).trim());
		if (why) die(`--${flag} ${why}`);
		upd[key] = new URL(String(upd[key]).trim()).href;
	}
	{
		// the card URL (new or saved) must stay on the upstream's origin (new or saved): the card fetch carries the upstream credentials
		const eff = (k) => (upd[k] !== undefined ? upd[k] || "" : C.get(k));
		const up = eff("A2A_UPSTREAM_URL"), card = eff("A2A_UPSTREAM_CARD_URL");
		const why = up && card ? upstreamCardUrlProblem(card, up) : "";
		if (why) die(`--upstream-card-url ${card} ${why}` + (upd.A2A_UPSTREAM_CARD_URL === undefined
			? ` (it is the saved A2A_UPSTREAM_CARD_URL; pass --upstream-card-url <URL on that origin>, or --upstream-card-url none for <upstream origin>/.well-known/agent-card.json)` : ""));
	}
	if (upd.MANAGE_URL !== undefined) upd.MANAGE_URL = httpsBinding("manage-url", upd.MANAGE_URL, 500);
	if (upd.EVENT_URL !== undefined) upd.EVENT_URL = httpsBinding("event-url", upd.EVENT_URL, 2000);
	if (upd.A2A_AGENT_SKILLS) {
		try { if (!Array.isArray(JSON.parse(upd.A2A_AGENT_SKILLS))) throw 0; } catch { die("--agent-skills must be a JSON array of A2A AgentSkill objects"); }
	}
	// Report local input errors before Node guidance, but never save or deploy on unsupported Node.
	checkNode();
	if (persist) C.saveConfig(upd);
	return persist ? switched : upd;
}

/** https URL with no userinfo, or null for none/off. The saved value is the trimmed URL, so a fragment stays. */
function httpsBinding(flag, value, max) {
	const raw = String(value).trim();
	if (["", "none", "off"].includes(raw.toLowerCase())) return null;
	if (raw.length > max) die(`--${flag} must be an https URL of at most ${max} characters`);
	let u;
	try { u = new URL(raw); } catch { die(`--${flag} must be an https URL`); }
	if (u.protocol !== "https:" || u.username || u.password) die(`--${flag} must be an https URL with no user name or password`);
	return raw;
}

/**
 * EVENT_SECRET from --event-secret-stdin. Uploaded on this deploy.
 * The value is not printed and is not written to config.env.
 */
export async function eventSecretFromStdin(o) {
	if (!o["event-secret-stdin"]) return {};
	if (o["upstream-token-stdin"]) die("--event-secret-stdin reads stdin, so it cannot be combined with --upstream-token-stdin");
	const raw = (process.stdin.isTTY ? await readHidden("EVENT_SECRET (not shown): ") : fs.readFileSync(0, "utf8")).replace(/\r?\n$/, "");
	if (!raw || /[\u0000-\u001f]/.test(raw) || raw.length > 512) die("--event-secret-stdin: the secret must be a single non-empty line, at most 512 characters");
	const fromEnv = process.env.EVENT_SECRET || "";
	if (fromEnv && fromEnv !== raw) console.error("The secret on stdin differs from EVENT_SECRET. This deploy uploads the stdin value. Neither value was printed or saved in config.env.");
	return { EVENT_SECRET: raw };
}

/** After a deploy that moved the public URL: what stops serving and what peers must update. */
function reportSwitch(sw) {
	if (!sw) return;
	const to = C.fileConfig().A2A_BASE_URL || publicBase();
	const card = to ? `${to}/.well-known/agent-card.json` : `(see \`${CLI} url\`)`;
	console.error(`\nnote: the public URL moved${sw.from ? ` from ${sw.from}` : ""} to ${to || "workers.dev"}.`);
	if (sw.fromHost) {
		console.error(`  ${sw.fromHost} no longer serves this agent: its agent card redirects (301) to the new one and every other request gets 410 Gone.`);
		console.error(`  Cloudflare keeps the old custom domain attached to the Worker; to detach it completely, remove ${sw.fromHost} from that Worker's custom domains and routes in the dashboard.`);
	} else console.error("  The workers.dev URL is switched off by this deploy.");
	console.error(`  Peers must update their URL for this agent: ${card} (A2A_BASE_URL in ${C.CONFIG_FILE} is updated).`);
	if (C.get("A2A_TUNNEL_ID")) console.error("  The wake tunnel is unaffected (it has its own hostname and zone).");
}

let justRegistered = false; // a workers.dev subdomain registered in this run: its DNS takes a few minutes

/** Wait until the agent card is served, and served consistently: right after a first deploy the workers.dev edge
 *  can answer 200 once and then Cloudflare error 1042 (or 404) for a few seconds while the Worker propagates, so a
 *  card counts as up only after `confirm` OKs in a row. Returns { ok, name, problem, lastError }. */
export async function verifyCard(base, { tries = 12, intervalMs = 5000, confirm = 2, onWait = null } = {}) {
	let streak = 0, last = null, lastError = "", waited = false;
	for (let i = 0; i < tries; i++) {
		try {
			const { status, data } = await httpJson(base + "/.well-known/agent-card.json", { timeout: 10000 });
			if (status === 200 && data && typeof data === "object" && data.name) {
				last = data;
				if (++streak >= confirm) return { ok: true, name: data.name, problem: cardUrlProblem(data, base) };
			} else {
				streak = 0;
				const code = cfErrorCode(typeof data === "string" ? data : "");
				lastError = code ? `Cloudflare error ${code}${code === 1042 ? " (the new Worker is still propagating)" : ""}` : `HTTP ${status}`;
				if (!waited && onWait) { onWait(lastError); waited = true; }
			}
		} catch (e) { streak = 0; lastError = e.message; /* DNS / certificate may still be provisioning */ }
		if (i < tries - 1) await new Promise((r) => setTimeout(r, intervalMs));
	}
	if (last && streak) return { ok: true, name: last.name, problem: cardUrlProblem(last, base) }; // OK on the last try
	return { ok: false, lastError };
}

async function verifyDeployedCard(base) {
	// 0 skips the check (tests); a brand-new workers.dev subdomain usually resolves within ~3 minutes
	const tries = Number(process.env.A2A_VERIFY_TRIES ?? (justRegistered ? 60 : 24));
	if (!tries) return;
	if (justRegistered) step("waiting for the new workers.dev subdomain to resolve (usually 1-5 minutes)");
	const r = await verifyCard(base, { tries, intervalMs: Number(process.env.A2A_VERIFY_INTERVAL_MS || 5000),
		onWait: (why) => step(`agent card not served yet (${why}); a new deployment takes up to ~30 s to propagate, waiting`) });
	if (r.ok && r.problem) return console.error(`warning: the agent card at ${base}/.well-known/agent-card.json does not point peers at this deployment: ${r.problem}. Check with: ${CLI} status`);
	if (r.ok) return console.error(`agent card OK: ${r.name} (${base}/.well-known/agent-card.json)`);
	console.error(`warning: agent card not reachable yet at ${base} (${r.lastError || "no answer"}); ${C.get("A2A_HOSTNAME") ? "a new custom domain" : "a new workers.dev deployment or subdomain"} can take a few minutes. Check again with: ${CLI} status`);
}

/** Drop cf's non-interactive confirm line. The migrations still apply; the question is answered yes. */
export function migrationStderr(text) {
	return String(text || "").split(/\r?\n/).filter((line) => {
		const t = line.trim();
		if (!t) return false;
		if (/Using fallback value in non-interactive context/i.test(t)) return false;
		if (/^\? About to apply \d+ migration/.test(t)) return false;
		if (/may not be available to serve requests during the migration, continue\?/.test(t)) return false;
		return true;
	}).join("\n");
}

/** Apply D1 migrations quietly: cf prints a bare JSON array (often `[]`) when stdout is not a TTY. */
function applyMigrations(dir, env) {
	step("applying D1 migrations");
	const r = runCf(dir, ["d1", "migrations", "apply", C.get("A2A_D1_ID"), "--dir", "migrations"], { env, capture: true, captureStderr: true, allowFail: true });
	const err = migrationStderr(r.stderr);
	if (err) console.error(err);
	if (r.status !== 0) die(`cf d1 migrations failed (exit ${r.status})`);
	let applied = null;
	try { applied = JSON.parse(r.stdout); } catch { /* not JSON: show as is */ }
	if (Array.isArray(applied)) console.error(applied.length ? `    applied: ${applied.map((m) => m.name || m.id || JSON.stringify(m)).join(", ")}` : "    (none pending)");
	else if (r.stdout.trim()) console.error(r.stdout.trim());
}

/** cf deploy sometimes names a Wrangler file. This project configures the Worker in cloudflare.config.ts. */
export function withoutWranglerConfigMention(text) {
	return String(text || "").split(/\n/).filter((line) => !/Wrangler config file|Wrangler file/i.test(line)).join("\n");
}

/** Run a command, streaming its output to stderr while collecting it. */
function runTee(cmd, args, { cwd, env }) {
	return new Promise((resolve, reject) => {
		const ch = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let out = "", pending = "";
		const take = (d) => {
			pending += d;
			const lines = pending.split("\n");
			pending = lines.pop();
			for (const line of lines) {
				if (withoutWranglerConfigMention(line) !== line) continue;
				process.stderr.write(line + "\n");
				out += line + "\n";
			}
		};
		ch.stdout.on("data", take);
		ch.stderr.on("data", take);
		ch.on("error", reject);
		ch.on("close", (code) => {
			if (pending && withoutWranglerConfigMention(pending) === pending) {
				process.stderr.write(pending);
				out += pending;
			}
			resolve({ status: code ?? 1, out });
		});
	});
}

/** cf deploy (secrets via a temporary chmod-600 file). If the account has no workers.dev subdomain yet and
 *  `register` names one, retry through cf's own registration prompt. Returns cf's output. */
async function cfDeploy(dir, secrets, { register } = {}) {
	const base = deployArgs(VERSION, new Date().toISOString());
	const go = async (file) => {
		const args = cfArgs(file ? [...base, "--secrets-file", file] : base);
		let r = await runTee(cfBin(dir), args, { cwd: dir, env: deployEnv() });
		if (r.status !== 0 && WD.needsSubdomain(r.out)) {
			if (!register) die(WD.noSubdomainHelp(C.get("CLOUDFLARE_ACCOUNT_ID")));
			step(`registering the account's workers.dev subdomain "${register}" (answering cf's prompt)`);
			C.saveConfig({ A2A_WORKERS_DEV_SUBDOMAIN: register }); // so this deploy already carries the final URL
			r = await WD.deployWithRegistration(cfBin(dir), args, register, { cwd: dir, env: deployEnv() })
				.catch((e) => { C.saveConfig({ A2A_WORKERS_DEV_SUBDOMAIN: null }); throw e; });
			if (r.status !== 0) C.saveConfig({ A2A_WORKERS_DEV_SUBDOMAIN: null });
			else justRegistered = true;
		}
		if (r.status !== 0) die(`cf deploy failed (exit ${r.status})`);
		return r.out;
	};
	return secrets && Object.keys(secrets).length ? withSecretsFile(secrets, go) : go(null);
}

/** Deploy, then learn the workers.dev URL from cf's output (saved as A2A_BASE_URL). If the agent card
 *  could not carry that URL yet (first deploy on an account whose subdomain we did not know), redeploy once. */
async function deployAndLearn(dir, secrets, o) {
	const baked = () => C.get("A2A_WORKERS_DEV_SUBDOMAIN");
	const out = await cfDeploy(dir, secrets, { register: o["workers-dev-subdomain"] });
	const deployedWith = baked();
	if (!workersDevMode()) return;
	const sub = WD.parseWorkersDevSubdomain(out, workerName());
	if (sub && o["workers-dev-subdomain"] && sub !== o["workers-dev-subdomain"])
		console.error(`note: the account already has the workers.dev subdomain "${sub}"; using it (--workers-dev-subdomain ignored)`);
	if (sub && sub !== baked()) C.saveConfig({ A2A_WORKERS_DEV_SUBDOMAIN: sub });
	if (!baked()) return console.error(`warning: could not find the workers.dev URL in cf's output; the Worker uses the request origin meanwhile. Check the URL in the dashboard and re-run \`${CLI} deploy\`.`);
	C.saveConfig({ A2A_BASE_URL: publicBase() });
	if (baked() !== deployedWith) {
		step(`redeploying once so the agent card advertises ${publicBase()}`);
		await cfDeploy(dir, null);
	}
}

/** Pinned `cf@<version>` spec read from worker/package.json (single source of truth). */
export function cfPackageSpec() {
	const pkg = JSON.parse(fs.readFileSync(path.join(templateDir(), "package.json"), "utf8"));
	const raw = String(pkg?.devDependencies?.cf || pkg?.dependencies?.cf || "").trim().replace(/^[~^]/, "");
	if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(raw)) die("could not read pinned cf version from worker/package.json");
	return `cf@${raw}`;
}

/**
 * whoami and accounts list run before npm ci. A previous install has node_modules/.bin/cf.
 * A fresh init does not: `npx cf auth login` does not put `cf` on PATH, so this check uses `npx --yes cf@<pinned>`.
 * cwd is a private temporary directory outside the Worker project. Inside it, cf loads cloudflare.config.ts,
 * and that import fails with "Cannot find package 'cf'" until npm ci. These commands do not need the project.
 */
function withPrivateCfCwd(fn) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-cf-"));
	try {
		fs.chmodSync(cwd, 0o700);
		return fn(cwd);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
}

function firstStreamLine(text) {
	return String(text || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
}

function cfSpawn(dir, args, { allowFail = false } = {}) {
	const local = path.join(dir, "node_modules", ".bin", "cf");
	const full = cfArgs(args);
	const r = withPrivateCfCwd((cwd) => (fs.existsSync(local)
		? run(local, full, { cwd, capture: true, captureStderr: true, allowFail: true })
		: run("npx", ["--yes", cfPackageSpec(), ...full], { cwd, capture: true, captureStderr: true, allowFail: true })));
	if (r.status !== 0 && !allowFail) die(cfCommandFailure(args, r));
	return r;
}

function cfCommandFailure(args, r) {
	const line = firstStreamLine(r && (r.stderr || r.stdout));
	const code = r && r.status != null ? r.status : "unknown";
	const shown = args.slice(0, 2).join(" ");
	const prof = cfProfile();
	const profileArg = prof ? ` --profile ${prof}` : "";
	return `cf ${shown} failed (exit ${code})${line ? `: ${line}` : ""}\nCheck: npx --yes cf ${shown}${profileArg}   (run it outside the project directory)`;
}

function accountsListFailure(r) {
	const line = firstStreamLine(r && r.stderr) || firstStreamLine(r && r.stdout);
	const code = r && r.status != null ? r.status : "unknown";
	const prof = cfProfile();
	const forProfile = prof ? ` for profile "${prof}"` : "";
	const check = `npx --yes cf accounts list${prof ? ` --profile ${prof}` : ""}`;
	return `could not list Cloudflare accounts${forProfile}${line ? `: ${line}` : ""}\ncf accounts list failed (exit ${code}).\nCheck: ${check}   (run it outside the project directory)\nOr pass --account-id <id>.`;
}

function cfLoginJson(dir) {
	const r = cfSpawn(dir, ["auth", "whoami"]);
	try { return JSON.parse(r.stdout); } catch { die("unexpected output from cf auth whoami"); }
}

function normalizeAccounts(raw) {
	const list = Array.isArray(raw) ? raw : (raw && typeof raw === "object" && Array.isArray(raw.result) ? raw.result : []);
	return list.filter((a) => a && typeof a.id === "string" && a.id).map((a) => ({ id: a.id, name: typeof a.name === "string" && a.name ? a.name : a.id }));
}

/** `cf accounts list` (GET /accounts). whoami intersects memberships and can return [] for a logged-in profile.
 *  A non-zero exit is a failed cf call. It is not an empty account list. When an account id is already
 *  set, a failed list is not fatal: init keeps that id. */
function accountsFromList(dir, { required = true } = {}) {
	const all = [];
	const seen = new Set();
	for (let page = 1; page <= 20; page++) {
		const r = cfSpawn(dir, ["accounts", "list", "--page", String(page), "--per-page", "50"], { allowFail: true });
		if (!r || r.status !== 0) {
			if (!required) return page === 1 ? [] : all;
			die(accountsListFailure(r));
		}
		let data;
		try { data = JSON.parse(r.stdout); } catch { return page === 1 ? [] : all; }
		if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.result)) data = data.result;
		if (!Array.isArray(data)) return page === 1 ? [] : all;
		for (const a of normalizeAccounts(data)) if (!seen.has(a.id)) { seen.add(a.id); all.push(a); }
		if (data.length < 50) break;
	}
	return all;
}

/** Cloudflare login, before init installs packages. Dies with the same advice as a later cf failure. */
function requireCfLogin(dir) {
	const prof = cfProfile();
	const local = fs.existsSync(path.join(dir, "node_modules", ".bin", "cf"));
	step(`checking Cloudflare login (${local ? "cf" : `npx --yes ${cfPackageSpec()}`} auth whoami${prof ? ` --profile ${prof}` : ""})`);
	const who = cfLoginJson(dir);
	if (!who.authenticated) die((process.env.CLOUDFLARE_API_TOKEN
		? "CLOUDFLARE_API_TOKEN is set but cf does not accept it (expired, revoked, or IP-restricted: an IP filter must allow both this host's IPv4 /32 and IPv6 /128). Check the token (setup skill, Troubleshooting: API token), then re-run init"
		: prof
		? `cf profile "${prof}" is not logged in: run \`npx cf auth create ${prof} --no-browser\`, open the printed URL, enter the code, then re-run init`
		: "not logged in to Cloudflare: run `npx cf auth login --no-browser`, open the printed URL, enter the code, then re-run init") + `\n${LOGIN_403_HELP}`);
	let accts = normalizeAccounts(who.accounts);
	if (!accts.length && prof) accts = accountsFromList(dir, { required: !C.get("CLOUDFLARE_ACCOUNT_ID") });
	if (!C.get("CLOUDFLARE_ACCOUNT_ID")) {
		if (!accts.length && process.env.CLOUDFLARE_API_TOKEN)
			die("the API token can't list accounts: add the permission User -> Memberships -> Read (or pass --account-id <id> / export CLOUDFLARE_ACCOUNT_ID; the id is in the dashboard URL)");
		if (accts.length !== 1) die(`${accts.length} accounts available; pass --account-id <id>:\n` + accts.map((a) => `  ${a.id}  ${a.name}`).join("\n"));
		C.saveConfig({ CLOUDFLARE_ACCOUNT_ID: accts[0].id });
	} else if (accts.length && !accts.some((a) => a.id === C.get("CLOUDFLARE_ACCOUNT_ID"))) {
		die(`account ${C.get("CLOUDFLARE_ACCOUNT_ID")} is not visible to the cf login${prof ? ` (profile "${prof}")` : ""}; pass --cf-profile for the right login or --account-id for one of:\n` + accts.map((a) => `  ${a.id}  ${a.name}`).join("\n"));
	}
	step(`Cloudflare account: ${accts.find((a) => a.id === C.get("CLOUDFLARE_ACCOUNT_ID"))?.name || C.get("CLOUDFLARE_ACCOUNT_ID")}${prof ? ` (cf profile ${prof})` : ""}`);
}

/** The deployment's public URL as saved by init/deploy (an exported A2A_BASE_URL does not change it; warned about). */
function deployedBase() {
	const base = (C.fileConfig().A2A_BASE_URL || publicBase()).replace(/\/$/, "");
	const env = (process.env.A2A_BASE_URL || "").replace(/\/$/, "");
	if (env && base && env !== base)
		console.error(`warning: A2A_BASE_URL is exported as ${env}, but this deployment is ${base}; CLI commands (and push URLs sent to peers) would use the exported value: unset A2A_BASE_URL`);
	return base;
}

/** Preserve an explicit/saved hint; default hints carry this deployment's config directory. */
function configureWakeCommand(o) {
	const saved = C.get("WAKE_CLI_COMMAND");
	if (o["cli-command"] === undefined && (!saved || saved === C.DEFAULT_CLI_COMMAND) && C.NON_DEFAULT_CONFIG)
		C.saveConfig({ WAKE_CLI_COMMAND: C.CLI_COMMAND });
	const fromPath = pathNode();
	if (!sameExecutable(fromPath, process.execPath))
		console.error(`Node runtime: ${process.execPath}; PATH node: ${fromPath || "not found"}. Pinned wake command: ${pinnedCommand()}. To save it, pass --cli-command with that command.`);
}

/** Offline preview: validate the same flags, but never save, read stdin, spawn, or fetch. */
export function initPlan(o) {
	const updates = applyFlags(o, { persist: false });
	const saved = { ...C.fileConfig() };
	for (const [key, value] of Object.entries(updates)) {
		if (value === null) delete saved[key];
		else if (value !== undefined) saved[key] = String(value);
	}
	const get = (key, fallback = "") => process.env[key] || saved[key] || fallback;
	const worker = get("A2A_WORKER_NAME", "a2a-exposed");
	const hostname = get("A2A_HOSTNAME");
	if (!hostname && !WD.LABEL_RE.test(worker)) die("on workers.dev the --worker-name must be a DNS label (lowercase letters, digits, hyphens)");
	if (o["upstream-token-stdin"] && o["no-upstream-token"]) die("--upstream-token-stdin and --no-upstream-token are mutually exclusive");
	if (o["event-secret-stdin"] && o["upstream-token-stdin"]) die("--event-secret-stdin reads stdin, so it cannot be combined with --upstream-token-stdin");
	const secrets = new Set(["OWNER_TOKEN", ...Object.keys(deploySecretsFromEnv())]);
	if (o["upstream-token-stdin"]) secrets.add("UPSTREAM_TOKEN");
	if (o["event-secret-stdin"]) secrets.add("EVENT_SECRET");
	const actions = [
		"Save configuration (chmod 600) and copy the Worker template",
		"Check Cloudflare login and resolve the selected account",
		...(o["skip-install"] ? [] : ["Install Worker dependencies"]),
		get("A2A_D1_ID") ? "Reuse the saved D1 database and apply migrations" : "Find or create the named D1 database and apply migrations",
		(o["rotate-owner-token"] && C.fileConfig().A2A_OWNER_TOKEN) ? "Replace the saved owner token" : C.fileConfig().A2A_OWNER_TOKEN ? "Reuse the saved owner token" : "Generate an owner token",
		"Upload secrets, deploy the Worker, save its URL, and verify the agent card and pairing readiness",
	];
	if (o["workers-dev-subdomain"]) actions.push("Register the requested workers.dev subdomain if missing");
	if (get("A2A_UPSTREAM_URL")) actions.unshift("Check upstream authentication at execution time; no card or credential check was made by this preview");
	if (o.tunnel) actions.push("Create or resume the wake tunnel, DNS and Access resources; upload tunnel credentials and start the connector");
	return {
		dryRun: true,
		configFile: C.CONFIG_FILE,
		workerDir: path.resolve(o.dir || get("A2A_WORKER_DIR") || path.join(C.CONFIG_DIR, "worker")),
		config: {
			A2A_WORKER_NAME: worker,
			A2A_HOSTNAME: hostname || null,
			A2A_D1_NAME: get("A2A_D1_NAME", worker),
			A2A_D1_ID: get("A2A_D1_ID") || null,
			CLOUDFLARE_ACCOUNT_ID: get("CLOUDFLARE_ACCOUNT_ID") || null,
			CF_PROFILE: get("CF_PROFILE") || null,
			WAKE_PRESET: get("WAKE_PRESET", "generic"),
			...(get("A2A_HTTP_RELAY") ? { A2A_HTTP_RELAY: get("A2A_HTTP_RELAY") } : {}),
		},
		// Arbitrary metadata, templates, commands and URLs can contain credentials: list keys only.
		settingKeys: Object.keys(updates).sort(),
		secretNames: [...secrets].sort(),
		actions,
		unverified: ["Cloudflare login, account visibility, resource existence, DNS, upstream authentication and deployment readiness"],
		next: `List accounts with npx cf accounts list --json, then run init without --dry-run and with --account-id ID (or CLOUDFLARE_ACCOUNT_ID). For a tunnel zone, list tunnel zones --json first.`,
	};
}

export async function init(o) {
	if (o["dry-run"]) {
		const plan = initPlan(o);
		if (o.json) console.log(JSON.stringify(plan));
		else {
			console.log("Dry run: no files, secrets or resources changed; no network calls or stdin reads.");
			console.log(JSON.stringify(plan, null, 2));
		}
		return;
	}
	const prevUpstream = C.fileConfig().A2A_UPSTREAM_URL || "";
	const switched = applyFlags(o);
	const upstreamSecrets = await upstreamTokenCheck(o, { upstreamChanged: (C.get("A2A_UPSTREAM_URL") || "") !== prevUpstream });
	const dir = workerDir(o);
	C.saveConfig({ A2A_WORKER_DIR: dir, A2A_WORKER_NAME: workerName(), A2A_NODE_EXEC_PATH: process.execPath });
	configureWakeCommand(o);
	if (workersDevMode()) {
		if (!WD.LABEL_RE.test(workerName())) die("on workers.dev the --worker-name must be a DNS label (lowercase letters, digits, hyphens)");
		if (!C.get("A2A_HOSTNAME")) console.error(`note: no --hostname, deploying to https://${workerName()}.<account subdomain>.workers.dev (${WD.DOCS})`);
	}

	step(`worker project -> ${dir}`);
	syncTemplate(dir);
	requireCfLogin(dir);
	if (!o["skip-install"]) installDependencies(dir);
	const env = cfEnv();

	const dbName = C.get("A2A_D1_NAME") || C.get("A2A_WORKER_NAME");
	if (!C.get("A2A_D1_ID")) {
		step(`D1 database "${dbName}"`);
		let db = (cfJson(dir, ["d1", "list"], env) || []).find((d) => d.name === dbName);
		if (!db) {
			runCf(dir, ["d1", "create", "--name", dbName], { env, capture: true });
			db = (cfJson(dir, ["d1", "list"], env) || []).find((d) => d.name === dbName);
		}
		if (!db || !db.uuid) die("could not create or find the D1 database");
		C.saveConfig({ A2A_D1_ID: db.uuid, A2A_D1_NAME: dbName });
	}
	applyMigrations(dir, env);

	let ownerToken = C.fileConfig().A2A_OWNER_TOKEN;
	const rotated = !!(ownerToken && o["rotate-owner-token"]);
	if (!ownerToken || o["rotate-owner-token"]) ownerToken = randomToken(32);
	C.saveConfig({ A2A_OWNER_TOKEN: ownerToken, A2A_BASE_URL: publicBase() || undefined });

	const secrets = { OWNER_TOKEN: ownerToken, ...deploySecretsFromEnv(), ...upstreamSecrets, ...await eventSecretFromStdin(o) };
	step(`deploying (secrets uploaded: ${Object.keys(secrets).join(", ")})`);
	await deployAndLearn(dir, secrets, o);
	const base = deployedBase();
	if (base) await verifyDeployedCard(base);
	console.log(base);
	await reportApprovalReadiness(base, ownerToken);
	reportSwitch(switched);
	proxyNote(secrets);
	if (rotated) console.error(`owner token replaced. Update A2A_OWNER_TOKEN wherever this A2A endpoint is called, then run \`${CLI} peers sync\` so uploaded peers stay readable.`);
	console.error(`config saved to ${C.CONFIG_FILE} (chmod 600). Next: ${CLI} status (shows the next setup step)`);
	printStar();
}

/** Read the deployed inbox, using its saved owner token rather than an environment override. */
async function reportApprovalReadiness(base, ownerToken) {
	try {
		if (!base) throw new Error();
		const { status, data } = await httpJson(`${base}/owner/pairing`, { headers: { authorization: `Bearer ${ownerToken}` }, timeout: 3000 });
		if (status !== 200 || typeof data?.passwordSet !== "boolean" || !["human", "agent", "off"].includes(data.mode)) throw new Error();
		if (data.mode === "off" || (Array.isArray(data.approvalMethods) && !data.approvalMethods.includes("password"))) return;
		console.error(data.passwordSet ? "Approval password: set."
			: `Approval password: not set. To approve pairing on /device with a password, run: ${CLI} pair set-password --web`);
		if (!data.passwordSet) console.error("Send the one-time setup link privately to your human. They set the password themselves; never open the page or ask for the password.");
	} catch {
		console.error(`Approval password: could not check. Run: ${CLI} pair list --json`);
	}
}

/** Proxy / expose mode reminder after a deploy (the upstream credentials are secrets: only their names are shown). */
function proxyNote(secrets = {}) {
	const up = C.get("A2A_UPSTREAM_URL");
	if (!up) return;
	const sent = UPSTREAM_SECRETS.filter((k) => k in secrets);
	console.error(`proxy mode: authenticated A2A calls are forwarded to ${up}; the public card is the upstream's, rewritten to this deployment's URL.` +
		` Upstream secrets uploaded now: ${sent.join(", ") || "none (existing ones kept)"}. Check the whole path (Access, the agent's bearer check) with: ${CLI} status`);
}

/** stdin and stderr are a terminal (a human at the keyboard), and not CI: only then may setup prompt. */
const interactive = () => !!(process.stdin.isTTY && process.stderr.isTTY && !process.env.CI);

/** Proxy mode setup check: the façade must hold the bearer token the upstream agent checks (UPSTREAM_TOKEN) in addition
 *  to the Cloudflare Access service token, which only gets the Worker through the tunnel. Returns extra secrets to
 *  upload ({ UPSTREAM_TOKEN } when read from stdin or a hidden prompt), or dies with what to do. Never reads argv.
 *  Order: --upstream-token-stdin / exported UPSTREAM_TOKEN (uploaded) > --no-upstream-token (saved opt-out) > the
 *  Worker already holds one for this upstream, or the card it fetched declares no bearer > the upstream card fetched from
 *  here (with the exported Access token): no bearer declared -> fine; bearer or unknown -> hidden prompt on a terminal,
 *  else exit 1. */
export async function upstreamTokenCheck(o, { upstreamChanged = false } = {}) {
	const up = C.get("A2A_UPSTREAM_URL");
	if (!up) return {};
	if (o["upstream-token-stdin"] && o["no-upstream-token"]) die("--upstream-token-stdin and --no-upstream-token are mutually exclusive");
	if (o["upstream-token-stdin"]) {
		const t = (process.stdin.isTTY ? await readHidden("UPSTREAM_TOKEN, the bearer the upstream agent expects (not shown): ") : fs.readFileSync(0, "utf8")).trim();
		if (!t) die("--upstream-token-stdin: no token on stdin");
		C.saveConfig({ A2A_UPSTREAM_NO_TOKEN: null });
		return { UPSTREAM_TOKEN: t };
	}
	if (process.env.UPSTREAM_TOKEN) { C.saveConfig({ A2A_UPSTREAM_NO_TOKEN: null }); return {}; } // uploaded with the other exported secrets
	if (o["no-upstream-token"]) {
		C.saveConfig({ A2A_UPSTREAM_NO_TOKEN: "1" });
		console.error("note: --no-upstream-token: deploying without an upstream bearer token (saved; `status` warns if the upstream card asks for one)");
		return {};
	}
	if (C.get("A2A_UPSTREAM_NO_TOKEN") === "1") return {};
	// an existing façade for this upstream: the Worker's secrets persist across deploys, and it reads the card through Access
	if (!upstreamChanged && C.get("A2A_BASE_URL") && C.get("A2A_OWNER_TOKEN")) {
		try {
			const r = await ownerTry("GET", "/owner/facade");
			if (r.status === 200 && r.data && r.data.mode === "proxy") {
				if (r.data.hasUpstreamToken) return {};
				if (r.data.upstreamAuth && r.data.upstreamAuth.bearer === false) return {};
			}
		} catch { /* not deployed yet / unreachable: check the card from here */ }
	}
	const cardUrl = C.get("A2A_UPSTREAM_CARD_URL") || new URL("/.well-known/agent-card.json", up).href;
	step(`checking which credential the upstream's agent card asks for (${cardUrl})`);
	const { card, error } = await fetchUpstreamCard(cardUrl);
	const auth = upstreamAuth(card);
	if (auth.unsupported.length)
		console.error(`warning: the upstream card requires ${auth.unsupported.join(", ")}; the façade only presents \`Authorization: Bearer <UPSTREAM_TOKEN>\` (plus the Access service token), so the agent may refuse it`);
	if (auth.bearer === false) {
		console.error(`upstream card: no bearer auth declared${auth.schemes.length ? ` (schemes: ${auth.schemes.join(", ")})` : ""}, so no UPSTREAM_TOKEN is needed`);
		return {};
	}
	const why = auth.bearer
		? `the upstream's agent card asks for a bearer token (${auth.schemes.join(", ")})`
		: `the upstream's agent card could not be read from here (${error}), so whether the agent needs a bearer token is unknown`;
	const access = "Cloudflare Access (UPSTREAM_ACCESS_CLIENT_ID / _SECRET) only lets the Worker through the tunnel; the agent checks its own token too";
	if (interactive()) {
		console.error(`${why}. ${access}.`);
		const t = (await readHidden("UPSTREAM_TOKEN, the bearer the upstream agent expects (not shown; empty = the agent needs none): ")).trim();
		if (t) { C.saveConfig({ A2A_UPSTREAM_NO_TOKEN: null }); return { UPSTREAM_TOKEN: t }; }
		if (auth.bearer) die("no UPSTREAM_TOKEN given, but the upstream card asks for one: peers' calls would fail with HTTP 502. Re-run and enter it, or pass --no-upstream-token if the agent really accepts calls without it");
		C.saveConfig({ A2A_UPSTREAM_NO_TOKEN: "1" });
		console.error(`note: deploying without an upstream bearer token (saved; check the whole path with \`${CLI} status\`)`);
		return {};
	}
	die(`${why}, and no UPSTREAM_TOKEN is set. ${access}, so without it every peer call fails with HTTP 502.\n` +
		`  Provide it (never as an argument): \`read -rs UPSTREAM_TOKEN && export UPSTREAM_TOKEN\`, then re-run; or pipe it: <command that prints the token> | ${CLI} ` +
		`${C.get("A2A_D1_ID") ? "deploy" : "init ..."} --upstream-token-stdin\n` +
		"  The agent needs no bearer token? Re-run with --no-upstream-token (saved for later deploys).");
}

export async function deploy(o) {
	if (!C.get("A2A_D1_ID")) die(`no saved deployment; run \`${CLI} init\` first`);
	// init saves A2A_WORKER_NAME before it creates the D1 database, so a saved D1 without a name is a hand-edited config:
	// refuse rather than guess, so a redeploy never creates a second Worker next to the one this config deployed.
	if (!C.get("A2A_WORKER_NAME") && o["worker-name"] === undefined)
		die(`${C.CONFIG_FILE} has a saved deployment (A2A_D1_ID) but no A2A_WORKER_NAME; rerun with --worker-name <the Worker it deployed> (saved for next time)`);
	const prevUpstream = C.fileConfig().A2A_UPSTREAM_URL || "";
	const switched = applyFlags(o);
	configureWakeCommand(o);
	const upstreamSecrets = await upstreamTokenCheck(o, { upstreamChanged: (C.get("A2A_UPSTREAM_URL") || "") !== prevUpstream });
	const dir = workerDir(o);
	if (workersDevMode() && !WD.LABEL_RE.test(workerName())) die("on workers.dev the worker name must be a DNS label (lowercase letters, digits, hyphens)");
	guardTunnelUrl();
	step(`worker project -> ${dir}${cfProfile() ? ` (cf profile ${cfProfile()})` : ""}`);
	syncTemplate(dir);
	if (!o["skip-install"]) installDependencies(dir);
	const env = cfEnv();
	applyMigrations(dir, env);
	const secrets = { ...deploySecretsFromEnv(), ...upstreamSecrets, ...await eventSecretFromStdin(o) };
	if (Object.keys(secrets).length && C.get("A2A_OWNER_TOKEN")) secrets.OWNER_TOKEN = C.get("A2A_OWNER_TOKEN");
	step(Object.keys(secrets).length ? `deploying (secrets uploaded: ${Object.keys(secrets).join(", ")})` : "deploying (existing secrets kept)");
	await deployAndLearn(dir, secrets, o);
	const base = deployedBase();
	if (base) await verifyDeployedCard(base);
	if (switched) { console.log(base); reportSwitch(switched); }
	proxyNote(secrets);
}

/** Fingerprints of the wake secrets in the local environment (what `wake set` would upload). */
const localFingerprints = () => ({
	url: fingerprint(process.env.WAKE_WEBHOOK_URL), key: fingerprint(process.env.WAKE_WEBHOOK_KEY), hmacSecret: fingerprint(process.env.WAKE_HMAC_SECRET),
	accessClientId: fingerprint(process.env.WAKE_ACCESS_CLIENT_ID), accessClientSecret: fingerprint(process.env.WAKE_ACCESS_CLIENT_SECRET),
});

/** A tunnel created by `tunnel create` owns WAKE_WEBHOOK_URL: refuse to overwrite it with a different host. */
function guardTunnelUrl() {
	const th = C.get("A2A_TUNNEL_HOSTNAME"), url = process.env.WAKE_WEBHOOK_URL;
	if (!th || !url) return;
	let host = "";
	try { host = new URL(url).host; } catch { /* invalid URL: reported elsewhere */ }
	if (host !== th) die(`this deployment wakes through the tunnel https://${th} (tunnel create); unset WAKE_WEBHOOK_URL, or run \`${CLI} tunnel rm\` first`);
}

/** Delivery diagnostic only: a test wake has no task or execution receipt. */
export async function checkWake(o, { request = fetch, callOwner = owner } = {}) {
	if (C.get("WAKE_PRESET") !== "hermes") die("wake check requires the hermes preset; inspect wake preview first, then use wake set --preset hermes");
	const local = o["local-url"] || `${C.get("A2A_TUNNEL_ORIGIN", "http://127.0.0.1:8644")}${C.get("A2A_TUNNEL_PATH", "/webhooks/a2a-wake")}`;
	let url;
	try { url = new URL(local); } catch { die("--local-url must be a loopback HTTP(S) webhook URL"); }
	if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash)
		die("--local-url must be a loopback HTTP(S) webhook URL without credentials, query or fragment");
	let status;
	try {
		const response = await request(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "a2a-exposed-cli" },
			body: JSON.stringify({ event_type: "a2a_wake", kind: "test" }), redirect: "manual", signal: AbortSignal.timeout(10_000) });
		status = response.status;
		await response.body?.cancel();
	} catch { die("unsigned local check could not reach the webhook; start the Hermes gateway and check --local-url"); }
	const result = { unsigned: { status, refused: status === 401 || status === 403 }, signed: null, receiverExecution: "not-verified" };
	if (result.unsigned.refused) {
		const signed = await callOwner("POST", "/owner/wake/test", {});
		result.signed = { status: Number.isInteger(signed.status) ? signed.status : null, delivered: signed.configured !== false && Number.isInteger(signed.status) && signed.status >= 200 && signed.status < 300 };
	}
	console.log(JSON.stringify(result, null, 2));
	if (!result.unsigned.refused || !result.signed?.delivered) {
		process.exitCode = 1;
		console.error(!result.unsigned.refused ? "unsigned local POST must return 401 or 403; check the route's HMAC secret. Signed delivery was skipped." : "signed Worker delivery failed; run wake preview and tunnel status, then retry after secrets propagate");
	} else console.error("delivery checks passed; receiver execution is not verified. Test wakes create no inbox task; inspect the Hermes job output for execution.");
}

export async function wake(sub, o) {
	if (sub === "check") return checkWake(o);
	if (sub === "fingerprint") {
		const fp = localFingerprints();
		if (!Object.values(fp).some(Boolean)) die(`no ${WAKE_SECRETS.join(" / ")} in the environment`);
		return console.log(JSON.stringify(fp, null, 2));
	}
	if (sub === "preview") {
		const r = await owner("GET", "/owner/wake/preview");
		console.log(JSON.stringify(r, null, 2));
		// compare with the local environment, if the secrets are exported here
		const local = localFingerprints(), remote = r.fingerprints || {};
		for (const [k, v] of Object.entries(local)) {
			if (!v) continue;
			if (!r.fingerprints) { console.error(`# this Worker predates fingerprints; redeploy (${CLI} deploy) to compare`); break; }
			console.error(`# ${k}: local ${v} vs uploaded ${remote[k] || "(unset)"} -> ${v === remote[k] ? "match" : "DIFFERENT"}`);
		}
		return;
	}
	if (sub === "test") {
		const r = await owner("POST", "/owner/wake/test", {});
		if (r.configured === false || r.info === "WAKE_WEBHOOK_URL unset")
			die(`no wake webhook configured on the Worker: export WAKE_WEBHOOK_URL (and WAKE_WEBHOOK_KEY or WAKE_HMAC_SECRET), then run \`${CLI} wake set\` first (or use polling)`);
		console.log(JSON.stringify(r, null, 2));
		if (!(r.status >= 200 && r.status < 300)) process.exitCode = 1;
		else if (C.get("WAKE_PRESET") === "claude-code") console.error(CLAUDE_CODE_NOTE);
		if (r.preset === "mausbot" || C.get("WAKE_PRESET") === "mausbot") console.error(MAUSBOT_NOTE);
		return;
	}
	if (sub === "set") {
		// non-secret settings via flags; secrets only from the environment (never argv)
		const secrets = wakeSecretsFromEnv();
		if (!Object.keys(secrets).length && !DEPLOY_FLAGS.some((f) => o[f] !== undefined))
			die("nothing to set: export WAKE_WEBHOOK_URL / WAKE_WEBHOOK_KEY / WAKE_HMAC_SECRET and/or pass --preset etc.");
		await deploy(o); // wake set = save settings + upload secrets + redeploy, in one step
		console.error(`wake settings deployed. Next: ${CLI} wake preview, then ${CLI} wake test`);
		const needed = wakeCredentialFor(C.get("WAKE_PRESET"));
		if (needed && !secrets[needed])
			console.error(`warning: ${C.get("WAKE_PRESET")} needs ${needed}, which was not in this environment. If the Worker does not already have it, wake preview reports it missing and wakes are not sent. Export it from protected storage and run \`${CLI} wake set\` again.`);
		if (C.get("WAKE_PRESET") === "claude-code") console.error(CLAUDE_CODE_NOTE);
		if (C.get("WAKE_PRESET") === "mausbot") console.error(MAUSBOT_NOTE);
		return;
	}
	if (sub === "unset") {
		if (C.get("WAKE_TRANSPORT") === "relay") die("relay mode: use relay revoke to stop delivery; wake unset only removes webhook-transport credentials");
		const dir = workerDir(o), name = workerName();
		const env = cfEnv();
		const problems = [];
		for (const k of WAKE_SECRETS) {
			const r = runCf(dir, ["workers", "secrets", "delete", k, "--worker", name, "--force"], { env, allowFail: true, capture: true, captureStderr: true });
			if (r.status === 0) continue;
			const err = `${r.stderr || ""}\n${r.stdout || ""}`;
			if (/404|not found|does not exist|could not be found/i.test(err)) continue; // already unset
			const line = (err.match(/\[\d+\][^\n]*/) || [err.trim().split("\n").filter(Boolean).pop() || "cf failed"])[0];
			problems.push(`${k}: ${line.slice(0, 300)}`);
		}
		if (problems.length) die(`could not remove wake secrets:\n  ${problems.join("\n  ")}`);
		return console.error("wake secrets removed (wake is now a no-op; use polling)");
	}
	die("usage: wake set|unset|test|check|preview|fingerprint");
}
